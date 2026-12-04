"""Native Yahoo index chart transport with a small shared connection pool."""

from datetime import datetime, timezone
import json
import math
import threading
import time
from urllib.parse import quote
from zoneinfo import ZoneInfo
from bisect import bisect_right

import httpx

from app.domain.market.chart_intervals import interval_bounds
from app.infra.market_calendar import index_session_windows
from app.domain.market.index_catalog import INDEX_CATALOG
from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.index_source_catalog import get_index_source_binding
from app.domain.market.index_history_policy import live_index_rows, live_start_ms, utc_datetime
from config import settings
from app.infra.executor import check_external_cancellation


class IndexChartClient:
    def __init__(self, transport=None):
        self._lock = threading.Lock()
        self._client = None
        self._transport = transport

    def history(self, symbol: str, interval: str, start: int, end: int) -> list[list[float]]:
        start = max(start, live_start_ms(symbol))
        if end < start:
            return []
        ticker = get_index_source_binding(symbol).yfinance_symbol
        if not ticker:
            raise MarketDataError(f"{symbol} 尚未配置指数数据源")
        request_interval = "15m" if interval == "30m" else interval
        with self._lock:
            if self._client is None:
                self._client = httpx.Client(
                    timeout=settings.INDEX_HISTORY_REQUEST_TIMEOUT,
                    limits=httpx.Limits(max_connections=3, max_keepalive_connections=2),
                    headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
                    transport=self._transport,
                )
            client = self._client
        error = None
        deadline = time.monotonic() + 2 * settings.INDEX_HISTORY_REQUEST_TIMEOUT
        for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
            check_external_cancellation()
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise MarketDataError(f"{ticker} 指数数据源查询超时")
                with client.stream(
                    "GET",
                    f"https://{host}/v8/finance/chart/{quote(ticker, safe='')}",
                    timeout=min(settings.INDEX_HISTORY_REQUEST_TIMEOUT, remaining),
                    params={
                        "interval": request_interval,
                        "period1": start // 1000,
                        "period2": end // 1000 + 1,
                        "includePrePost": "true",
                    },
                ) as response:
                    response.raise_for_status()
                    body = bytearray()
                    for chunk in response.iter_bytes():
                        check_external_cancellation()
                        if time.monotonic() >= deadline:
                            raise MarketDataError(f"{ticker} 指数数据源查询超时")
                        body.extend(chunk)
                        if len(body) > 4 * 1024 * 1024:
                            raise MarketDataError(f"{ticker} 数据响应超出大小限制")
                    payload = json.loads(body)
                return self._rows(payload, symbol, ticker, interval, request_interval, end)
            except (httpx.HTTPError, ValueError, KeyError, TypeError, MarketDataError) as exc:
                error = exc
        raise MarketDataError(f"{ticker} 指数数据源暂不可用，请稍后重试：{error}") from error

    @staticmethod
    def _rows(payload, symbol, ticker, interval, request_interval, end):
        chart = payload.get("chart", {}) if isinstance(payload, dict) else {}
        results = chart.get("result")
        if chart.get("error") or not isinstance(results, list) or len(results) != 1:
            raise MarketDataError(f"{ticker} 指数数据源暂不可用")
        result = results[0]
        metadata = result.get("meta", {})
        if metadata.get("symbol") != ticker or metadata.get("instrumentType") != "INDEX":
            raise MarketDataError(f"数据源返回的品种不是 {ticker.lstrip('^')} 指数")
        granularity = metadata.get("dataGranularity")
        if granularity and granularity not in {
            request_interval,
            "1h" if request_interval == "60m" else request_interval,
        }:
            raise MarketDataError(f"{ticker} 数据源返回的 K 线周期不匹配")
        default_zone = {"CN": "Asia/Shanghai", "HK": "Asia/Hong_Kong"}.get(
            INDEX_CATALOG[symbol].market, "America/Chicago" if symbol == "US_VIX" else "America/New_York"
        )
        zone = ZoneInfo(metadata.get("exchangeTimezoneName") or default_zone)
        stamps = result.get("timestamp") or []
        series = result.get("indicators", {}).get("quote") or [{}]
        prices = series[0]
        if not isinstance(stamps, list) or any(
            len(prices.get(key, [])) != len(stamps) for key in ("open", "high", "low", "close")
        ):
            raise MarketDataError(f"{ticker} K 线数据格式无效")
        # Keep the actual session anchor, including the afternoon reopening.
        windows = (
            index_session_windows(symbol, str(zone), int(min(stamps) * 1000), int(max(stamps) * 1000))
            if stamps and interval != "1d"
            else ()
        )
        openings = [left for left, _ in windows]
        rows = {}
        for index, timestamp in enumerate(stamps):
            if timestamp * 1000 > end:
                continue
            raw = [prices[key][index] for key in ("open", "high", "low", "close")]
            if any(value is None for value in raw):
                continue
            session = utc_datetime(int(timestamp * 1000)).astimezone(zone)
            if interval == "1d":
                stamp = int(datetime(session.year, session.month, session.day, tzinfo=timezone.utc).timestamp() * 1000)
            else:
                time = int(timestamp * 1000)
                window = bisect_right(openings, time) - 1
                if window < 0 or time > windows[window][1]:
                    continue
                left, right = windows[window]
                stamp = interval_bounds(min(time, right - 1), "1h" if interval == "60m" else interval, left, right)[0]
            values = [round(float(value), 2) for value in raw]
            if not all(math.isfinite(value) and value > 0 for value in values) or not (
                values[2] <= min(values[0], values[3]) <= max(values[0], values[3]) <= values[1]
            ):
                raise MarketDataError(f"{ticker} K 线数值无效")
            # The last live observation may fall inside the preceding bar.
            if stamp in rows:
                bar = rows[stamp]
                bar[2], bar[3], bar[4] = max(bar[2], values[1]), min(bar[3], values[2]), values[3]
            else:
                rows[stamp] = [stamp, *values, 0.0]
        return live_index_rows(symbol, [rows[stamp] for stamp in sorted(rows)])

    def close(self):
        with self._lock:
            if self._client is not None:
                self._client.close()
                self._client = None
