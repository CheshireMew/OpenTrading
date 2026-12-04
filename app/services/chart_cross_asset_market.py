"""Native FX/futures OHLC; bounded shared reads and confirmed intraday persistence."""

import asyncio
import math
import time
from bisect import bisect_right
from collections import OrderedDict
from zoneinfo import ZoneInfo

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartQuote
from app.domain.market.candles import utc_datetime
from app.domain.market.chart_intervals import interval_bounds
from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.executor import run_external_io, run_database
from app.infra.market_calendar import chart_session_windows
from app.infra.market_data.equity_chart import EquityChartClient
from app.infra.market_data.exchange import MarketDataError
from app.services.chart_cross_asset_catalog import validate_quote_identity
from app.services.chart_custom_intervals import SourceAggregator, interval_window
from config import settings

DAY = 86400000


def source_period(info, timeframe):
    # Vendor hourly grain bars straddle the 07:45–08:30 Chicago break. Fine
    # observations are necessary to construct actual session-anchored hours.
    if info.metadata["calendar_market"] == "CMEGlobex_Grains" and timeframe in {"1h", "4h"}:
        return "15m"
    if timeframe in {"1h", "4h"}:
        return "1h"
    return "15m" if timeframe == "30m" else timeframe


def _session_bars(info, timeframe, rows, now):
    if not rows:
        return []
    windows = chart_session_windows(info, int(min(row[0] for row in rows)), int(max(row[0] for row in rows)))
    starts = [left for left, _ in windows]
    result = []
    for stamp, o, h, low, c, v in sorted(rows):
        index = bisect_right(starts, stamp) - 1
        if index < 0 or stamp >= windows[index][1]:
            continue
        left, right = windows[index]
        opening, closing = interval_bounds(stamp, timeframe, left, right)
        if stamp != opening:
            continue
        result.append(
            ChartBar(
                time=stamp,
                closeTime=closing,
                open=o,
                high=h,
                low=low,
                close=c,
                volume=v,
                closed=closing <= now,
                sessionStart=left,
                sessionEnd=right,
            )
        )
    return result


def parse_source(payload, info, timeframe, now):
    validate_quote_identity(info, payload.get("meta", {}))
    granularity = payload["meta"].get("dataGranularity")
    if granularity not in {timeframe, "60m" if timeframe == "1h" else timeframe}:
        raise MarketDataError("外汇或期货来源的 K 线周期不匹配")
    stamps = payload.get("timestamp") or []
    quotes = payload.get("indicators", {}).get("quote")
    if not isinstance(stamps, list) or not isinstance(quotes, list) or len(quotes) != 1:
        raise MarketDataError("外汇或期货 K 线格式无效")
    prices = quotes[0]
    if any(
        not isinstance(prices.get(key), list) or len(prices[key]) != len(stamps)
        for key in ("open", "high", "low", "close", "volume")
    ):
        raise MarketDataError("外汇或期货 OHLCV 列不完整")
    if not stamps:
        return []
    if any(
        isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) for value in stamps
    ):
        raise MarketDataError("外汇或期货 K 线时间无效")
    windows = chart_session_windows(info, int(min(stamps) * 1000), int(max(stamps) * 1000))
    starts = [left for left, _ in windows]
    rows = {}
    for index, value in enumerate(stamps):
        stamp = int(value * 1000)
        window = bisect_right(starts, stamp) - 1
        # A final quote exactly at a close belongs to the preceding candle.
        if window >= 0 and stamp == windows[window][1]:
            stamp -= 1
        if window < 0 or stamp >= windows[window][1]:
            continue
        left, right = windows[window]
        opening, closing = interval_bounds(stamp, timeframe, left, right)
        values = [prices[key][index] for key in ("open", "high", "low", "close")]
        if any(
            isinstance(price, bool) or not isinstance(price, (int, float)) or not math.isfinite(price)
            for price in values
        ):
            continue
        o, h, low, c = map(float, values)
        volume = prices["volume"][index]
        if info.market == "fx":
            volume = 0.0
        if (
            not isinstance(volume, (int, float))
            or not math.isfinite(volume)
            or volume < 0
            or h < max(o, c, low)
            or low > min(o, c, h)
            or info.market == "fx"
            and low <= 0
        ):
            raise MarketDataError("外汇或期货来源返回了无效的 OHLCV")
        previous = rows.get(opening)
        if int(value * 1000) != opening:
            # Yahoo appends a current/closing quote at its observation time.
            # It can update an existing bar, never create a full OHLC interval.
            if index != len(stamps) - 1 or previous is None:
                continue
        if previous:
            o = previous.open
            h = max(previous.high, h)
            low = min(previous.low, low)
            volume = max(previous.volume, volume)
        rows[opening] = ChartBar(
            time=opening,
            closeTime=closing,
            open=o,
            high=h,
            low=low,
            close=c,
            volume=volume,
            closed=closing <= now,
            sessionStart=left,
            sessionEnd=right,
        )
    return [rows[stamp] for stamp in sorted(rows)]


