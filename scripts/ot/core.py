import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import httpx

ROOT = Path(__file__).resolve().parents[2]


class Failure(Exception):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.details = code, details


def millis(value):
    if value is None:
        return None
    if isinstance(value, int) or value.isdigit():
        return int(value)
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not moment.tzinfo:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(moment.timestamp() * 1000)


def bounds(arg):
    start = millis(arg.get("from"))
    end = millis(arg.get("to")) if arg.get("to") is not None else int(time.time() * 1000)
    if start is not None and start >= end:
        raise ValueError("from 必须早于 to，时间为 ISO 8601 或毫秒")
    return start, end


def symbol_id(value, market="spot"):
    symbol = value.strip()
    if ":" in symbol:
        return symbol
    pair = symbol.upper().replace("/", "")
    if pair.endswith(".P"):
        pair, market = pair[:-2], "usdm"
    if not re.fullmatch(r"[A-Z0-9]+(?:USDT|USDC|FDUSD|BUSD|BTC|ETH)", pair):
        raise ValueError("请用 market search 查询完整品种 ID，如 binance:spot:BTCUSDT")
    return f"binance:{market}:{pair}"


def api_origin():
    origin = os.getenv("OT_API", "http://127.0.0.1:8000").rstrip("/")
    parsed = urlsplit(origin)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("OT_API 应为服务地址")
    return origin


class Api:
    def __init__(self):
        self.base = api_origin() + "/api/v1"
        self.chart = self.base + "/chart-workspace"
        self.client = httpx.Client(timeout=httpx.Timeout(120, connect=6), trust_env=False)

    def call(self, path, params=None, body=None, *, root=False):
        url = (self.base if root else self.chart) + path
        try:
            res = self.client.request(
                "POST" if body is not None else "GET",
                url,
                json=body,
                params={k: v for k, v in (params or {}).items() if v is not None},
            )
        except httpx.HTTPError as exc:
            raise Failure("api_unavailable", "检查 OpenTrading API 服务和 OT_API", cause=str(exc)) from exc
        if res.status_code >= 300:
            try:
                message = res.json().get("detail")
            except (ValueError, AttributeError):
                message = res.reason_phrase
            raise Failure("api_error", str(message), status=res.status_code, path=path)
        return res.json()


def local_program(args):
    run = subprocess.run(
        [sys.executable, "-B", "-m", "scripts." + args[0], *args[1:]],
        capture_output=True,
        cwd=ROOT,
        encoding="utf-8",
        env={**os.environ, "PYTHONUTF8": "1"},
    )
    try:
        value = json.loads(run.stdout or run.stderr)
    except ValueError as exc:
        raise Failure("service_error", (run.stderr or run.stdout)[-600:]) from exc
    if run.returncode:
        if value.get("request", {}).get("cache_only") and "no usable snapshot" in value.get("coverage", {}).get(
            "incomplete_reasons", []
        ):
            raise Failure("cache_miss", "该区间没有可用快照，请调整日期或允许联网查询", result=value)
        message = (
            (value.get("error") or {}).get("message") if isinstance(value.get("error"), dict) else value.get("message")
        )
        raise Failure("service_error", message or "原命令失败", result=value)
    return value.get("data", value) if value.get("schemaVersion") else value
