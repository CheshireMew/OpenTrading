"""API paging, streaming export and resumable local range hydration."""

import csv
import hashlib
import json
import math
import re
import shutil
import time
import tempfile
from collections import Counter
from contextlib import contextmanager, ExitStack
from pathlib import Path

from .core import ROOT, Failure, bounds, millis, symbol_id

FIELDS = ("time", "open", "high", "low", "close", "volume", "closeTime", "closed")
DAY = 86400000


def search(api, query):
    needle = query.casefold()
    catalog = api.call("/symbols", {"wait": True})
    found = {
        item["id"]: item
        for item in catalog
        if any(
            needle in label.casefold() for label in [item["id"], item["symbol"], item["name"], *item.get("aliases", [])]
        )
    }
    if not found:
        found.update({s["id"]: s for s in api.call("/symbols/search", {"query": query})})
    return {"items": sorted(found.values(), key=lambda s: (not s["symbol"].casefold().startswith(needle), s["id"]))}


def _fetch_pages(api, a):
    symbol = symbol_id(a["symbol"])
    tf = a["tf"]
    start, end = bounds(a)
    remaining = a.get("limit", 1000 if start is None else None)
    if a.get("cache_only"):
        with cache(symbol, tf) as (info, store, name):

            def local_page(rows, result):
                return {
                    "symbol": info.model_dump(),
                    "timeframe": tf,
                    "source": "local",
                    "sources": sorted({result.origins[row[0]] for row in rows}),
                    "issues": sorted(result.issues),
                    "bars": [dict(zip(FIELDS, [*r[:6], close_time(r[0], tf), True])) for r in rows],
                }

            if start is None:
                # The latest available candles can be much older than today.
                from app.domain.market.candles import current_candle_open_ms

                until = current_candle_open_ms(min(int(time.time() * 1000), end), tf)
                while remaining:
                    size = min(remaining, 1000)
                    result = store.before_with_sources(name, tf, until, size)
                    rows = result.rows
                    yield local_page(rows, result)
                    if len(rows) < size:
                        break
                    remaining -= len(rows)
                    until = int(rows[0][0])
                return
            for left, right in windows(start, end, tf):
                result = store.read_with_sources(name, tf, left, right - 1, audit=False)
                rows = result.rows
                if remaining is not None:
                    rows = rows[:remaining]
                    remaining -= len(rows)
                yield local_page(rows, result)
                if remaining == 0:
                    break
        return
    # Backwards paging implements "latest N", forward paging implements "from".
    backward = start is None
    while remaining is None or remaining > 0:
        size = min(remaining or 1000, 1000)
        page = api.call("/bars", {"symbol": symbol, "timeframe": tf, "start": start, "end": end - 1, "limit": size})
        if page["symbol"]["id"] != symbol or page["timeframe"] != tf:
            raise Failure("wrong_series", "行情服务返回了其他品种或周期")
        raw = page["bars"]
        if any(left["time"] >= right["time"] for left, right in zip(raw, raw[1:])) or any(
            bar["time"] >= end or start is not None and bar["time"] < start for bar in raw
        ):
            raise Failure("invalid_page", "行情页重复、乱序或超出范围")
        selected = [bar for bar in raw if not a.get("closed") or (bar["closed"] and bar["closeTime"] <= end)]
        result = {**page, "bars": selected}
        history = page["symbol"].get("metadata", {}).get("history")
        if isinstance(history, dict) and history.get("sources"):
            result["sources"] = sorted(history["sources"])
            result["issues"] = history.get("issues", [])
        yield result
        if remaining is not None:
            remaining -= len(selected)
        if not raw:
            break
        if backward:
            end = raw[0]["time"]
        else:
            start = raw[-1]["closeTime"]
            if start <= raw[-1]["time"]:
                raise Failure("invalid_page", "K 线结束时间无效")
            if start >= end:
                break


