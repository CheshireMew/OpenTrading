"""Aggregate verified source candles; never invent trades during market closures."""

from bisect import bisect_right
import math
import asyncio
import time
from app.contracts.chart_workspace import ChartBars, ChartBar
from app.domain.market.chart_intervals import (
    CUSTOM_INTERVAL_LIMITS,
    interval_source,
    interval_bounds,
    shift_interval,
    has_trading_sessions,
)
from app.domain.market.candles import current_candle_open_ms, candle_end_ms
from app.domain.market.constants import timeframe_to_milliseconds


def custom_source(info, timeframe):
    if timeframe in info.timeframes or info.market not in {"spot", "usdm", "coinm", "index", "fx", "commodity", "stock", "etf"}:
        return None
    available = info.timeframes
    if info.exchange == "hyperliquid" and timeframe.endswith(("w", "M")):
        # Thursday weeks and fixed 30-day candles straddle calendar boundaries.
        available = ["1d"]
    return interval_source(
        timeframe, available, session_market=has_trading_sessions(info) and info.market not in {"stock", "etf"}
    )


def supports_timeframe(info, timeframe):
    return timeframe in info.timeframes or custom_source(info, timeframe) is not None


def interval_symbol(info):
    units = {
        unit: limit
        for unit, limit in CUSTOM_INTERVAL_LIMITS.items()
        if info.market in {"spot", "usdm", "coinm", "index", "fx", "commodity", "stock", "etf"}
        and interval_source(
            "2" + unit,
            info.timeframes,
            session_market=has_trading_sessions(info) and info.market not in {"stock", "etf"},
        )
        is not None
    }
    if not units:
        return info
    return info.model_copy(update={"metadata": {**info.metadata, "custom_timeframes": units}})


def index_session_windows(info, start, end):
    from app.infra.market_calendar import chart_session_windows

    return chart_session_windows(info, start, end)


def with_session_bounds(data):
    if not has_trading_sessions(data.symbol) or data.timeframe.endswith(("d", "w", "M")) or not data.bars:
        return data
    windows = index_session_windows(data.symbol, data.bars[0].time, data.bars[-1].closeTime)
    starts = [left for left, _ in windows]
    bars = []
    observed = data.observed_at or int(time.time() * 1000)
    if data.symbol.metadata.get("data_status") == "delayed":
        observed -= 15 * 60000
    for bar in data.bars:
        index = bisect_right(starts, bar.time) - 1
        if index < 0 or bar.time >= windows[index][1]:
            bars.append(bar)
            continue
        left, right = windows[index]
        closing = min(bar.closeTime, right)
        bars.append(
            bar.model_copy(
                update={
                    "sessionStart": left,
                    "sessionEnd": right,
                    "closeTime": closing,
                    "closed": bar.closed or closing <= observed,
                }
            )
        )
    return data.model_copy(update={"bars": bars})


def aggregate_result(aggregator, info, asof):
    if info.exchange == "hyperliquid":
        # A quiet market can stop publishing within the last custom interval.
        # Keep the complete groups without inventing missing trades.
        return aggregator.result(asof, strict=False)
    if info.market in {"stock", "etf"} and aggregator.timeframe.endswith(("d", "w", "M")) and aggregator.groups:
        from app.infra.market_calendar import equity_periods

        periods = equity_periods(info, aggregator.timeframe, min(aggregator.groups), max(aggregator.groups))
        for key, group in aggregator.groups.items():
            period = periods.get(key)
            if period:
                group.update(closeTime=period["end"], sessionStart=period["start"], sessionEnd=period["end"])
    return aggregator.result(asof, has_trading_sessions(info))


