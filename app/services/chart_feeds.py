"""Chart data source adapters."""

from __future__ import annotations
from app.infra.market_data.chart import ChartMarketClient
from app.services.chart_index_market import ChartIndexMarket
from app.services.chart_gold_reference import ChartGoldReference
from app.services.chart_equity_market import ChartEquityMarket
from app.services.chart_cross_asset_market import ChartCrossAssetMarket


class ChartFeeds:
    """Venue-specific adapters shared by discovery, history and quotes."""

    def __init__(self, binance, index, kline_store, daily_history, onchain):
        self.binance = binance
        self.index = index
        self.daily_history = daily_history
        self.onchain = onchain
        self.indices = ChartIndexMarket(index, kline_store)
        self.equities = ChartEquityMarket()
        self.cross_assets = ChartCrossAssetMarket(kline_store)
        self.gold_reference = ChartGoldReference(getattr(binance, "usdm", None))
        self.kline_store = kline_store
        self.http = ChartMarketClient()