def _spool():
    # Hold small replies in memory. Large pages spill to a task-local anonymous
    # file, so a failed late request can still return a single error envelope.
    folder = ROOT / ".runtime" / "tasks" / "ot"
    folder.mkdir(parents=True, exist_ok=True)
    return tempfile.SpooledTemporaryFile(max_size=512 * 1024, mode="w+b", dir=folder)


def pages(api, a):
    if a.get("from") is not None:
        yield from _fetch_pages(api, a)
        return
    with _spool() as spool:
        offsets = []
        for page in _fetch_pages(api, a):
            offsets.append(spool.tell())
            spool.write(json.dumps(page, ensure_ascii=False, allow_nan=False).encode() + b"\n")
        for offset in reversed(offsets):
            spool.seek(offset)
            yield json.loads(spool.readline())


def write_bars(api, a, envelope, output):
    # Validate and encode page by page before publishing any bytes. Keep only
    # page offsets for latest-N requests, which arrive newest page first.
    with _spool() as spool:
        offsets, sources, count, info = [], set(), 0, None
        issues = set()
        backward = a.get("from") is None
        for page in _fetch_pages(api, a):
            if info is None or not backward:
                info = page["symbol"]
            sources.update(page.get("sources", [page["source"]]))
            issues.update(page.get("issues", []))
            if not page["bars"]:
                continue
            count += len(page["bars"])
            offsets.append(spool.tell())
            chunk = json.dumps(page["bars"], ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            spool.write(chunk[1:-1].encode() + b"\n")
        data = {"symbol": info, "timeframe": a["tf"], "sources": sorted(sources), "count": count}
        if issues:
            data["issues"] = sorted(issues)
        prefix = json.dumps(envelope, ensure_ascii=False, allow_nan=False)[:-1] + ',"data":'
        prefix += json.dumps(data, ensure_ascii=False, allow_nan=False)[:-1] + ',"bars":['
        output.write(prefix)
        for index, offset in enumerate(reversed(offsets) if backward else offsets):
            spool.seek(offset)
            if index:
                output.write(",")
            output.write(spool.readline().rstrip().decode())
        output.write("]}}\n")


def bars(api, a):
    series = []
    sources = set()
    info = None
    for page in pages(api, a):
        info = page["symbol"]
        sources.update(page.get("sources", [page["source"]]))
        series.extend(page["bars"])
    return {"symbol": info, "timeframe": a["tf"], "sources": sorted(sources), "count": len(series), "bars": series}


def export(api, a):
    fmt = a["format"]
    label = re.sub(r"[^a-zA-Z0-9_.-]", "_", symbol_id(a["symbol"]) + "-" + a["tf"])
    target = Path(a.get("path") or ROOT / ".runtime" / "tasks" / "ot" / f"{label}-{time.time_ns()}.{fmt}").resolve()
    if target.exists():
        raise Failure("exists", "导出路径已经存在", path=str(target))
    if a["dry_run"]:
        return {"path": str(target), "format": fmt, "wouldWrite": True}
    count = 0
    path = target.with_name(target.name + ".partial")
    target.parent.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        writer = None
        if fmt == "parquet":
            import pyarrow as pa
            import pyarrow.parquet as pq

            schema = pa.schema(
                [
                    (
                        name,
                        pa.bool_()
                        if name == "closed"
                        else pa.int64()
                        if name in {"time", "closeTime"}
                        else pa.float64(),
                    )
                    for name in FIELDS
                ]
            )
            stream = stack.enter_context(path.open("xb"))
            writer = stack.enter_context(pq.ParquetWriter(stream, schema))
        else:
            stream = stack.enter_context(path.open("x", encoding="utf-8", newline=""))
            if fmt == "csv":
                writer = csv.DictWriter(stream, fieldnames=FIELDS, extrasaction="ignore")
                writer.writeheader()
        for page in pages(api, a):
            rows = page["bars"]
            if not rows:
                continue
            if fmt == "parquet":
                writer.write_table(pa.Table.from_pylist(rows, schema=schema))
            elif fmt == "csv":
                writer.writerows(rows)
            else:
                for item in rows:
                    stream.write(json.dumps(item, ensure_ascii=False, allow_nan=False) + "\n")
            count += len(rows)
    # A target appears only after the last full page, never overwrite another export.
    if target.exists():
        raise Failure("exists", "导出过程中出现同名文件", partial=str(path))
    path.rename(target)
    with target.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"path": str(target), "format": fmt, "rows": count, "bytes": target.stat().st_size, "sha256": digest}


