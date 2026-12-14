"""Keep chart price alerts subscribed even when their chart is not open."""
from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone

from app.infra.executor import run_database
from app.services.periodic_task import PeriodicTask
from utils.logger import logger


class ChartPriceAlertRuntime:
    def __init__(self, repository, market):
        self.repository, self.market = repository, market
        self.rules: dict[str, dict] = {}
        self.workers: dict[str, asyncio.Task] = {}
        self.periodic = PeriodicTask("chart-price-alerts", self.refresh, lambda: 2.0)

    async def start(self):
        await self.periodic.start()

    async def shutdown(self):
        await self.periodic.shutdown()
        workers, self.workers = list(self.workers.values()), {}
        for task in workers:
            task.cancel()
        await asyncio.gather(*workers, return_exceptions=True)

    async def refresh(self):
        rules = await run_database(self.repository.list_enabled_alerts)
        self.rules = {rule["id"]: rule for rule in rules if rule.get("configuration", {}).get("chartSymbolId") and not rule.get("configuration",{}).get('technical')}
        symbols = {rule["configuration"]["chartSymbolId"] for rule in self.rules.values()}
        stopped = []
        for symbol in list(self.workers):
            if symbol not in symbols or self.workers[symbol].done():
                task = self.workers.pop(symbol)
                task.cancel()
                stopped.append(task)
        await asyncio.gather(*stopped, return_exceptions=True)
        for symbol in symbols - self.workers.keys():
            self.workers[symbol] = asyncio.create_task(self.watch(symbol), name=f"chart-alert:{symbol}")

    async def watch(self, symbol):
        while True:
            try:
                await self._listen(symbol)
            except Exception as exc:
                logger.warning("Price alert feed %s unavailable: %s", symbol, exc)
                await self._feed_error(symbol, str(exc))
                await asyncio.sleep(5)

    async def _feed_error(self, symbol, message):
        record = getattr(self.repository, "record_price_error", None)
        if record is not None:
            for rule in list(self.rules.values()):
                if rule["configuration"]["chartSymbolId"] == symbol:
                    await run_database(lambda rule=rule: record(
                        rule["id"], symbol=symbol, message=message, expected_version=rule["version"]))

    async def _listen(self, symbol):
        queue = asyncio.Queue(maxsize=100)
        timeframe = "1m"
        delayed=symbol.startswith(('index:','fx:','commodity:','yahoo:stock:','yahoo:etf:'))
        subscribe = getattr(self.market, "subscribe_alert", None) or self.market.subscribe
        subscribe(symbol, timeframe, queue)
        error = None
        try:
            while True:
                message = await queue.get()
                if message.get("type") == "status" and (message.get("error") or message.get("status") == "offline"):
                    detail = message.get("error") or "行情已断开，等待恢复"
                    if error != detail:
                        await self._feed_error(symbol, detail)
                        error = detail
                if message.get("type") != "bar":
                    continue
                if delayed:
                    # The index feed replays its last two delayed observations.
                    # Compare only the latest one with the stored alert baseline.
                    while not queue.empty():
                        latest = queue.get_nowait()
                        if latest.get("type") == "bar":
                            message = latest
                bar = message["bar"]
                # Initial/reconnect history is replayed by the shared market feed.
                # Only an explicitly live feed message is a crypto price observation.
                if not delayed and not message.get("live"):
                    continue
                observed = message.get("observed_at")
                max_age = 20 * 60_000 if delayed else 120_000
                if not isinstance(observed, (float, int)) or not -5000 <= time.time() * 1000 - observed <= max_age:
                    continue
                try:
                    if error is not False:
                        await self._feed_error(symbol, "")
                        error = False
                    await self.evaluate_price(symbol, float(bar["close"]))
                except Exception:
                    logger.exception("Chart price alert evaluation failed for %s", symbol)
        finally:
            self.market.unsubscribe(symbol, timeframe, queue)

    async def evaluate_price(self, symbol: str, price: float):
        if not math.isfinite(price) or price <= 0:
            return
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        for rule in list(self.rules.values()):
            if rule["configuration"]["chartSymbolId"] != symbol:
                continue
            # Refresh can race a committed tick. The repository owns the latest
            # crossing baseline; a stale in-memory price must never skip a tick.
            saved = await run_database(lambda rule=rule: self.repository.record_alert_evaluation(
                rule["id"], value=price, evaluated_at=now, expected_version=rule["version"]))
            # Never overwrite a newer refresh snapshot after awaiting the database.
            if self.rules.get(rule["id"]) is rule:
                if saved is None or not saved["enabled"] or saved["archivedAt"]:
                    self.rules.pop(rule["id"], None)
                else:
                    rule["last_value"] = saved["lastValue"]
                    rule["last_triggered_at"] = saved["lastTriggeredAt"]