class ChartCrossAssetMarket:
    def __init__(self, store=None, client=None):
        self.store = store
        self.client = client or EquityChartClient()
        self.requests = {}
        self.waiters = {}
        self.cache = OrderedDict()
        self.slots = asyncio.Semaphore(3)
        self.closed = False

    async def _read(self, info, interval, start=None, end=None):
        if self.closed:
            raise ValueError("外汇和期货行情服务已关闭")
        ticker = info.metadata["provider_symbol"]
        key = (ticker, interval, start, end)
        cached = self.cache.get(key)
        if cached and cached[0] > time.monotonic():
            self.cache.move_to_end(key)
            return cached[1]
        task = self.requests.get(key)
        if task is None:
            if len(self.requests) >= 32:
                raise MarketDataError("外汇和期货行情正在刷新，请稍后重试")

            async def read():
                async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                    async with self.slots:
                        result = await run_external_io(lambda: self.client.chart(ticker, interval, start, end))
                        validate_quote_identity(info, result.get("meta", {}))
                        return result

            task = asyncio.create_task(read())
            self.requests[key] = task

            def finished(done):
                if self.requests.get(key) is done:
                    self.requests.pop(key, None)
                if not done.cancelled() and done.exception() is None:
                    self.cache[key] = (time.monotonic() + 30, done.result())
                    while (
                        len(self.cache) > 32
                        or sum(len(value[1].get("timestamp") or []) for value in self.cache.values()) > 32000
                    ):
                        self.cache.popitem(last=False)

            task.add_done_callback(finished)
        self.waiters[task] = self.waiters.get(task, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self.waiters[task] - 1
            if remaining:
                self.waiters[task] = remaining
            else:
                self.waiters.pop(task, None)
                if not task.done():
                    task.cancel()
                    if self.requests.get(key) is task:
                        self.requests.pop(key, None)

    async def _save(self, info, timeframe, bars):
        confirmed = [[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume] for bar in bars if bar.closed]
        if confirmed and self.store is not None:
            await run_database(
                lambda: self.store.save(
                    info.id, timeframe, confirmed, close_times={bar.time: bar.closeTime for bar in bars if bar.closed}
                )
            )

    async def bars(self, info, timeframe, limit, start, end):
        now = int(time.time() * 1000)
        end = min(end if end is not None else now, now)
        asof = now - int(info.metadata["data_delay_ms"])
        base = source_period(info, timeframe)
        retention = now - info.metadata["intraday_retention_days"][timeframe] * DAY
        size = timeframe_to_milliseconds(timeframe)
        max_days = 7 if base == "1m" else 59 if base.endswith("m") else 365
        span = min(max_days * DAY, max(7 * DAY, limit * size * 4 + 7 * DAY))
        lower = start if start is not None else end - span
        upper = min(end, lower + span) if start is not None else end
        stored = []
        if self.store is not None:
            stored = await run_database(
                lambda: (
                    self.store.get_before(info.id, timeframe, end + 1, limit)
                    if start is None
                    else self.store.get_range(info.id, timeframe, lower, upper)
                )
            )
        bars = await run_external_io(lambda: _session_bars(info, timeframe, stored or [], asof))
        cached_start = min((bar.time for bar in bars), default=None)
        source = "cache"
        fetch_start = max(lower, retention, upper - max_days * DAY)
        if upper > fetch_start:
            opening = await run_external_io(lambda: interval_window(info, timeframe, fetch_start)["time"])
            fetch_start = max(opening, retention, upper - max_days * DAY)
        if upper > fetch_start:
            payload = await self._read(info, "60m" if base == "1h" else base, int(fetch_start), upper // 30000 * 30000)
            native = await run_external_io(lambda: parse_source(payload, info, base, asof))
            await self._save(info, base, native)
            if base != timeframe:

                def aggregate():
                    result = SourceAggregator(timeframe)
                    for bar in native:
                        result.add(bar)
                    return result.result(asof, session_market=True, strict=False)

                fetched = await run_external_io(aggregate)
                await self._save(info, timeframe, fetched)
            else:
                fetched = native
            bars = list({bar.time: bar for bar in [*bars, *fetched]}.values())
            source = "yahoo-finance:raw"
        selected = sorted(
            (bar for bar in bars if bar.time <= end and (start is None or bar.time >= start)), key=lambda bar: bar.time
        )
        selected = selected[:limit] if start is not None else selected[-limit:]
        metadata = {
            **info.metadata,
            "upstream_history_start": retention,
            "history_start": min(retention, cached_start) if cached_start is not None else retention,
        }
        if cached_start is not None:
            metadata["cached_history_start"] = cached_start
        return ChartBars(
            symbol=info.model_copy(update={"metadata": metadata}),
            timeframe=timeframe,
            bars=selected,
            source=source,
            observed_at=now,
        )

    async def quote(self, info):
        payload = await self._read(info, "1d")
        meta = payload["meta"]
        stamp = meta.get("regularMarketTime")
        price = meta.get("regularMarketPrice")
        if (
            not isinstance(stamp, (int, float))
            or not math.isfinite(stamp)
            or not isinstance(price, (int, float))
            or not math.isfinite(price)
            or info.market == "fx"
            and price <= 0
        ):
            raise MarketDataError("外汇或期货来源没有有效的报价时间和价格")
        local = utc_datetime(int(stamp * 1000)).astimezone(ZoneInfo(info.timezone)).date()
        if info.market == "commodity":
            windows = chart_session_windows(info, int(stamp * 1000), int(stamp * 1000))
            current = next((right for left, right in windows if left <= stamp * 1000 <= right), None)
            if current is not None:
                local = utc_datetime(current).astimezone(ZoneInfo(info.timezone)).date()
        closes = payload.get("indicators", {}).get("quote", [{}])[0].get("close", [])
        prior = [
            close
            for at, close in zip(payload.get("timestamp") or [], closes)
            if isinstance(at, (int, float))
            and utc_datetime(int(at * 1000))
            .astimezone(ZoneInfo("Europe/London" if info.market == "fx" else "America/New_York"))
            .date()
            < local
            and isinstance(close, (int, float))
            and math.isfinite(close)
        ]
        previous = prior[-1] if prior else None
        return ChartQuote(
            id=info.id,
            price=price,
            change=price - previous if previous is not None else None,
            change_pct=(price / previous - 1) * 100 if previous else None,
            updated_at=int(stamp * 1000),
            basis="交易日 · Yahoo Finance 延迟参考行情",
        )

    async def close(self):
        self.closed = True
        tasks = list(self.requests.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.cache.clear()
        await run_external_io(self.client.close)
