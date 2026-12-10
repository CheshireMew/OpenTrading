"""Single-background-owner continuation of explicitly opened derivatives pairs."""
from __future__ import annotations

import time
from types import SimpleNamespace

from app.domain.market.derivatives import HOUR
from app.infra.executor import run_database
from app.infra.market_data.binance_api import BinanceApiSupport
from app.services.binance_derivatives_history import BinanceDerivativesHistory, complete, SERIES
from app.services.market.binance_spot_market import BinanceSpotMarketService
from app.services.market.binance_usdm_market import BinanceUsdmMarketService
from app.services.periodic_task import PeriodicTask
from config import settings
from utils.logger import logger


class BinanceDerivativesCollector:
    def __init__(self, store, cache_service=None):
        self.clients = [BinanceApiSupport(base_url=url, cache_namespace=f"derivatives:{market}", cache_service=cache_service)
                        for market, url in (("spot", settings.BINANCE_PUBLIC_BASE_URL), ("usdm", settings.BINANCE_FUTURES_USDM_BASE_URL))]
        binance = SimpleNamespace(spot=BinanceSpotMarketService(self.clients[0], research_store=store),
                                  usdm=BinanceUsdmMarketService(self.clients[1], research_store=store))
        self.history = BinanceDerivativesHistory(binance)
        self.task = PeriodicTask("binance-derivatives-history", self.collect, lambda: 60)

    async def start(self):
        await self.task.start()

    async def collect(self):
        for watch in await self.history.watches():
            pair = watch["pair"]
            now = int(time.time() * 1000)
            state = await self.history.collection(pair)
            if now - (state.get("last_attempt") or 0) < 300_000:
                continue
            end = now // HOUR * HOUR
            # Recover a long outage in bounded chunks. Old REST windows are
            # recovered from Vision rather than silently discarded.
            start = state["covered_until"] - HOUR if state.get("covered_until") else end - 29 * 24 * HOUR
            upper = min(end, start + 29 * 24 * HOUR)
            status = {"timestamp": now, "last_attempt": now, "last_success": state.get("last_success"),
                      "covered_until": state.get("covered_until"), "state": "partial", "key": "state"}
            try:
                raw = await self.history.read(pair, start, upper)
                if any(not complete(id, raw[id], start, upper) for id in SERIES if id != "basis"):
                    raw = await self.history.load(pair, start, upper)
                status["covered_until"] = upper
                if all(complete(id, raw[id], upper - HOUR, upper) for id in SERIES if id != "basis"):
                    status.update(state="ready", last_success=now)
            except Exception:
                logger.exception("Derivatives history collection failed for %s", pair)
                status["state"] = "failed"
            await run_database(lambda: self.history.store.save_items(market="usdm", series="derivatives_collection",
                                                                    symbol=pair, items=[status], item_key_key="key"))

    async def shutdown(self):
        await self.task.shutdown()
        await self.history.close()
        for client in self.clients:
            await client.aclose()
