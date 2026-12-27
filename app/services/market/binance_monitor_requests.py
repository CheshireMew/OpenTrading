"""Request budgets for the local Binance screener, separate from chart reads."""
from __future__ import annotations

import asyncio
import time
from collections import deque


class RequestBudget:
    def __init__(self, capacity: int, period: int):
        self.capacity = capacity
        self.period = period
        self.spent = 0
        self.entries: deque[tuple[float, int]] = deque()
        self.resume_at = 0.0

    def delay(self, cost: int) -> float:
        now = time.monotonic()
        while self.entries and self.entries[0][0] <= now - self.period:
            self.spent -= self.entries.popleft()[1]
        if self.spent + cost > self.capacity:
            return max(self.resume_at, self.entries[0][0] + self.period) - now
        return max(0.0, self.resume_at - now)

    async def acquire(self, cost: int) -> None:
        while delay := self.delay(cost):
            await asyncio.sleep(delay)
        self.entries.append((time.monotonic(), cost))
        self.spent += cost

    def pause(self, retry_after: str) -> None:
        wait = int(retry_after) if retry_after.isdigit() else 60
        self.resume_at = max(self.resume_at, time.monotonic() + max(1, wait))


def kline_weight(venue: str, limit: int) -> int:
    if venue == "spot":
        return 2
    if limit < 100:
        return 1
    return 2 if limit < 500 else 5
