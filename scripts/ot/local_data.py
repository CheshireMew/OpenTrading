"""Local-only discovery and range reads for the OT CLI."""

from __future__ import annotations

import time

from app.domain.market.candles import candle_end_ms, current_candle_open_ms
from app.infra.persistence.market.local_candles import identity
from app.domain.market.web3_chains import web3_storage_symbol
from app.infra.db.database import build_database_runtime
from app.infra.persistence.market.kline_store import KlineStore
from app.infra.persistence.market.local_catalog import catalog, read_series
from config import settings
from .core import bounds, millis, symbol_id
from .market import cache, windows
from app.services.market.history_ranges import collect_missing_ranges, merge_missing_ranges


def _candles(store, storage, tf, start, stop, limit, *, continuous):
    sources, issues, rows, missing = set(), set(), [], []
    if start is None:
        latest = store.before_with_sources(storage, tf, stop, limit + 1)
        results = [(latest, None, None)]
    elif start >= stop:
        results = []
    elif continuous:
        results = (
            (store.read_with_sources(storage, tf, a, b - 1, audit=False), a, b) for a, b in windows(start, stop, tf)
        )
    else:
        results = [(store.read_with_sources(storage, tf, start, stop - 1, audit=False), None, None)]
    for result, a, b in results:
        issues.update(result.issues)
        if a is not None:
            missing.extend(
                collect_missing_ranges(cached_klines=result.rows, timeframe=tf, start_ts=a, end_ts_exclusive=b)
            )
        for row in result.rows:
            if len(rows) > limit:
                break
            rows.append(
                dict(
                    time=row[0],
                    open=row[1],
                    high=row[2],
                    low=row[3],
                    close=row[4],
                    volume=row[5],
                    source=result.origins[row[0]],
                )
            )
    truncated = len(rows) > limit
    rows = rows[-limit:] if start is None else rows[:limit]
    sources.update(row["source"] for row in rows)
    return dict(
        feed="candles",
        storage=storage,
        tf=tf,
        rows=rows,
        count=len(rows),
        sources=sorted(sources),
        truncated=truncated,
        issues=sorted(issues),
        missing=merge_missing_ranges(missing) if start is not None and continuous else None,
    )


def run(key, args):
    symbol, tf = args.get("symbol"), args.get("tf")
    if args.get("feed") == "candles":
        if not symbol or not tf:
            raise ValueError("candles 需要 --symbol 和 --tf")
        start, stop = bounds(args)
        scope = identity(symbol, settings.EXCHANGE_ID)
        if scope or (":" not in symbol and "/" not in symbol and symbol.upper().endswith(("USDT", "USDC", ".P"))):
            if scope:
                symbol = ":".join(scope)
            with cache(symbol_id(symbol), tf) as (_, store, name):
                # data.read selects by open time, unlike coverage/sync which
                # require whole periods. Still never return an unfinished bar.
                stop = min(candle_end_ms(current_candle_open_ms(stop - 1, tf), tf),
                           current_candle_open_ms(int(time.time() * 1000), tf))
                if start is not None:
                    start = candle_end_ms(current_candle_open_ms(start - 1, tf), tf)
                return _candles(
                    store, name, tf, start, stop, args["limit"], continuous=True
                )
        if symbol.startswith("web3:"):
            _, platform, address = symbol.split(":", 2)
            symbol = web3_storage_symbol(address, platform)
    runtime = build_database_runtime(settings)
    try:
        if key == "data.catalog":
            return catalog(runtime, settings.MARKET_DATA_DIR, args.get("query", ""))
        if args["feed"] == "candles":
            return _candles(
                KlineStore(database_runtime=runtime), symbol, tf, start, stop, args["limit"], continuous=False
            )
        start, stop = millis(args.get("from")), millis(args.get("to"))
        if start is not None and stop is not None and stop <= start:
            raise ValueError("from 必须早于 to")
        return read_series(
            runtime,
            settings.MARKET_DATA_DIR,
            args["feed"],
            symbol,
            tf,
            start,
            stop,
            args["limit"],
            snapshot=args.get("snapshot"),
            contract=args.get("contract", ""),
        )
    finally:
        runtime.dispose()
