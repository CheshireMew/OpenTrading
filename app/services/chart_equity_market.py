"""Stocks/ETFs with real OHLCV, session boundaries and bounded public reads."""

import asyncio
from app.services.shared_requests import SharedRequests
import math
import re
import time
from bisect import bisect_right
from collections import OrderedDict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from app.contracts.chart_workspace import ChartBar, ChartBars, ChartQuote
from app.domain.market.candles import utc_datetime, current_candle_open_ms
from app.domain.market.chart_intervals import interval_bounds
from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.executor import run_database, run_external_io
from app.infra.market_calendar import chart_session_windows, equity_periods
from app.infra.market_data.equity_chart import EquityChartClient
from app.infra.market_data.exchange import MarketDataError
from app.services.chart_equity_catalog import equity_symbol, equity_defaults, RETENTION, PERIODS
from config import settings

DAY = 86400000
ALIASES = {
    "NASDAQ": ("", "NASDAQ"),
    "NYSE": ("", "NYSE"),
    "AMEX": ("", "AMEX"),
    "NYSEARCA": ("", "NYSEARCA"),
    "BATS": ("", "BATS"),
    "SSE": (".SS", "SSE"),
    "SZSE": (".SZ", "SZSE"),
    "HKEX": (".HK", "HKEX"),
    "XETRA": (".DE", "XETRA"),
}


def equity_key(key):
    match = re.fullmatch(r"yahoo:(stock|etf):([A-Za-z0-9.^-]{1,30})", key)
    if match:
        return match[2].upper(), match[1], None
    match = re.fullmatch(r"([A-Za-z]+):([A-Za-z0-9.^-]{1,30})", key)
    if match and match[1].upper() in ALIASES:
        suffix, exchange = ALIASES[match[1].upper()]
        ticker = match[2].upper()
        if suffix and not ticker.endswith(suffix):
            ticker = (ticker.zfill(4) if suffix == ".HK" else ticker) + suffix
        if not suffix:
            ticker = ticker.replace(".", "-")
        return ticker, None, exchange
    if re.fullmatch(r"[A-Za-z][A-Za-z0-9.-]{0,28}\.US", key, re.IGNORECASE):
        return key[:-3].upper().replace(".", "-"), None, "US"
    return None


def _day_label(stamp, zone):
    day = utc_datetime(stamp).astimezone(zone).date()
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp() * 1000)


