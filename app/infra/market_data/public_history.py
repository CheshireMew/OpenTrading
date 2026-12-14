"""Read bounded pages of public spot and USD-M history. All intervals are [start, end)."""
from __future__ import annotations

import csv
from datetime import datetime, timezone
import gzip
import io
import math
import time

import httpx

from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.executor import check_external_cancellation
from app.infra.market_data.exchange import MarketDataError, okx_interval
from config import settings

SPOT = ("binance", "okx", "kucoin", "gate", "binance_us", "poloniex")
PERP = "binanceusdm"
INTERVALS = {
    "1m": ("MINUTE_1", "1min"), "5m": ("MINUTE_5", "5min"), "15m": ("MINUTE_15", "15min"),
    "1h": ("HOUR_1", "1hour"), "4h": ("HOUR_4", "4hour"), "1d": ("DAY_1", "1day"),
}
PAGE_SIZE = {"okx": 100, "poloniex": 500, "gate": 999}
MINUTE = 60_000
DAY = 1440 * MINUTE


def candle(timestamp, o, h, low, c, volume):
    values = [float(x) for x in (o, h, low, c, volume)]
    o, h, low, c, volume = values
    if not (all(map(math.isfinite, values)) and 0 < low <= min(o, c) <= max(o, c) <= h and volume >= 0):
        raise MarketDataError("公开行情价格或成交量无效")
    return [int(timestamp), *values]


def select_rows(rows, start, end, step):
    found = {}
    for row in rows:
        t = row[0]
        if not start <= t < end:
            continue
        if t % step or (t in found and found[t] != row):
            raise MarketDataError(f"时间戳未对齐或同一时刻数据冲突: {t}")
        found[t] = row
    return [found[t] for t in sorted(found)]


