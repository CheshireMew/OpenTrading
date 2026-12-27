"""Run the installed frontend's Pine compiler. Strategy jobs use the existing local queue."""

import json
import operator
from pathlib import Path
import subprocess
import time

from .core import Failure, ROOT, bounds, symbol_id
from .market import bars


def source(a):
    if bool(a.get("file")) == bool(a.get("source")):
        raise ValueError("file 和 source 请选择其中一项")
    text = Path(a["file"]).read_text(encoding="utf-8-sig") if a.get("file") else a["source"]
    if not text.strip():
        raise ValueError("Pine 源码为空")
    return text


def node(payload):
    from app.infra.node_runtime import resolve_node

    try:
        result = subprocess.run(
            [resolve_node(), str(ROOT / "frontend/scripts/ot-pine.mjs")],
            cwd=ROOT,
            input=json.dumps(payload, ensure_ascii=False, allow_nan=False),
            timeout=120,
            capture_output=True,
            encoding="utf-8",
        )
    except subprocess.TimeoutExpired as exc:
        raise Failure("timeout", "Pine 计算超时") from exc
    try:
        value = json.loads(result.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError) as exc:
        raise Failure("worker_error", "请检查 Node 和 frontend 依赖", details=result.stderr[-500:]) from exc
    if not value.pop("ok") or result.returncode:
        raise Failure("pine_error", value.get("message", "Pine 错误"), line=value.get("line"))
    return value


def check(a):
    return node(
        {
            "prepareOnly": True,
            "source": source(a),
            "request": {k: a[k] for k in ("inputs", "props", "libraries") if k in a},
        }
    )


def compute(api, a):
    page = bars(api, {**a, "closed": True})
    series = page["bars"]
    if not series:
        raise Failure("empty", "没有完整 K 线")
    if a.get("file") or a.get("source"):
        code = source(a)
    else:
        kind = a["kind"]
        basis = {"highest": "high", "lowest": "low"}.get(kind, "close")
        code = f'//@version=6\nindicator("OT")\nplot(ta.{kind}({basis}, {a["length"]}), "value")'
    request = {
        "symbol": page["symbol"]["id"],
        "timeframe": page["timeframe"],
        "start": series[0]["time"],
        "end": series[-1]["closeTime"],
        "inputs": a.get("inputs", {}),
        "libraries": a.get("libraries", {}),
    }
    payload = {
        "source": code,
        "symbol": page["symbol"],
        "bars": series,
        "valuesOnly": True,
        "request": request,
        "api": api.chart,
        "frozen": bool(a.get("cache_only")),
    }
    return {
        **node(payload),
        "symbol": request["symbol"],
        "timeframe": page["timeframe"],
        "last": series[-1],
        "bars": len(series),
    }


COMPARISONS = {"gt": operator.gt, "gte": operator.ge, "lt": operator.lt, "lte": operator.le}


def screen(api, a):
    from app.contracts.research import MarketScreenerFilters

    filters = MarketScreenerFilters.model_validate({"limit": 500, **a["filters"]}).model_dump(exclude_none=True)
    result = api.call("/research/screener-preview", body=filters, root=True)
    initial = result["resultItems"]
    items, issues, symbols = [], [], []
    counts = [0] * len(a["conditions"])
    for row in initial:
        key = symbol_id(row["symbol"], row["market"]) if row["market"] in {"spot", "usdm"} else None
        checks = []
        for i, condition in enumerate(a["conditions"]):
            try:
                if not key:
                    raise ValueError("请用链和合约地址解析链上标的")
                value = compute(
                    api, {**condition, "symbol": key, "limit": min(10000, max(500, condition["length"] * 3))}
                )
                latest = value["plots"]["value"][-1]
                if latest["value"] is None or latest["time"] != value["last"]["time"]:
                    raise ValueError("指标尚未就绪")
                indicator = latest["value"]
                lhs = indicator if condition["left"] == "indicator" else value["last"]["close"]
                rhs = condition.get("value", indicator)
                passed = COMPARISONS[condition["op"]](lhs, rhs)
                counts[i] += int(passed)
                checks.append({"time": latest["time"], "left": lhs, "right": rhs, "pass": passed})
            except (Failure, ValueError, KeyError, IndexError) as exc:
                issues.append({"symbol": key or row["symbol"], "index": i, "error": str(exc)})
                checks.append({"pass": False, "unavailable": True})
        if not checks or (all if a["mode"] == "all" else any)(c["pass"] for c in checks):
            items.append({**row, "id": key, "checks": checks})
            if key:
                symbols.append(key)
    return {
        "items": items,
        "symbols": symbols,
        "issues": issues,
        "counts": {"candidates": len(initial), "passPerCondition": counts, "matched": len(items)},
        "snapshotAsOf": result["snapshotAsOf"],
        "possiblyTruncated": len(initial) >= filters["limit"],
    }