def equity_bars(payload, info, timeframe, start, end, now):
    """Parse native source bars before grouping them; volume is never inferred."""
    raw_tf = (
        "1d"
        if timeframe.endswith(("d", "w", "M"))
        else "1h"
        if timeframe in {"1h", "4h"}
        else "15m"
        if timeframe == "30m"
        else timeframe
    )
    granularity = payload.get("meta", {}).get("dataGranularity")
    if granularity not in {raw_tf, "60m" if raw_tf == "1h" else raw_tf}:
        raise MarketDataError("股票来源返回的 K 线周期不匹配")
    stamps = payload.get("timestamp") or []
    quotes = payload.get("indicators", {}).get("quote")
    if not isinstance(stamps, list) or not isinstance(quotes, list) or len(quotes) != 1:
        raise MarketDataError("股票来源的 K 线格式无效")
    prices = quotes[0]
    if any(
        not isinstance(prices.get(key), list) or len(prices[key]) != len(stamps)
        for key in ("open", "high", "low", "close", "volume")
    ):
        raise MarketDataError("股票来源的 OHLCV 列不完整")
    if not stamps:
        return []
    zone = ZoneInfo(info.timezone)
    asof = min(end, now - int(info.metadata.get("data_delay_ms", 900000)))
    historical = end < now - int(info.metadata.get("data_delay_ms", 900000))
    source = {}
    intraday = not timeframe.endswith(("d", "w", "M"))
    times = [int(value * 1000) for value in stamps if isinstance(value, (int, float)) and math.isfinite(value)]
    if len(times) != len(stamps):
        raise MarketDataError("股票 K 线时间无效")
    windows = chart_session_windows(info, min(times), max(times)) if intraday else ()
    openings = [left for left, _ in windows]
    day_periods = (
        equity_periods(info, "1d", _day_label(min(times), zone), _day_label(max(times), zone)) if not intraday else {}
    )
    for index, stamp in enumerate(times):
        if stamp > end:
            continue
        values = [prices[key][index] for key in ("open", "high", "low", "close")]
        if any(value is None for value in values):
            continue
        volume = prices["volume"][index]
        if volume is None:
            volume = 0
        if (
            not all(isinstance(value, (int, float)) and math.isfinite(value) for value in [*values, volume])
            or min(values) <= 0
            or volume < 0
            or values[2] > min(values[0], values[3])
            or values[1] < max(values[0], values[3])
        ):
            raise MarketDataError("股票 OHLCV 数值无效")
        if intraday:
            window = bisect_right(openings, stamp) - 1
            if window < 0:
                continue
            left, right = windows[window]
            if stamp > right:
                continue
            bounds = interval_bounds(min(stamp, right - 1), raw_tf, left, right)
            if bounds is None:
                continue
            label, closing = bounds
        else:
            label = _day_label(stamp, zone)
            period = day_periods.get(label)
            if period is None:
                continue
            left, right = period["start"], period["end"]
            closing = right
        if historical and closing > end:
            continue
        if intraday and label >= asof:
            continue
        bar = ChartBar(
            time=label,
            closeTime=closing,
            open=values[0],
            high=values[1],
            low=values[2],
            close=values[3],
            volume=volume,
            closed=closing <= asof,
            sessionStart=left,
            sessionEnd=right,
        )
        previous = source.get(label)
        if previous:
            # A source may append its latest tick to an already reported candle.
            # It replaces that candle's cumulative volume rather than adding it.
            bar = bar.model_copy(
                update={
                    "open": previous.open,
                    "high": max(previous.high, bar.high),
                    "low": min(previous.low, bar.low),
                    "volume": max(previous.volume, bar.volume),
                }
            )
        source[label] = bar
    source_bars = sorted(source.values(), key=lambda bar: bar.time)
    if not source_bars:
        return []
    groups = {}
    periods = equity_periods(info, timeframe, source_bars[0].time, source_bars[-1].time) if not intraday else {}
    for bar in source_bars:
        if intraday:
            key, closing = interval_bounds(bar.time, timeframe, bar.sessionStart, bar.sessionEnd)
        else:
            key = current_candle_open_ms(bar.time, timeframe)
            if key not in periods:
                continue
            closing = periods[key]["end"]
        group = groups.get(key)
        if group is None:
            group = {
                "time": key,
                "closeTime": closing,
                "open": bar.open,
                "high": bar.high,
                "low": bar.low,
                "close": bar.close,
                "volume": 0,
                "closed": True,
                "sessionStart": bar.sessionStart,
                "sessionEnd": periods[key]["end"] if not intraday else bar.sessionEnd,
                "first": bar.time,
                "last": bar.closeTime,
                "duration": 0,
                "days": set(),
            }
            groups[key] = group
        group["high"] = max(group["high"], bar.high)
        group["low"] = min(group["low"], bar.low)
        group["close"] = bar.close
        group["volume"] += bar.volume
        group["closed"] &= bar.closed
        group["duration"] += bar.closeTime - bar.time
        group["last"] = bar.closeTime
        group["days"].add(bar.time)
    result = []
    listed = info.metadata.get("history_start", -2208988800000)
    for key, group in sorted(groups.items()):
        if key < start or key > end or historical and group["closeTime"] > end:
            continue
        if (
            intraday
            and raw_tf != timeframe
            and (
                group["first"] != key
                or group["duration"] != group["last"] - group["first"]
                or group["last"] < min(group["closeTime"], asof)
            )
        ):
            if key < start:
                continue
            raise MarketDataError("股票聚合周期缺少完整源 K 线")
        if not intraday and group["closeTime"] <= asof:
            expected = {day for day in periods[key]["days"] if day >= listed}
            if not expected <= group["days"]:
                raise MarketDataError("股票日、周或月行情缺少实际交易日，不能以较短区间代替")
        group["closed"] &= group["closeTime"] <= asof
        result.append(
            ChartBar(**{key: value for key, value in group.items() if key not in {"first", "last", "duration", "days"}})
        )
    return result