def _request(source, pair, tf, a, b):
    ticker = pair.replace("/", "")
    limit = PAGE_SIZE.get(source, 1000)
    if source == "poloniex":
        return ("https://api.poloniex.com/markets/" + pair.replace("/", "_") + "/candles",
                dict(interval=INTERVALS[tf][0], startTime=a, endTime=b-1, limit=limit))
    if source == "kucoin":
        return ("https://api.kucoin.com/api/v1/market/candles",
                dict(symbol=pair.replace("/", "-"), type=INTERVALS[tf][1], startAt=a//1000, endAt=(b-1)//1000))
    if source == "okx":
        return ("https://www.okx.com/api/v5/market/history-candles",
                dict(instId=pair.replace("/", "-"), bar=okx_interval(tf), after=b, before=a-1, limit=limit))
    if source == "gate":
        return ("https://api.gateio.ws/api/v4/spot/candlesticks",
                {"currency_pair": pair.replace("/", "_"), "interval": tf, "from": a//1000, "to": (b-1)//1000})
    endpoint = {
        "binance": "https://data-api.binance.vision/api/v3/klines",
        "binance_us": "https://api.binance.us/api/v3/klines",
        PERP: settings.BINANCE_FUTURES_USDM_BASE_URL.rstrip("/") + "/fapi/v1/klines",
    }[source]
    return endpoint, dict(symbol=ticker, interval=tf, startTime=a, endTime=b-1, limit=limit)


def _decode(source, payload, tf, step):
    if source in {"okx", "kucoin"}:
        if not isinstance(payload, dict) or payload.get("code") != ("0" if source == "okx" else "200000"):
            raise MarketDataError(f"{source} 返回错误状态")
        payload = payload.get("data")
    if not isinstance(payload, list):
        raise MarketDataError(f"{source} 行情格式错误")
    for r in payload:
        if not isinstance(r, list):
            raise MarketDataError(f"{source} 行情记录格式错误")
        if source == "poloniex":
            if r[11] != INTERVALS[tf][0] or int(r[13]) != int(r[12]) + step - 1:
                raise MarketDataError("Poloniex 周期或结束时间不匹配")
            yield candle(r[12], r[2], r[1], r[0], r[3], r[5])
        elif source == "kucoin":
            yield candle(int(r[0])*1000, r[1], r[3], r[4], r[2], r[5])
        elif source == "gate":
            if str(r[7]).lower() not in {"true", "false"}:
                raise MarketDataError("Gate K 线确认状态无效")
            if str(r[7]).lower() == "true":
                yield candle(int(r[0])*1000, r[5], r[3], r[4], r[2], r[6])
        elif source == "okx":
            if str(r[8]) not in {"0", "1"}:
                raise MarketDataError("OKX K 线确认状态无效")
            if str(r[8]) == "1":
                yield candle(*r[:6])
        else:
            # Some confirmed Binance candles end partway into a trading halt.
            if not int(r[0]) <= int(r[6]) < int(r[0])+step:
                raise MarketDataError("币安 K 线结束时间不匹配")
            yield candle(*r[:6])


class PublicHistory:
    def __init__(self, *, transport=None):
        self.client = httpx.Client(transport=transport, timeout=httpx.Timeout(45, connect=8),
                                   follow_redirects=True, headers={"User-Agent": "OpenTrading historical research"})
        self._next = {}
        self._gate = None
        self.histdata_archive = None
        self._limited = set()

    def close(self):
        self.client.close()

    def request(self, source, url, params=None, *, data=None, headers=None):
        if source in self._limited:
            raise MarketDataError(f"{source} 已限流，本次同步停止访问此来源")
        for attempt in range(3):
            check_external_cancellation()
            delay = self._next.get(source, 0) - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            self._next[source] = time.monotonic() + 0.15
            try:
                response = self.client.request("GET" if data is None else "POST", url, params=params,
                                               data=data, headers=headers)
                response.raise_for_status()
                return response
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 429:
                    self._limited.add(source)
                if exc.response.status_code < 500 or attempt == 2:
                    raise
            except httpx.TransportError:
                if attempt == 2:
                    raise
            time.sleep(1 + attempt)

    def _gate_month(self, pair, tf, ts):
        month = datetime.fromtimestamp(ts/1000, timezone.utc).strftime("%Y%m")
        url = f"https://download.gatedata.org/spot/candlesticks_{tf}/{month}/{pair.replace('/', '_')}-{month}.csv.gz"
        if self._gate is None or self._gate[0] != url:
            response = self.request("gate", url)
            with gzip.open(io.BytesIO(response.content), "rt", encoding="ascii") as stream:
                # Gate downloads use base volume in column 2, unlike the REST API.
                rows = [candle(int(t)*1000, o, h, low, c, v) for t, v, c, h, low, o in csv.reader(stream)]
            self._gate = (url, {r[0]: r for r in select_rows(rows, 0, 2**63, timeframe_to_milliseconds(tf))})
        return self._gate[1]

    def crypto(self, source, pair, tf, start, end):
        step = timeframe_to_milliseconds(tf)
        if tf not in INTERVALS or source not in (*SPOT, PERP):
            raise ValueError("不支持的历史来源或周期")
        end = min(end, int(time.time()*1000)//step*step)
        rows = []
        if source == "gate" and start < int(time.time()*1000)-9999*step:
            # The REST API has a short lookback. Read older months once per instrument.
            until = min(end, (int(time.time()*1000)//step-9997)*step)
            for ts in range(start, until, step):
                row = self._gate_month(pair, tf, ts).get(ts)
                if row:
                    rows.append(row)
            start = until
        size = PAGE_SIZE.get(source, 1000)*step
        for a in range(start, end, size):
            b = min(end, a+size)
            url, params = _request(source, pair, tf, a, b)
            response = self.request(source, url, params)
            try:
                page = select_rows(_decode(source, response.json(), tf, step), a, b, step)
            except (TypeError, IndexError, ValueError, OverflowError) as exc:
                raise MarketDataError(f"{source} 行情解析失败") from exc
            rows.extend(page)
        return rows