def close_time(t, tf):
    from app.domain.market.candles import candle_end_ms

    return candle_end_ms(int(t), tf)


@contextmanager
def cache(symbol, tf):
    from app.contracts.chart_workspace import ChartSymbol
    from app.infra.db.database import build_database_runtime
    from app.infra.persistence.market.kline_store import KlineStore
    from app.services.chart_workspace_market import ChartWorkspaceMarket, TIMEFRAMES
    from config import settings

    exchange, market, code = symbol.split(":", 2)
    if (exchange, market) not in {("binance", "usdm"), ("binance", "spot"), ("okx", "spot")}:
        raise ValueError("本地连续 K 线校验适用币安现货、U 本位永续和 OKX 现货。交易日市场请用 market history")
    currency = next((q for q in ("FDUSD", "USDT", "USDC", "BUSD", "BTC", "ETH", "USD") if code.endswith(q)), None)
    if not currency or tf not in TIMEFRAMES and not (tf == "1s" and (exchange, market) == ("binance", "spot")):
        raise ValueError("请使用支持的原生周期和完整交易对")
    info = ChartSymbol(
        id=symbol, symbol=code, name=code, exchange=exchange, market=market, currency=currency, timeframes=[tf]
    )
    database = build_database_runtime(settings)
    try:
        yield info, KlineStore(database_runtime=database), ChartWorkspaceMarket.storage_symbol(info)
    finally:
        database.dispose()


def windows(start, end, tf):
    from app.domain.market.candles import current_candle_open_ms
    from app.domain.market.constants import timeframe_to_milliseconds

    end = current_candle_open_ms(min(int(time.time() * 1000), end), tf)
    step = timeframe_to_milliseconds(tf)
    if start is None:
        if tf.endswith("M"):
            start = end
            for _ in range(12):
                start = current_candle_open_ms(start - 1, tf)
        else:
            start = max(0, end - max(30 * DAY, step))
    first = current_candle_open_ms(start, tf)
    if first < start:
        first = close_time(first, tf)
    if first >= end:
        raise ValueError("该范围没有完整收盘周期")
    while first < end:
        right = end if tf.endswith("M") else min(first + 10000 * step, end)
        yield first, right
        first = right


def valid(row, tf):
    from app.domain.market.candles import current_candle_open_ms

    t, o, h, low, c, vol = row[:6]
    return (
        all(math.isfinite(v) for v in row[:6])
        and current_candle_open_ms(int(t), tf) == t
        and 0 < low <= min(o, c) <= max(o, c) <= h
        and vol >= 0
    )


