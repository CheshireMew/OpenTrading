"""On-demand open interest reads with a separate futures-data budget."""
import asyncio
import time

from app.infra.market_data.binance_api import BinanceRateLimited
from utils.logger import logger
from .binance_monitor_requests import RequestBudget


class MonitorOpenInterest:
    RETRY_SECONDS = 60

    def __init__(self, oi, eligible, listed):
        self._listed = listed
        self._closed = False
        self._eligible = eligible
        self._oi = oi
        self.values: dict[str, tuple[float, float | None]] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self._oi_slots = asyncio.Semaphore(5)
        self._oi_budget = RequestBudget(800, 300)

    def request(self, key: str) -> None:
        if self._oi is None or not key.startswith("usdm:") or key in self.tasks or self._closed:
            return
        cached = self.values.get(key)
        if cached and cached[0] > time.monotonic():
            return
        self.tasks[key] = asyncio.create_task(self._load_oi(key), name="binance-monitor-oi")

    async def _load_oi(self, key: str) -> None:
        change = None
        intrahour = False
        try:
            async with self._oi_slots:
                await self._oi_budget.acquire(1)
                if not self._eligible(key):
                    return
                async with asyncio.timeout(5):
                    change = await self._oi.monitor_change(key.partition(":")[2])
                if change is None and self._eligible(key):
                    await self._oi_budget.acquire(1)
                    if not self._eligible(key):
                        return
                    intrahour = True
                    async with asyncio.timeout(5):
                        change = await self._oi.monitor_intrahour_change(key.partition(":")[2])
        except BinanceRateLimited as exc:
            self._oi_budget.pause(exc.retry_after)
        except Exception as exc:
            logger.debug("Binance open interest %s unavailable: %s", key, type(exc).__name__)
        finally:
            self.tasks.pop(key, None)
        if self._listed(key):
            # Allow time for the exchange to publish its new hourly sample.
            period = 300 if intrahour else 3600
            ttl = period - time.time() % period + 30 if change is not None else self.RETRY_SECONDS
            self.values[key] = time.monotonic() + ttl, change

    async def shutdown(self):
        self._closed = True
        tasks = list(self.tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.tasks.clear()
        self.values.clear()