class ChartEquityMarket:
    def __init__(self, client=None, *, kline_store=None):
        self.client = client or EquityChartClient()
        self.kline_store = kline_store
        self.symbols = OrderedDict((info.id, (0, info)) for info in equity_defaults())
        self._reads = SharedRequests()
        self.requests, self.waiters = self._reads.tasks, self._reads.waiters
        self.search_cache = OrderedDict()
        self.slots = asyncio.Semaphore(4)
        self.closed = False

    def defaults(self):
        return [row[1] for row in self.symbols.values()]

    async def _read(self, key, operation):
        if self.closed:
            raise ValueError("股票行情服务已关闭")

        async def read():
            async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                async with self.slots:
                    return await run_external_io(operation)

        return await self._reads.run(key, read, limit=32, busy=lambda: MarketDataError("股票行情正在刷新，请稍后重试"))

    def remember(self, info):
        previous = self.symbols.get(info.id)
        if previous:
            sessions = {
                **previous[1].metadata.get("provider_sessions", {}),
                **info.metadata.get("provider_sessions", {}),
            }
            metadata = {**info.metadata}
            if sessions:
                metadata["provider_sessions"] = dict(sorted(sessions.items())[-2048:])
            info = info.model_copy(
                update={"aliases": sorted(set(info.aliases) | set(previous[1].aliases)), "metadata": metadata}
            )
        self.symbols[info.id] = (time.monotonic(), info)
        self.symbols.move_to_end(info.id)
        while len(self.symbols) > 512:
            self.symbols.popitem(last=False)
        return info

    async def resolve(self, key):
        parsed = equity_key(key)
        if parsed is None:
            raise ValueError("股票代码无效")
        ticker, kind, exchange = parsed
        cached = next(
            (
                value
                for value in self.symbols.values()
                if value[1].symbol == ticker and (kind is None or value[1].market == kind)
            ),
            None,
        )
        if cached and cached[1].metadata.get("symbol_verified") and time.monotonic() - cached[0] < 1800:
            info = cached[1]
        else:
            payload = await self._read(("resolve", ticker), lambda: self.client.chart(ticker))
            info = self.remember(equity_symbol(payload["meta"], expected_kind=kind))
        if exchange and (
            exchange == "US"
            and info.metadata["calendar_market"] != "US"
            or exchange != "US"
            and info.exchange != exchange
        ):
            raise ValueError("股票来源的交易所与请求代码不一致")
        return info

    async def search(self, query):
        query = query.strip()
        if not query or len(query) > 80:
            return []
        parsed = equity_key(query)
        lookup = parsed[0] if parsed else query
        cached = self.search_cache.get(query.casefold())
        if cached and time.monotonic() - cached[0] < 600:
            return cached[1]
        rows = await self._read(("search", lookup.casefold()), lambda: self.client.search(lookup))
        found = []
        for row in rows:
            try:
                info = equity_symbol(row, verified=False)
            except ValueError:
                continue
            if parsed and (
                info.symbol != parsed[0]
                or parsed[1]
                and info.market != parsed[1]
                or parsed[2]
                and parsed[2] not in {info.exchange, info.metadata["calendar_market"]}
            ):
                continue
            old = self.symbols.get(info.id)
            if old and old[1].metadata.get("symbol_verified"):
                info = old[1]
            else:
                self.remember(info)
            found.append(info)
        self.search_cache[query.casefold()] = (time.monotonic(), found)
        while len(self.search_cache) > 64:
            self.search_cache.popitem(last=False)
        return found

    async def _snapshot(self, info, timeframe, limit, lower, upper, start, now):
        reader = getattr(self.kline_store, "equity_snapshot", None)
        if not reader or timeframe not in {"1d", "1w", "1M"} or upper >= now - 900000:
            return None
        days = await run_external_io(lambda: equity_periods(info, "1d", lower, upper))
        expected = {t: period for t, period in days.items() if period["end"] <= upper and t >= lower}
        if not expected:
            return None
        dates = {utc_datetime(t).date().isoformat(): day for t, day in sorted(expected.items())}
        closed = utc_datetime(max(day["end"] for day in dates.values())).isoformat()
        stored = await run_database(lambda: reader(info.symbol, min(dates), max(dates), closed))
        if not stored:
            return None
        snapshot, rows = stored
        if not dates.keys() <= rows.keys() or any(None in rows[d] for d in dates):
            return None
        # Project raw Yahoo OHLCV onto the same exchange calendar as live reads.
        # Adjusted Close includes dividends and cannot replace any OHLC field.
        prices = {name: [rows[d][i] for d in dates] for i, name in enumerate(("open","high","low","close","volume"))}
        payload = {"meta": {"dataGranularity": "1d"}, "indicators": {"quote": [prices]},
                   "timestamp": [day["start"] // 1000 for day in dates.values()]}
        selected = await run_external_io(lambda: equity_bars(payload, info, timeframe,
                                         start if start is not None else lower, upper, now))
        selected = selected[:limit] if start is not None else selected[-limit:]
        symbol = info.model_copy(update={"metadata": {**info.metadata, "snapshot_hash": snapshot}})
        return ChartBars(symbol=symbol, timeframe=timeframe, bars=selected,
                         source="yfinance:local-snapshot", observed_at=now)

    async def bars(self, key, timeframe, limit, start, end):
        info = await self.resolve(key)
        if timeframe not in PERIODS:
            raise ValueError("股票源周期不可用")
        now = int(time.time() * 1000)
        end = min(now, end if end is not None else now)
        size = timeframe_to_milliseconds(timeframe)
        span = (
            (limit * {"1d": 3, "1w": 12, "1M": 45}.get(timeframe, 0) + 14) * DAY
            if timeframe.endswith(("d", "w", "M"))
            else max(7 * DAY, min(730 * DAY, limit * size * 4 + 7 * DAY))
        )
        lower = start if start is not None else end - span
        if timeframe.endswith(("d", "w", "M")):
            lower = current_candle_open_ms(lower, timeframe)
        else:
            lower -= size
        lower = max(lower, int(info.metadata.get("history_start", -2208988800000)))
        upper = min(end, lower + span) if start is not None else end
        if timeframe in RETENTION:
            lower = max(lower, now - RETENTION[timeframe] * DAY)
        if lower >= upper:
            return ChartBars(
                symbol=info, timeframe=timeframe, bars=[], source="outside-source-history", observed_at=now
            )
        cached = await self._snapshot(info, timeframe, limit, lower, upper, start, now)
        if cached is not None:
            return cached
        interval = (
            "1d"
            if timeframe.endswith(("d", "w", "M"))
            else "60m"
            if timeframe in {"1h", "4h"}
            else "15m"
            if timeframe == "30m"
            else timeframe
        )
        payload = await self._read(
            ("bars", info.symbol, interval, lower, upper),
            lambda: self.client.chart(info.symbol, interval, lower, upper),
        )
        current = equity_symbol(payload["meta"], expected_kind=info.market)
        if current.id != info.id or current.currency != info.currency or current.timezone != info.timezone:
            raise MarketDataError("股票行情品种元数据发生冲突")
        info = self.remember(current)
        metadata = {**info.metadata}
        if timeframe in RETENTION:
            metadata.update(
                upstream_history_start=now - RETENTION[timeframe] * DAY,
                history_start=max(int(info.metadata.get("history_start", 0)), now - RETENTION[timeframe] * DAY),
            )
        selection_start = (
            start
            if start is not None
            else current_candle_open_ms(lower, timeframe)
            if timeframe.endswith(("d", "w", "M"))
            else lower
        )
        selected = await run_external_io(lambda: equity_bars(payload, info, timeframe, selection_start, upper, now))
        selected = selected[:limit] if start is not None else selected[-limit:]
        return ChartBars(
            symbol=info.model_copy(update={"metadata": metadata}),
            timeframe=timeframe,
            bars=selected,
            source="yahoo-finance:split-adjusted",
            observed_at=now,
        )

    async def quote(self, key):
        info = await self.resolve(key)
        payload = await self._read(("quote", info.symbol), lambda: self.client.chart(info.symbol))
        meta = payload["meta"]
        current = equity_symbol(meta, expected_kind=info.market)
        if current.id != info.id:
            raise MarketDataError("股票报价品种不符")
        stamp = meta.get("regularMarketTime")
        price = meta.get("regularMarketPrice")
        if (
            not isinstance(stamp, (int, float))
            or not isinstance(price, (int, float))
            or not math.isfinite(price)
            or price <= 0
        ):
            raise MarketDataError("股票来源没有有效的报价时间和价格")
        session = _day_label(int(stamp * 1000), ZoneInfo(info.timezone))
        prices = payload.get("indicators", {}).get("quote", [{}])[0].get("close", [])
        prior = [
            price
            for time, price in zip(payload.get("timestamp", []), prices)
            if _day_label(int(time * 1000), ZoneInfo(info.timezone)) < session
            and isinstance(price, (int, float))
            and math.isfinite(price)
            and price > 0
        ]
        previous = prior[-1] if prior else None
        return ChartQuote(
            id=info.id,
            price=price,
            change=price - previous if previous else None,
            change_pct=(price / previous - 1) * 100 if previous else None,
            updated_at=int(stamp * 1000),
            basis="交易日 · Yahoo Finance 延迟行情",
        )

    async def close(self):
        self.closed = True
        await self._reads.close()
        await run_external_io(self.client.close)
