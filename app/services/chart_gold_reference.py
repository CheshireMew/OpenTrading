"""Public gold reference-index candles, kept separate from traded perpetuals."""
import time
import math

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartQuote, ChartSymbol
from app.domain.market.candles import candle_end_ms, current_candle_open_ms
from app.infra.market_data.exchange import normalize_ohlcv

GOLD_REFERENCE_ID = "binance:reference:XAUUSDT"


def gold_reference_symbol():
    return ChartSymbol(id=GOLD_REFERENCE_ID, symbol="XAUUSDT", name="Gold Reference Index",
        exchange="binance", market="commodity", currency="USDT",
        timeframes=["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"],
        aliases=["XAU", "黄金", "黄金参考指数", "黄金现货参考", "gold", "XAUUSD", "gold reference"],
        metadata={"display_symbol": "XAU", "name_zh": "黄金参考指数", "name_en": "Gold Reference Index",
            "mintick": 0.01, "minmove": 1, "pricescale": 100, "pointvalue": 1,
            "basecurrency": "XAU", "has_volume": False, "price_basis": "reference_index",
            "source": "Binance · XAUUSDT index price", "quote_unit": "USDT/oz",
            "description_zh": "黄金价格综合参考指数，按 USDT/金衡盎司报价；与币安永续成交价、OANDA 和 FXCM 报价独立。无交易成交量。",
            "description_en": "Composite gold reference in USDT per troy ounce, distinct from perpetual trades and OANDA/FXCM quotes. No traded volume."})


class ChartGoldReference:
    def __init__(self, usdm):
        self.usdm = usdm

    async def bars(self, timeframe, limit=1000, start=None, end=None):
        now = int(time.time() * 1000)
        end = min(end if end is not None else now, now)
        params = {"pair": "XAUUSDT", "interval": timeframe, "limit": min(limit, 1000), "endTime": end}
        if start is not None:
            params["startTime"] = start
        payload = await self.usdm.client.get_json("/fapi/v1/indexPriceKlines", params=params,
            use_cache=end < current_candle_open_ms(now, timeframe))
        # Index klines carry a quote-update count in the trade-count field; no
        # field in this feed is exchange-traded volume.
        rows = normalize_ohlcv(payload)
        selected = sorted({int(row[0]): row for row in rows if row[0] <= end and (start is None or row[0] >= start)}.items())
        selected = selected[:limit] if start is not None else selected[-limit:]
        bars = [ChartBar(time=stamp, open=row[1], high=row[2], low=row[3], close=row[4], volume=0,
            closeTime=candle_end_ms(stamp, timeframe), closed=candle_end_ms(stamp, timeframe) <= now)
            for stamp, row in selected]
        return ChartBars(symbol=gold_reference_symbol(), timeframe=timeframe, bars=bars,
            source="binance-gold-reference-index", observed_at=now)

    async def quote(self):
        payload = await self.usdm.client.get_json("/fapi/v1/premiumIndex", params={"symbol": "XAUUSDT"}, use_cache=False)
        stamp = int(payload["time"])
        price = float(payload["indexPrice"])
        if not math.isfinite(price) or price <= 0:
            raise ValueError("黄金参考指数报价无效，请稍后重试")
        prior = await self.bars("1d", limit=1, end=current_candle_open_ms(stamp, "1d") - 1)
        close = prior.bars[-1].close if prior.bars else price
        return ChartQuote(id=GOLD_REFERENCE_ID, price=price, change=price - close,
            change_pct=(price / close - 1) * 100, updated_at=stamp, basis="UTC 前日收盘")