def coverage(api, a, apply):
    from app.domain.market.candles import candle_count_between
    from app.services.market.history_ranges import collect_missing_ranges, merge_missing_ranges

    start, end = bounds(a)
    symbol, tf = symbol_id(a["symbol"]), a["tf"]
    with cache(symbol, tf) as (_, store, name):
        ranges = list(windows(start, end, tf))

        def inspect(*, persistent_only=False):
            rows = 0
            invalid = []
            gaps = []
            sources, matches, conflicts = Counter(), Counter(), Counter()
            examples, issues = [], set()
            for left, right in ranges:
                result = store.read_with_sources(name, tf, left, right - 1, persistent_only=persistent_only)
                batch = result.rows
                sources.update(result.sources)
                matches.update(result.matches)
                conflicts.update(result.conflicts)
                examples.extend(result.examples[:5 - len(examples)])
                issues.update(result.issues)
                rows += len(batch)
                invalid.extend(row[0] for row in batch if not valid(row, tf))
                gaps.extend(
                    collect_missing_ranges(cached_klines=batch, timeframe=tf, start_ts=left, end_ts_exclusive=right)
                )
            gaps = merge_missing_ranges(gaps)
            missing = sum(candle_count_between(left, right - 1, tf) for left, right in gaps)
            root = store.database_runtime.archive_root or ROOT
            while not root.exists():
                root = root.parent
            persistent = sources["shared"] + sources["shared.aggregate"]
            return {
                "symbol": symbol,
                "storage": name,
                "persistentRows": persistent,
                "supplementalRows": rows - persistent,
                "tf": tf,
                "from": ranges[0][0],
                "to": ranges[-1][1],
                "rows": rows,
                "missing": gaps,
                "missingRows": missing,
                "sources": dict(sources),
                "matches": dict(matches),
                "conflicts": dict(conflicts),
                "conflictExamples": examples,
                "issues": sorted(issues),
                "estimateBytes": (missing + rows - persistent) * 160,
                "freeBytes": shutil.disk_usage(root).free,
                "invalid": invalid,
                "complete": not (invalid or missing),
            }

        before = inspect()
        if not apply or a.get("dry_run"):
            return {**before, "dryRun": a.get("dry_run", False)}
        if before["estimateBytes"] > before["freeBytes"]:
            raise Failure("insufficient_space", "预计数据量超过可用空间", coverage=before)
        try:
            if before["supplementalRows"]:
                # Promote only the requested range, in bounded pages. Keep
                # existing originals and fully reproducible aggregates intact.
                for left, right in ranges:
                    local = store.read_with_sources(name, tf, left, right - 1, audit=False)
                    candidates = [
                        row for row in local.rows
                        if local.origins[row[0]] not in {"shared", "shared.aggregate"} and valid(row, tf)
                    ]
                    if candidates:
                        store.save_missing(name, tf, candidates)
            for left, right in before["missing"]:
                for page in pages(api, {"symbol": symbol, "tf": tf, "from": left, "to": right, "closed": True}):
                    values = [[bar[k] for k in FIELDS[:6]] for bar in page["bars"]]
                    if any(not valid(v, tf) for v in values):
                        raise ValueError("检测到无效 K 线")
                    if values:
                        store.save_missing(name, tf, values)
        except (Exception, KeyboardInterrupt) as exc:
            raise Failure(
                "interrupted", str(exc) or "已中断", resume={k: before[k] for k in ["symbol", "tf", "from", "to"]}
            ) from exc
        after = inspect(persistent_only=True)
        if not after["complete"]:
            raise Failure("incomplete", "仍有缺口或无效数据，未覆盖已有记录", coverage=after)
        return {**after, "added": after["rows"] - before["persistentRows"], "verified": True}


def run(key, a, api):
    if key == "market.search":
        return search(api, a["query"])
    if key == "market.quote":
        ids = list(dict.fromkeys(map(symbol_id, a["symbols"])))
        return {
            "items": [
                item
                for i in range(0, len(ids), 100)
                for item in api.call("/quotes", {"symbols": ",".join(ids[i : i + 100])})
            ]
        }
    if key == "market.bars":
        return bars(api, a)
    if key == "market.export":
        return export(api, a)
    if key == "market.funding":
        start, end = bounds(a)
        items = []
        while start < end:
            page = api.call("/funding", {"symbol": symbol_id(a["symbol"], "usdm"), "start": start, "end": end - 1})
            items.extend(page["items"])
            cursor = page.get("next_start")
            if cursor is None:
                break
            if cursor <= start:
                raise Failure("invalid_page", "资金费率分页未推进")
            start = cursor
        return {"items": items, "next_start": None}
    if key == "market.oi":
        return api.call(
            "/derivatives", {"symbol": symbol_id(a["symbol"], "usdm"), "hours": a["hours"], "at": millis(a.get("at"))}
        )
    result = coverage(api, a, key.endswith((".sync", ".repair")))
    if key == "data.verify" and not result["complete"]:
        raise Failure("incomplete", "行情未通过完整性检查", coverage=result)
    return result
