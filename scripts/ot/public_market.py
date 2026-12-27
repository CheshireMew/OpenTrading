"""Explicit online reads, independent of the local catalog and running API."""

from datetime import date, datetime, timedelta, timezone
import time
from urllib.error import HTTPError
import zipfile

from app.infra.market_data import deribit, public_reports
from app.infra.market_data.http import HttpPolicy, UrllibJsonTransport
from app.infra.structured_data import StructuredDataError
from .core import Failure, bounds


def run(key, args):
    policy = HttpPolicy(timeout_seconds=18, attempts=2, max_response_bytes=8 * 1024**2, log_errors=False)
    client = UrllibJsonTransport(policy)
    symbol = args.get("symbol", "").strip().upper()
    feed = key.split(".")[1]
    if feed == "dvol":
        start, stop = bounds(args)
        if start is None:
            days = {"1m": 1, "1h": 30, "1d": 365}[args["tf"]]
            start = stop - days * 86400000
    elif feed != "options":
        stop = args.get("to") or datetime.now(timezone.utc).date() + timedelta(days=1)
        start = args.get("from") or (stop - timedelta(days=90) if feed == "finra" else date(1900, 1, 1))
        if start >= stop:
            raise ValueError("from 必须早于 to，日期格式为 YYYY-MM-DD")
    try:
        if feed == "dvol":
            dataset = "deribit/dvol"
            result = deribit.dvol(client, symbol, args["tf"], start, stop, int(time.time() * 1000))
        elif feed == "options":
            dataset = "deribit/options"
            result = deribit.options(client, symbol)
        elif feed == "cot":
            dataset = "cftc/tff"
            result = public_reports.cot(client, symbol, start, stop)
        elif feed == "finra":
            dataset = "finra/" + args["dataset"]
            result = public_reports.finra(symbol, args["dataset"], start, stop, policy)
        elif feed == "factors":
            symbol = "US"
            dataset = "famafrench/" + args["model"]
            result = public_reports.factors(client, args["model"], args["tf"], start, stop)
        else:
            raise ValueError("未知公开数据源")
    except HTTPError as exc:
        raise Failure("source_error", f"{dataset} HTTP {exc.code}", status=exc.code) from exc
    except (OSError, RuntimeError, TypeError, KeyError, StructuredDataError, zipfile.BadZipFile) as exc:
        raise Failure("source_error", f"{dataset} 查询失败，{exc}") from exc
    url, metadata, rows = result
    return dict(
        dataset=dataset,
        symbol=symbol,
        source=url,
        retrievedAt=int(time.time() * 1000),
        metadata=metadata,
        rows=rows,
        count=len(rows),
    )
