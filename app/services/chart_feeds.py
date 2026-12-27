"""Chart data source adapters."""

from __future__ import annotations
from app.infra.market_data.chart import ChartMarketClient
from app.services.chart_index_market import ChartIndexMarket
from app.services.chart_gold_reference import ChartGoldReference
from app.services.chart_equity_market import ChartEquityMarket
from app.services.chart_cross_asset_market import ChartCrossAssetMarket


class ChartFeeds:
    """Venue-specific adapters shared by discovery, history and quotes."""

    def __init__(self, binance, index, kline_store, daily_history, onchain, hyperliquid=None):
        self.binance = binance
        self.monitor_windows = getattr(binance, "monitor_windows", None)
        self.index = index
        self.daily_history = daily_history
        self.onchain = onchain
        self.hyperliquid = hyperliquid
        self.indices = ChartIndexMarket(index, kline_store)
        self.equities = ChartEquityMarket(kline_store=kline_store)
        self.cross_assets = ChartCrossAssetMarket(kline_store)
        self.gold_reference = ChartGoldReference(getattr(binance, "usdm", None))
        self.kline_store = kline_store
        self.http = ChartMarketClient()

    def binance_client(self, market: str):
        if market == "coinm":
            return self.binance.coinm_client
        if market == "usdm":
            return self.binance.usdm.client
        if market == "spot":
            return self.binance.spot.client
        raise ValueError(f"Unknown Binance market: {market}")
