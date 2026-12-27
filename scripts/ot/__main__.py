import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import ValidationError

from .contracts import actions, output_schema
from .core import Api, Failure, api_origin, local_program, symbol_id


def decode(value):
    if value == "-":
        return json.load(sys.stdin)
    if value.startswith("@"):
        return json.loads(Path(value[1:]).read_text(encoding="utf-8-sig"))
    return json.loads(value)


def command_name(words):
    if not words or words[0] in ("--help", "-h"):
        return "system.capabilities", []
    key = words[0]
    if key in {"capabilities", "schema"}:
        return "system." + key, words[1:]
    if "." not in key and len(words) > 1:
        return key + "." + words[1], words[2:]
    return key, words[1:]


def parse(argv):
    key, words = command_name(list(argv))
    if key not in actions:
        raise Failure("unknown_command", "请运行 ot capabilities", command=key)
    if words == ["--help"] or words == ["-h"]:
        return "system.schema", {"command": key}
    action = actions[key]
    schema = action.model.model_json_schema()["properties"]
    data = {}
    while words:
        flag = words.pop(0)
        if flag == "--json":
            if not words or not isinstance(obj := decode(words.pop(0)), dict):
                raise ValueError("--json 接收对象、@文件名或 - 标准输入")
            if data.keys() & obj.keys():
                raise ValueError("参数重复")
            data.update(obj)
            continue
        if flag.startswith("--"):
            name = flag[2:].replace("-", "_")
            if name not in schema:
                raise ValueError(f"未知参数 {flag}")
            if schema[name].get("type") == "boolean":
                raw = "true"
                if words and words[0] in {"true", "false"}:
                    raw = words.pop(0)
            elif words:
                raw = words.pop(0)
            else:
                raise ValueError(f"{flag} 缺少值")
        elif action.positional:
            name = action.positional
            raw = flag
        else:
            raise ValueError(f"请检查参数 {flag}")
        if name in data:
            raise ValueError(f"重复参数 {name}")
        field = schema[name]
        if field.get("type") == "array" and name == "symbols" and not raw.startswith(("[", "@", "-")):
            data[name] = [s.strip() for s in raw.split(",")]
        elif field.get("type") in {"array", "object", "boolean"} or "$ref" in field or "allOf" in field:
            data[name] = decode(raw)
        elif field.get("type") == "integer" and "enum" in field:
            data[name] = int(raw)
        else:
            data[name] = raw
    if key == "screen.run" and isinstance(data.get("filters"), dict):
        data["filters"].setdefault("limit", 500)
    return key, action.model.model_validate(data).model_dump(by_alias=True, exclude_none=True)


def describe(key):
    if key not in actions:
        raise Failure("unknown_command", "没有该命令", command=key)
    op = actions[key]
    errors = {"invalid_input": "按 input 修正参数", "service_error": "查看错误信息"}
    recovery = "修正参数或恢复服务后重试"
    if op.target == "browser":
        errors.update(
            disconnected="仅当前浏览器操作需要 system bridge",
            conflict="重读当前版本后重新核对变更",
            forbidden="检查 OT_BRIDGE_TOKEN 和页面来源",
            unknown_result="重读目标确认结果，不能直接重试写入",
            partial="检查已完成项和失败项，仅重试未完成部分",
            busy="等待上一个操作完成",
            not_found="重新获取对象 ID",
            unavailable="确认图表和历史数据已就绪",
            too_large="减小返回范围",
            failed="检查页面返回的失败原因",
        )
    if op.target in {"api", "local-api"} or op.effect == "sync":
        errors.update(api_unavailable="检查 OT_API 和服务状态", api_error="检查状态码和请求条件")
    if op.target == "local-api":
        errors.update(local_only="Pine 任务需要本机 API", timeout="凭 id 查询 pine status")
    if op.target == "public":
        errors.update(source_error="检查公开数据源的响应或限频后重试")
        recovery = "只按需访问公开数据源，不落库。核对品种和日期范围后重试。"
    if key in {"market.history", "market.macro"}:
        errors.update(cache_miss="使用已有快照的时间范围，或去掉 --cache-only 联网获取")
    if key in {"pine.check", "pine.run", "pine.batch", "indicator.compute"}:
        errors.update(
            pine_error="检查 Pine 代码及行号", worker_error="检查 Node 和 frontend 依赖", timeout="检查任务或缩小范围"
        )
    if key in {"pine.run", "pine.batch"}:
        errors.update(run_failed="按 id 查询任务错误", partial="按 errors 中的 index 检查失败项")
    if key in {"market.bars", "market.export", "market.funding", "indicator.compute"}:
        errors.update(invalid_page="检查行情分页与时间边界", wrong_series="核对品种 ID 和周期", empty="扩大行情范围")
    if op.target == "cache":
        errors.update(
            incomplete="核对 coverage.missing 和 invalid",
            interrupted="用 resume 的固定范围重试",
            insufficient_space="减小同步范围或确认可用空间",
        )
    if op.effect == "write":
        if key.startswith(("chart.", "indicator.")):
            recovery = "先预览，再带 chart.read 的 revision 修改。用返回的新 revision 执行 chart.undo 或 chart.redo。"
        elif key.startswith("alert."):
            recovery = "先预检，再按 alert.list 返回的版本维护。部分成功时重读清单，只处理未完成项。"
        else:
            recovery = "更新前读取 version。恢复已有文档用 restore 和 previous。删除后不能用 restore。"
    elif op.effect == "export":
        errors.update(exists="选用新的路径")
        recovery = "使用新路径导出，未完成的 .partial 文件不能作为最终结果。"
    elif op.effect == "sync":
        recovery = "预览缺口，按相同品种、周期和范围重试，仅下载仍缺失的部分。"
    elif op.effect == "submit":
        recovery = "先用 --dry-run 检查。提交结果不明确时先查询已有任务或快照。"
    elif op.effect == "listen":
        recovery = "按 Ctrl+C 退出，重新启动获得新凭据。"
    return {
        "command": key,
        "description": op.title,
        "effect": op.effect,
        "target": op.target,
        "positional": op.positional,
        "input": op.model.model_json_schema(),
        "result": op.result,
        "output": output_schema(key),
        "errors": errors,
        "preview": "dry_run" in op.model.model_fields,
        "recovery": recovery,
    }


