"""Composition and public market API of the chart workspace."""

from __future__ import annotations
from app.infra.async_cleanup import AsyncCleanup
from app.infra.market_data.symbol_icons import SymbolIconClient
from app.services.chart_currency_rates import ChartCurrencyRates
from app.services.chart_pine_data import ChartPineData
from app.services.market.equity_screener_service import EquityScreenerService
from app.services.chart_pine_seeds import ChartPineSeeds
from app.services.chart_tick_market import ChartTickMarket
from app.services.chart_order_book import ChartOrderBookMarket
from app.services.chart_derivatives_market import ChartDerivativesMarket
from app.services.chart_feeds import ChartFeeds
from app.services.chart_symbol_catalog import SymbolCatalog
from app.services.chart_bar_service import ChartBarService
from app.services.chart_crypto_history import ChartCryptoHistory
from app.services.chart_replay_history import ChartReplayHistory
from app.services.chart_quotes import ChartQuoteService
from app.services.chart_streams import MarketStreamManager
from app.services.chart_bar_service import close_boundary as close_boundary
from app.services.chart_symbol_catalog import TIMEFRAMES as TIMEFRAMES
from config import settings as settings


class ChartWorkspaceMarket:
    """Wire the chart-facing operations; each component owns its mutable state."""

    def __init__(self, binance, index, *, kline_store=None, daily_history=None, onchain=None, hyperliquid=None):
        self.feeds = ChartFeeds(binance, index, kline_store, daily_history, onchain, hyperliquid)
        self.directory = SymbolCatalog(self.feeds)
        self.resolve = self.directory.resolve
        self.symbols = self.directory.symbols
        self.search_symbols = self.directory.search_symbols

        def resolve(key):
            return self.resolve(key)

        def bars(*args, **kwargs):
            return self.bars(*args, **kwargs)

        self.history = ChartBarService(self.feeds, self.directory, resolve)
        self.bars = self.history.bars
        self.pattern_history = self.history.pattern_history
        self.replay = ChartReplayHistory(resolve, bars)
        self.replay_bars = self.replay.replay_bars
        self.pricing = ChartQuoteService(self.feeds, self.directory, resolve, lambda: self.symbols(), bars)
        self.quotes = self.pricing.quotes
        self.funding = self.pricing.funding
        self.ticks = ChartTickMarket(
            self.resolve,
            getattr(getattr(binance, "spot", None), "client", None),
            websocket=lambda url: self.http.websocket(url),
        )
        self.currencies = ChartCurrencyRates(daily_history)
        self.pine_data = ChartPineData()
        self.equity_screener = EquityScreenerService(self.history, self.pine_data.client)
        self.seeds = ChartPineSeeds()
        self.order_books = ChartOrderBookMarket(self.resolve, self.http.websocket)
        self.derivatives = ChartDerivativesMarket(self.resolve, binance)
        self.icons = SymbolIconClient()
        self.streams = MarketStreamManager(self.feeds, self.ticks, resolve, bars)
        self.subscribe = self.streams.subscribe
        self.subscribe_alert = self.streams.subscribe_alert
        self.unsubscribe = self.streams.unsubscribe

    storage_symbol = staticmethod(ChartCryptoHistory.storage_symbol)

    async def close(self):
        if not hasattr(self, "_cleanup"):
            actions = [
                ("market.equity_screener", self.equity_screener.close),
                ("market.streams", self.streams.close),
                ("market.replay", self.replay.close),
                ("market.quotes", self.pricing.close),
                ("market.history", self.history.close),
                ("market.directory", self.directory.close),
            ]
            for name in ("order_books", "derivatives", "ticks", "indices", "equities", "cross_assets", "pine_data", "seeds", "daily_history"):
                owner = getattr(self, name)
                if owner is not None:
                    actions.append((f"market.{name}", owner.close))
            if self.onchain is not None:
                actions.append(("market.onchain", self.onchain.aclose))
            if self.feeds.hyperliquid is not None:
                actions.append(("market.hyperliquid", self.feeds.hyperliquid.close))
            actions.extend((("market.icons", self.icons.aclose), ("market.http", self.http.aclose)))
            self._cleanup = AsyncCleanup(actions)
        await self._cleanup.close()

    @property
    def binance(self):
        return self.feeds.binance

    @property
    def index(self):
        return self.feeds.index

    @property
    def daily_history(self):
        return self.feeds.daily_history

    @property
    def onchain(self):
        return self.feeds.onchain

    @property
    def indices(self):
        return self.feeds.indices

    @indices.setter
    def indices(self, value):
        self.feeds.indices = value

    @property
    def equities(self):
        return self.feeds.equities

    @equities.setter
    def equities(self, value):
        self.feeds.equities = value

    @property
    def cross_assets(self):
        return self.feeds.cross_assets

    @property
    def gold_reference(self):
        return self.feeds.gold_reference

    @property
    def kline_store(self):
        return self.feeds.kline_store

    @property
    def http(self):
        return self.feeds.http

    @http.setter
    def http(self, value):
        self.feeds.http = value

    @property
    def catalog(self):
        return self.directory.catalog

    @catalog.setter
    def catalog(self, value):
        self.directory.catalog = value

    @property
    def catalog_at(self):
        return self.directory.catalog_at

    @catalog_at.setter
    def catalog_at(self, value):
        self.directory.catalog_at = value