class SourceAggregator:
    """Keep target candles rather than retaining every historical source row."""

    def __init__(self, timeframe):
        self.timeframe, self.groups = timeframe, {}

    def add(self, bar):
        bounds = interval_bounds(bar.time, self.timeframe, bar.sessionStart, bar.sessionEnd)
        if bounds is None:
            return
        start, end = bounds
        group = self.groups.get(start)
        if group is None:
            group = {
                "time": start,
                "closeTime": end,
                "open": bar.open,
                "high": bar.high,
                "low": bar.low,
                "close": bar.close,
                "volume": 0.0,
                "closed": True,
                "closeOnly": False,
                "first": bar.time,
                "last": bar.time,
                "cursor": bar.closeTime,
                "duration": 0,
                "sessionStart": bar.sessionStart,
                "sessionEnd": bar.sessionEnd,
            }
            self.groups[start] = group
        if bar.time < group["first"]:
            group["first"] = bar.time
            group["open"] = bar.open
        if bar.time >= group["last"]:
            group["last"] = bar.time
            group["cursor"] = bar.closeTime
            group["close"] = bar.close
        group["duration"] += bar.closeTime - bar.time
        group["high"] = max(group["high"], bar.high)
        group["low"] = min(group["low"], bar.low)
        group["volume"] += bar.volume
        group["closed"] &= bar.closed
        group["closeOnly"] |= bar.closeOnly

    def result(self, now, session_market=False, *, strict=True):
        result = []
        continuous = not session_market or not self.timeframe.endswith(("d", "w", "M"))
        for _, group in sorted(self.groups.items()):
            gap = group["duration"] != group["cursor"] - group["first"]
            if continuous and (
                gap or group["first"] != group["time"] or group["cursor"] < min(group["closeTime"], now)
            ):
                if not strict:
                    continue
                if not result and group["first"] != group["time"] and not gap:
                    continue
                raise ValueError("自定义周期缺少完整源 K 线，请补齐行情后重试")
            values = {key: value for key, value in group.items() if key not in {"first", "last", "cursor", "duration"}}
            values["closed"] &= values["closeTime"] <= now
            result.append(ChartBar(**values))
        return result


def aggregate_source(bars, timeframe, now, *, session_market=False, info=None):
    aggregator = SourceAggregator(timeframe)
    for bar in bars:
        aggregator.add(bar)
    return aggregate_result(aggregator, info, now) if info is not None else aggregator.result(now, session_market)


async def verify_source(info, base, bars, start, end):
    if not has_trading_sessions(info):
        return
    from app.services.chart_replay_coverage import daily_replay_coverage, index_replay_coverage
    from app.infra.executor import run_external_io

    coverage = await run_external_io(
        lambda: (
            daily_replay_coverage(info, base, start, end, bars, 1000)
            if base.endswith(("d", "w", "M"))
            else index_replay_coverage(info, start, end, bars, 1000)
        )
    )
    if not coverage.complete:
        raise ValueError("自定义周期的源行情有缺口或交易日历不可验证")


def index_intraday_bounds(info, timeframe, limit, start, end):
    size = timeframe_to_milliseconds(timeframe)
    days = max(35, min(limit * 3, math.ceil(limit * size / 86400000) * 4 + 35))
    first = start if start is not None else end - days * 86400000
    windows = index_session_windows(info, first, end)
    selected = []
    for left, right in windows:
        cursor = left
        while cursor <= end and cursor < right:
            if start is None or cursor >= start:
                selected.append((cursor, min(cursor + size, right)))
            cursor += size
    selected = selected[:limit] if start is not None else selected[-limit:]
    return (selected[0][0], selected[-1][1]) if selected else (end, end)


def interval_window(info, timeframe, time):
    if not supports_timeframe(info, timeframe):
        raise ValueError(f"{info.name} 不支持 {timeframe} 周期")
    if info.exchange == "hyperliquid" and timeframe in {"1w", "1M"}:
        # Hyperliquid weeks and 30-day candles start at multiples of their duration.
        step = timeframe_to_milliseconds(timeframe)
        start = time // step * step
        return {"time": start, "closeTime": start + step}
    if has_trading_sessions(info) and timeframe.endswith(("m", "h")):
        for left, right in index_session_windows(info, time, time + 35 * 86400000):
            if right > time:
                start, end = interval_bounds(max(time, left), timeframe, left, right)
                return {"time": start, "closeTime": end}
        raise ValueError("无法在已核实的交易日历中找到该时间的 K 线")
    if info.market in {"stock", "etf"} and timeframe.endswith(("d", "w", "M")):
        from app.infra.market_calendar import equity_periods

        periods = equity_periods(info, timeframe, time, time + 70 * 86400000)
        for start, period in sorted(periods.items()):
            if period["end"] > time:
                return {"time": start, "closeTime": period["end"]}
        raise ValueError("无法在已核实的交易日历中找到该时间的 K 线")
    start, end = interval_bounds(time, timeframe)
    return {"time": start, "closeTime": end}


