"""Prioritize eligible pairs and pace the shared exchange request budget."""
import asyncio
import time
from collections import deque

from app.domain.market.binance_score_windows import FULL_REQUEST
from config import settings
from .binance_monitor_requests import RequestBudget, kline_weight


class ScoreQueue:
    START_INTERVAL = 0.009

    def __init__(self, run, eligible):
        self._run = run
        self._eligible = eligible
        self.pending: set[str] = set()
        self._queue: deque[str] = deque()
        self.workers: set[asyncio.Task] = set()
        self._pace = asyncio.Lock()
        self.budgets = {"spot": RequestBudget(3200, 60), "usdm": RequestBudget(1700, 60)}
        self._latency = 0.1
        self._next_start = 0.0

    def reschedule(self, pairs, results, priority, request_oi):
        # Rebuild the waiting list, leaving only in-flight requests in pending.
        # Raising the threshold must take effect before the next network read.
        self.pending.difference_update(self._queue)
        self._queue.clear()
        now = time.monotonic()
        due = []
        for key, pair in pairs.items():
            if key in self.pending or not self._eligible(key):
                continue
            cached = results.get(key)
            if cached and cached.refresh_at > now:
                if cached.item == "unverified":
                    continue
                comparison = pair.turnover_comparison
                below = bool(comparison and comparison.below_normal)
                if (cached.item == "below_normal") != below:
                    due.append(key)
                    continue
                if not cached.item or cached.item in ("illiquid", "below_normal"):
                    continue
                if ((cached.item.price_change_pct or 0) < 0) == (pair.price_change_pct < 0):
                    request_oi(key)
                    continue
            due.append(key)
        order = {key: i for i, key in enumerate(priority)}
        due.sort(key=lambda key: (order.get(key, len(priority)), -abs(pairs[key].price_change_pct or 0)))
        self.pending.update(due)
        self._queue.extend(due)
        capacity = max(1, int(settings.BINANCE_BREAKOUT_MAX_CONCURRENCY))
        while len(self.workers) < min(capacity, len(self.pending)):
            self.workers.add(asyncio.create_task(self._worker(), name="binance-market-scores"))

    async def _take_work(self) -> str | None:
        async with self._pace:
            while self._queue:
                now = time.monotonic()
                if now < self._next_start:
                    await asyncio.sleep(self._next_start - now)
                    continue
                blocked = {v for v, budget in self.budgets.items() if budget.delay(kline_weight(v, FULL_REQUEST))}
                key = next((k for k in self._queue if k.partition(":")[0] not in blocked), None)
                if key is None:
                    await asyncio.sleep(0.25)
                    continue
                self._queue.remove(key)
                # Let the worker pool fill quickly on warm refreshes. Back off
                # when Binance slows down, independently of the weight limits.
                pressure = max(1.0, min(5.0, self._latency / 0.18))
                self._next_start = now + self.START_INTERVAL * pressure
                return key
            return None

    async def _worker(self) -> None:
        try:
            while key := await self._take_work():
                try:
                    await self._run(key)
                finally:
                    self.pending.discard(key)
        finally:
            self.workers.discard(asyncio.current_task())

    async def read_bars(self, key: str, client, path: str, params: dict, **kwargs) -> list:
        market = key.partition(":")[0]
        await self.budgets[market].acquire(kline_weight(market, params["limit"]))
        if not self._eligible(key):
            return []
        started = time.monotonic()
        try:
            return await client.get_json(path, params=params, **kwargs)
        finally:
            self._latency = 0.9 * self._latency + 0.1 * (time.monotonic() - started)

    async def shutdown(self):
        workers = list(self.workers)
        for worker in workers:
            worker.cancel()
        await asyncio.gather(*workers, return_exceptions=True)
        self._queue.clear()
        self.pending.clear()