def job(api, key, wait):
    deadline = time.monotonic() + 300
    while True:
        run = api.call("/pine-runs/" + key)
        if not wait or run["status"] not in {"queued", "loading", "running"}:
            return run
        if time.monotonic() >= deadline:
            raise Failure("timeout", "任务仍在运行，请用 pine status 查询", id=key)
        time.sleep(0.4)


def submit(api, a, dry, wait):
    start, end = bounds(a)
    if start is None or a.get("to") is None:
        raise ValueError("请明确给出 from 和 to")
    code = source(a)
    prepared = check({**a, "source": code, "file": None})
    if prepared["metadata"]["kind"] != "strategy":
        raise ValueError("Pine 策略运行要求 strategy()，指标请使用 indicator compute")
    request = {
        "script_id": "cli",
        "script_version": 1,
        "script_name": a.get("name") or Path(a.get("file", "CLI")).stem,
        "script_source": code,
        "symbol": symbol_id(a["symbol"]),
        "timeframe": a["tf"],
        "start": start,
        "end": end,
        "inputs": a.get("inputs", {}),
        "props": a.get("props", {}),
        "libraries": a.get("libraries", {}),
    }
    if dry:
        return {
            "dryRun": True,
            "request": {k: v for k, v in request.items() if k not in {"script_source", "libraries"}},
        }
    record = api.call("/pine-runs", body=request)
    return job(api, record["id"], wait) if wait else record


def batch(api, a):
    items, comparison, errors = [], [], []
    for index, parameters in enumerate(a["runs"]):
        try:
            result = submit(api, parameters, a["dry_run"], a["wait"])
            items.append({"index": index, **result})
            if result.get("status") == "completed":
                metrics = result["summary"]
                comparison.append(
                    {
                        "index": index,
                        "id": result["id"],
                        "symbol": result["request"]["symbol"],
                        **{
                            k: metrics.get(k)
                            for k in (
                                "netprofit",
                                "max_drawdown",
                                "closedtrades",
                                "win_rate",
                                "profit_factor",
                                "commission",
                            )
                        },
                    }
                )
            elif result.get("status") in {"failed", "cancelled", "interrupted"}:
                errors.append({"index": index, "id": result["id"], "error": result.get("error") or result["status"]})
        except (Failure, ValueError, OSError) as exc:
            errors.append({"index": index, "error": str(exc), **getattr(exc, "details", {})})
    if errors:
        raise Failure("partial", "部分 Pine 任务未成功", items=items, comparison=comparison, errors=errors)
    return {"items": items, "comparison": comparison, "errors": errors}


def run(key, a, api):
    if key == "screen.run":
        return screen(api, a)
    if key == "indicator.list":
        return {
            "indicators": ["ema", "sma", "rsi", "highest", "lowest"],
            "custom": "Pine plot()",
            "chart": "chart.read → availableIndicators",
        }
    if key == "indicator.compute":
        return compute(api, a)
    if key == "pine.check":
        return check(a)
    if key == "pine.run":
        result = submit(api, a, a["dry_run"], a["wait"])
        if result.get("status") in {"failed", "interrupted", "cancelled"}:
            raise Failure("run_failed", result.get("error") or result["status"], id=result["id"])
        return result
    if key == "pine.batch":
        return batch(api, a)
    if key == "pine.jobs":
        return api.call("/pine-runs/page", a)
    if key == "pine.status" or key == "pine.cancel" and a["dry_run"]:
        return job(api, a["id"], a.get("wait", False))
    if key == "pine.cancel":
        return api.call("/pine-runs/" + a["id"] + "/cancel", body={})
    if key == "pine.records":
        return api.call("/pine-runs/" + a["id"] + "/records", {k: v for k, v in a.items() if k != "id"})
    raise ValueError(key)
