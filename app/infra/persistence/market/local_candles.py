"""Single read policy for supplementary candles. Never used to deduplicate writes."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
import math
import re
import sqlite3
import time
import zlib

from sqlalchemy import bindparam, inspect, select, text
from sqlalchemy.exc import SQLAlchemyError

from app.domain.market.candles import candle_count_between, candle_end_ms, current_candle_open_ms, utc_datetime
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.resampling import aggregate_complete, synthesis_sources
from app.infra.db.schema import BinanceMarketResearchSeries as Research
from app.infra.persistence.market import alphapilot, market_windows

FIELDS = ("open", "high", "low", "close", "volume")
ALPHA = "kline/1h/binance"
BAD_DATA = (ValueError, TypeError, OverflowError, IndexError, KeyError, AttributeError)


def identity(symbol, default_exchange):
    qualified = re.fullmatch(r"(binance|okx):(spot|usdm):([\w.-]+)", symbol)
    if qualified:
        return qualified.groups()
    pair = re.fullmatch(r"(?:(binance|okx):)?([\w.-]+)/([\w.-]+)", symbol)
    if pair:
        exchange, base, quote = pair.groups()
        exchange = exchange or default_exchange
        if exchange in ("binance", "okx"):
            return exchange, "spot", base + ("-" if exchange == "okx" else "") + quote


def normalize(values, tf, observed, close):
    stamp = int(values[0])
    if stamp != values[0] or current_candle_open_ms(stamp, tf) != stamp:
        return
    if candle_end_ms(stamp, tf) != close or close > observed:
        return
    o, h, low, c, v = map(float, values[1:6])
    if all(map(math.isfinite, (o, h, low, c, v))) and 0 < low <= min(o, c) <= max(o, c) <= h and v >= 0:
        return [stamp, o, h, low, c, v]


@dataclass
class LocalRead:
    rows: list
    origins: dict[int, str]
    matches: Counter = field(default_factory=Counter)
    conflicts: Counter = field(default_factory=Counter)
    examples: list = field(default_factory=list)
    issues: set = field(default_factory=set)

    @property
    def sources(self):
        return Counter(self.origins.values())

    def add(self, row, name, merged):
        stamp = row[0]
        self.matches[name] += 1
        if stamp not in merged:
            merged[stamp] = row
            self.origins[stamp] = name
        elif any(
            not math.isclose(x, y, rel_tol=1e-10, abs_tol=1e-12) for x, y in zip(merged[stamp][1:6], row[1:6])
        ):
            self.conflicts[name] += 1
            if len(self.examples) < 5:
                self.examples.append({"time": stamp, "kept": self.origins[stamp], "ignored": name})


def _research(connection, market, code, periods, start, stop):
    stmt = (
        select(Research.period, Research.timestamp, Research.payload, Research.created_at)
        .where(
            Research.market == market,
            Research.symbol == code,
            Research.series == "klines",
            Research.contract_type == "",
            Research.period.in_(periods),
            Research.timestamp >= start,
            Research.timestamp < stop,
        )
        .order_by(Research.timestamp.desc(), Research.id.desc())
    )
    for tf, stamp, payload, created in connection.execute(stmt):
        if isinstance(payload, dict) and payload.get("open_time") == stamp:
            yield (
                tf,
                [stamp, *(payload.get(k) for k in FIELDS)],
                alphapilot.milliseconds(created),
                payload.get("close_time"),
            )


def _legacy(connection, market, code, periods, start, stop):
    quote = next((q for q in ("USDT", "USDC", "FDUSD", "BUSD", "BTC", "ETH") if code.endswith(q)), None)
    if not quote:
        return
    pair = code[: -len(quote)] + "/" + quote + (":PERPETUAL" if market == "usdm" else "")
    stmt = text("""
        SELECT s.timeframe,b.observed_at,b.open,b.high,b.low,b.close,b.volume,s.retrieved_at
        FROM signal_lab_price_snapshots s JOIN signal_lab_price_bars b ON b.snapshot_hash=s.snapshot_hash
        WHERE s.canonical_code=:code AND s.is_latest=1 AND s.timeframe IN :periods
          AND ((s.provider=:provider AND s.price_basis='raw')
               OR (:provider='spot' AND s.provider='binance' AND s.timeframe='1d'
                   AND s.price_basis IN ('raw','both')))
          AND b.observed_at>=:start AND b.observed_at<:stop
        ORDER BY s.retrieved_at DESC, b.observed_at DESC
    """).bindparams(bindparam("periods", expanding=True))
    for tf, at, *fields, retrieved in connection.execute(
        stmt,
        {
            "code": pair + "@BINANCE",
            "provider": "perpetual" if market == "usdm" else "spot",
            "periods": periods,
            "start": utc_datetime(start).isoformat(),
            "stop": utc_datetime(stop).isoformat(),
        },
    ):
        if tf in periods:
            stamp = alphapilot.milliseconds(at)
            yield tf, [stamp, *fields], alphapilot.milliseconds(retrieved), candle_end_ms(stamp, tf) - 1


def _supplements(connection, root, scope, periods, start, stop, now, issues, limit):
    exchange, market, code = scope
    pages = {}

    def accept(name, tf, raw, observed, close):
        try:
            if tf in periods and start <= raw[0] < stop:
                row = normalize(raw, tf, min(now, observed), close)
                if row:
                    pages.setdefault((tf, name), {}).setdefault(row[0], row)
        except BAD_DATA:
            issues.add(f"{name}: invalid candle")

    def optional(name, load):
        try:
            load()
        except BAD_DATA + (OSError, ImportError, sqlite3.Error, zlib.error, SQLAlchemyError) as exc:
            issues.add(f"{name}: {type(exc).__name__}")

    def dashboard():
        for row in market_windows.board(root, market, code):
            if isinstance(row, list) and len(row) >= 7:
                accept("binance.window", "5m", row, now, int(row[6]) + 1)

    def sql(name, table, load):
        # Keep an optional or outdated research schema from poisoning the main transaction.
        with connection.begin_nested():
            if inspect(connection).has_table(table):
                for tf, raw, observed, close in load(connection, market, code, periods, start, stop):
                    if isinstance(close, int):
                        accept(name, tf, raw, observed, close + 1)

    def alpha():
        key = alphapilot.datasets(root).get(ALPHA)
        if not key:
            return
        observed = alphapilot.milliseconds(key[1]["synced_until"])
        for item in alphapilot.binance_series(root, ALPHA, code, start, stop, issues, latest=bool(limit)):
            stamp = alphapilot.milliseconds(item["datetime"])
            accept("alphapilot.binance", "1h", [stamp, *(item[k] for k in FIELDS)], observed, stamp + 3600000)
            if limit and len(pages.get(("1h", "alphapilot.binance"), {})) >= limit:
                break

    def remote():
        for symbol, tf, observed, bars in market_windows.remote(root, issues, since=start):
            if symbol == ":".join(scope) and tf in periods:
                for raw in bars:
                    accept("remote", tf, raw, observed, raw[6])

    if exchange == "binance":
        if "5m" in periods:
            optional("binance.window", dashboard)
        optional("binance.research", lambda: sql("binance.research", Research.__tablename__, _research))
        if market == "usdm" and "1h" in periods:
            optional("alphapilot.binance", alpha)
        optional("history.snapshot", lambda: sql("history.snapshot", "signal_lab_price_snapshots", _legacy))
    optional("remote", remote)
    return pages


def merge_local(
    connection,
    root,
    symbol,
    timeframe,
    start,
    end,
    primary,
    *,
    default_exchange="binance",
    limit=None,
    audit=False,
    lower_read=None,
    direct_times=None,
    direct_origins=None,
):
    """Inclusive open times, like KlineStore. Closed, identical market and period only."""
    merged = {int(row[0]): row for row in primary}
    origins = {t: "shared" if direct_times is None or t in direct_times else "shared.aggregate" for t in merged}
    if direct_origins:
        origins.update((t, source) for t, source in direct_origins.items() if t in merged)
    result = LocalRead(primary, origins, Counter(origins.values()))
    scope = identity(symbol, default_exchange)
    if root is None or not scope or end < start:
        return result
    now = int(time.time() * 1000)
    first = current_candle_open_ms(start, timeframe)
    if first < start:
        first = candle_end_ms(first, timeframe)
    stop = min(
        candle_end_ms(current_candle_open_ms(end, timeframe), timeframe), current_candle_open_ms(now, timeframe)
    )
    if first >= stop:
        return result

    def complete():
        if timeframe.endswith("M"):
            return False
        left = max(first, sorted(merged)[-limit]) if limit and len(merged) >= limit else first
        return len(merged) >= candle_count_between(left, stop - 1, timeframe) and all(
            t in merged for t in range(left, stop, timeframe_to_milliseconds(timeframe))
        )

    full = complete()
    if not audit and full:
        return result
    smaller = synthesis_sources(symbol, timeframe)
    ratio = max(1, timeframe_to_milliseconds(timeframe) // 3600000)
    periods = [timeframe] if full else [timeframe, *smaller]
    pages = _supplements(
        connection, root, scope, periods, first, stop, now, result.issues, (limit + 2) * ratio if limit else None
    )
    for (period, name), values in pages.items():
        if period == timeframe:
            for row in values.values():
                result.add(row, name, merged)
    for period in smaller:
        if complete():
            break
        lower = {}
        labels = {}
        for (tf, name), values in pages.items():
            if tf == period:
                for stamp, row in values.items():
                    bucket = current_candle_open_ms(stamp, timeframe)
                    if bucket not in merged and stamp not in lower:
                        lower[stamp], labels[stamp] = row, name
        if not lower:
            continue
        if lower_read:
            # Two cache windows years apart must not cause a multi-year minute read.
            ranges = []
            for bucket in sorted({current_candle_open_ms(t, timeframe) for t in lower}):
                right = candle_end_ms(bucket, timeframe)
                if ranges and bucket == ranges[-1][1] and right - ranges[-1][0] <= 31 * 86400000:
                    ranges[-1] = (ranges[-1][0], right)
                else:
                    ranges.append((bucket, right))
            for left, right in ranges:
                for row in lower_read(period, left, right - 1):
                    lower[row[0]], labels[row[0]] = row, "shared"
        for row in aggregate_complete(list(lower.values()), period, timeframe):
            if first <= row[0] < stop and row[0] not in merged:
                names = {
                    labels[t]
                    for t in range(row[0], candle_end_ms(row[0], timeframe), timeframe_to_milliseconds(period))
                }
                result.add(row, "+".join(sorted(names)) + f"@{period}", merged)
    times = sorted(merged)
    if limit:
        times = times[-limit:]
        result.origins = {t: origins[t] for t in times}
    result.rows = [merged[t] for t in times]
    return result