async def load_custom_bars(market, info, timeframe, limit, start, end, *, capture=None):
    base = custom_source(info, timeframe)
    if base is None:
        raise ValueError(f"{info.name} 不支持 {timeframe} 周期")
    now = int(time.time() * 1000)
    end = min(now, end if end is not None else now)
    asof = now - (15 * 60000 if info.metadata.get("data_status") == "delayed" else 0)
    aggregator = SourceAggregator(timeframe)
    captured = [] if capture is not None else None
    source = []
    observed = None
    previous = None
    if start is None:
        cursor = min(end, asof)
        while True:
            data = await market.bars(info.id, base, limit=1000, start=None, end=cursor)
            if not data.bars:
                break
            info = data.symbol
            observed = max(observed or 0, data.observed_at or 0)
            source.append(data.source)
            first, last = data.bars[0], data.bars[-1]
            if last.time > cursor or previous is not None and last.time >= previous.time:
                raise ValueError("自定义周期行情分页没有前进")
            await verify_source(data.symbol, base, data.bars, first.time, min(cursor + 1, asof))
            for left, right in zip(data.bars, data.bars[1:]):
                if right.time < left.closeTime:
                    raise ValueError("自定义周期的源行情有重叠")
                if not has_trading_sessions(info) and left.closeTime != right.time:
                    raise ValueError("自定义周期的源行情有缺口")
            if previous is not None and not has_trading_sessions(info) and last.closeTime != previous.time:
                raise ValueError("自定义周期的源行情有缺口")
            for bar in data.bars:
                aggregator.add(bar)
            if captured is not None:
                captured.extend(data.bars)
            if len(aggregator.groups) >= limit + 1:
                break
            if has_trading_sessions(info) and info.market not in {"index", "stock", "etf"} and len(data.bars) < 1000:
                break
            previous = first
            cursor = first.time - 1
        bars = aggregate_result(aggregator, info, min(asof, end + 1))[-limit:]
        if capture is not None:
            capture["bars"] = sorted(captured, key=lambda bar: bar.time)
        return ChartBars(
            symbol=info,
            timeframe=timeframe,
            bars=bars,
            source="aggregate:" + base + ":" + ",".join(dict.fromkeys(source)),
            observed_at=observed,
        )
    anchor = interval_bounds(min(end, asof), timeframe)[0]
    lower = interval_bounds(start, timeframe)[0]
    if start is not None and lower < start:
        lower = interval_bounds(lower, timeframe)[1]
    if info.market in {"spot", "usdm", "coinm"}:
        lower = max(0, lower)
    upper = min(interval_bounds(anchor, timeframe)[1], shift_interval(lower, timeframe, limit))
    if has_trading_sessions(info) and timeframe.endswith(("m", "h")):
        lower, upper = index_intraday_bounds(info, timeframe, limit, start, min(end, asof))
    history = info.metadata.get("history_start")
    if isinstance(history, (int, float)):
        lower = max(lower, int(history))
    if info.market in {"stock", "etf", "fx", "commodity"} and base.endswith(("m", "h")):
        lower = interval_window(info, base, lower)["time"]
    else:
        aligned = current_candle_open_ms(lower, base)
        if aligned < lower:
            lower = candle_end_ms(aligned, base)
    cursor = lower
    observed = None
    while cursor < min(upper, now + 1):
        data = await market.bars(info.id, base, limit=1000, start=cursor, end=min(upper - 1, now))
        if not data.bars:
            break
        info = data.symbol
        observed = data.observed_at
        source.append(data.source)
        await verify_source(data.symbol, base, data.bars, cursor, min(upper, asof))
        for bar in data.bars:
            if bar.time < cursor or previous is not None and bar.time < previous.closeTime:
                raise ValueError("自定义周期行情分页没有前进")
            if previous is not None and not has_trading_sessions(info) and previous.closeTime != bar.time:
                raise ValueError("自定义周期的源行情有缺口")
            aggregator.add(bar)
            previous = bar
            if captured is not None:
                captured.append(bar)
        next_start = data.bars[-1].closeTime
        if next_start <= cursor:
            raise ValueError("自定义周期行情分页没有前进")
        cursor = next_start
        if len(data.bars) < 1000:
            break
    bars = aggregate_result(aggregator, info, min(asof, end + 1))
    bars = [bar for bar in bars if bar.time <= end and (start is None or bar.time >= start)]
    if capture is not None:
        capture["bars"] = captured
    return ChartBars(
        symbol=info,
        timeframe=timeframe,
        bars=bars[:limit] if start is not None else bars[-limit:],
        source="aggregate:" + base + ":" + ",".join(dict.fromkeys(source)),
        observed_at=observed,
    )