def execute(key, a):
    op = actions[key]
    if key == "system.capabilities":
        return {
            "commands": [
                {"command": k, "effect": v.effect, "target": v.target, "description": v.title}
                for k, v in actions.items()
            ],
            "usage": "ot <group> <action> [--json @file | --json -] | ot schema <group.action> | --dry-run",
        }
    if key == "system.schema":
        return describe(a["command"])
    if key == "system.bridge":
        from .bridge import serve

        return serve(a["origin"])
    if op.target == "browser":
        from .bridge import send

        if key == "pine.save":
            from .pine import source

            a["source"] = source(a)
            a.pop("file", None)
        if key == "chart.layout":
            for item in a["cells"]:
                item["symbol"] = symbol_id(item["symbol"])
        if key == "watchlist.put":
            a["symbols"] = list(dict.fromkeys(map(symbol_id, a["symbols"])))
        if key.startswith("alert."):
            for rule in a.get("rules", [a.get("rule", {})]):
                if "symbols" in rule:
                    rule["symbols"] = list(dict.fromkeys(map(symbol_id, rule["symbols"])))
        return send(key, a)
    if op.target == "local-api" and urlsplit(api_origin()).hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise Failure("local_only", "Pine 任务和源码只允许交给本机 API")
    if key == "system.health":
        return local_program(["research_cli", "health"])
    if op.target == "public":
        from .public_market import run

        return run(key, a)
    if key in {"data.catalog", "data.read"}:
        from .local_data import run
        return run(key, a)
    if key == "system.jobs":
        return local_program(["market_data_cli", "jobs", "status", "--json"])
    if key == "screen.saved":
        if a["dry_run"]:
            return {"id": a["id"], "asOf": a.get("as_of"), "wouldSaveSnapshot": "as_of" not in a}
        return local_program(["research_cli", "screener", a["id"]] + (["--as-of", a["as_of"]] if "as_of" in a else []))
    if key in ("market.history", "market.macro"):
        group, name = ("prices", "instrument") if key == "market.history" else ("macro", "series")
        return local_program(
            ["market_data_cli", group, "history", "--" + name, a[name], "--period", a["period"]]
            + (["--cache-only"] if a["cache_only"] else [])
        )
    api = Api()
    try:
        if key.startswith(("pine.", "indicator.", "screen.")):
            from .pine import run
        else:
            from .market import run
        return run(key, a, api)
    finally:
        api.client.close()


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    key, _ = command_name(argv)
    envelope = {"schemaVersion": 1}
    try:
        key, a = parse(argv)
        if key == "system.bridge":
            result = execute(key, a)
        else:
            from contextlib import redirect_stdout

            output = sys.stdout
            with redirect_stdout(sys.stderr):
                if key == "market.bars":
                    from .market import write_bars

                    api = Api()
                    try:
                        write_bars(api, a, {**envelope, "ok": True, "command": key}, output)
                    finally:
                        api.client.close()
                    return 0
                result = execute(key, a)
        print(
            json.dumps(
                {**envelope, "ok": True, "command": key, "data": result},
                ensure_ascii=False,
                allow_nan=False,
                default=str,
            )
        )
        return 0
    except (Exception, KeyboardInterrupt) as exc:
        if isinstance(exc, ValidationError):
            exc = Failure(
                "invalid_input", "参数不符合命令定义", issues=exc.errors(include_input=False, include_url=False)
            )
        code = (
            "invalid_input"
            if isinstance(exc, ValueError)
            else "interrupted"
            if isinstance(exc, KeyboardInterrupt)
            else "service_error"
        )
        error = {"code": getattr(exc, "code", code), "message": str(exc), **getattr(exc, "details", {})}
        print(json.dumps({**envelope, "ok": False, "command": key, "error": error}, ensure_ascii=False, default=str))
        return 1


if __name__ == "__main__":
    sys.exit(main())