async def pump_custom_bars(market, info, timeframe, emit):
    """Reuse the native channel and replace constituent updates, including volume."""
    async def publish(kind, **payload):
        result = emit(kind, **payload)
        if result is not None:
            await result

    base = custom_source(info, timeframe)
    queue = asyncio.Queue(maxsize=2000)
    market.subscribe(info.id, base, queue)
    native = {}
    published = {}
    last_repair = 0.0
    oldest = None
    clock = 0

    def merge(bar):
        nonlocal oldest
        if oldest is not None and bar.closeTime <= oldest:
            return
        before = native.get(bar.time)
        if before is not None:
            if before.closed and not bar.closed:
                return
            if not bar.closed and bar.volume < before.volume:
                return
        native[bar.time] = bar

    async def repair():
        nonlocal oldest, last_repair, info
        capture = {}
        result = await load_custom_bars(market, info, timeframe, 2, None, None, capture=capture)
        info = result.symbol
        oldest = result.bars[0].time if result.bars else None
        for bar in capture["bars"]:
            merge(bar)
        last_repair = time.monotonic()
        return result

    try:
        initial = await repair()
        clock = (initial.observed_at or int(time.time() * 1000)) - (
            15 * 60000 if info.metadata.get("data_status") == "delayed" else 0
        )
        for bar in initial.bars:
            await publish("bar", live=False, observed_at=initial.observed_at, bar=bar.model_dump())
            published[bar.time] = bar.model_dump()
        while True:
            message = await queue.get()
            if message.get("type") == "status":
                await publish(
                    "status",
                    status=message.get("status", "connecting"),
                    **({"error": message["error"]} if message.get("error") else {}),
                )
                continue
            if message.get("type") != "bar":
                continue
            incoming = ChartBar.model_validate(message["bar"])
            previous = max(native.values(), key=lambda bar: bar.time, default=None)
            merge(incoming)
            clock = max(
                clock,
                message.get("observed_at")
                or int(time.time() * 1000) - (15 * 60000 if info.metadata.get("data_status") == "delayed" else 0),
            )
            asof = clock
            try:
                if previous is not None and incoming.time > previous.closeTime:
                    await verify_source(info, base, [previous, incoming], previous.time, incoming.closeTime)
                result = aggregate_source(sorted(native.values(), key=lambda bar: bar.time), timeframe, asof, info=info)
                if (
                    any(bar.closeTime <= asof and not bar.closed for bar in result)
                    and time.monotonic() - last_repair >= 1
                ):
                    await repair()
                    merge(incoming)
                    result = aggregate_source(
                        sorted(native.values(), key=lambda bar: bar.time), timeframe, asof, info=info
                    )
            except ValueError:
                if time.monotonic() - last_repair < 1:
                    continue
                await repair()
                merge(incoming)
                result = aggregate_source(sorted(native.values(), key=lambda bar: bar.time), timeframe, asof, info=info)
            bounds = interval_bounds(incoming.time, timeframe, incoming.sessionStart, incoming.sessionEnd)
            for bar in result[-2:]:
                payload = bar.model_dump()
                if published.get(bar.time) == payload:
                    continue
                await publish(
                    "bar",
                    live=bool(message.get("live")) and bounds is not None and bar.time == bounds[0],
                    observed_at=message.get("observed_at"),
                    bar=payload,
                )
                published[bar.time] = payload
            if len(result) > 2:
                oldest = result[-2].time
                native = {time: bar for time, bar in native.items() if bar.time >= oldest}
                published = {time: bar for time, bar in published.items() if time >= oldest}
    finally:
        market.unsubscribe(info.id, base, queue)
