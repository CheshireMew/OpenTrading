"""A cancellable, single-owner periodic task; evaluation policy stays with its caller."""

import asyncio
import time
from collections.abc import Awaitable, Callable

from utils.logger import logger


class PeriodicTask:
    def __init__(self, name: str, action: Callable[[], Awaitable[object]], interval: Callable[[], float]):
        self._name = name
        self._action = action
        self._interval = interval
        self._task: asyncio.Task | None = None
        self._lifecycle_lock = asyncio.Lock()
        self._success: tuple[float, float] | None = None
        self._started: float | None = None
        self._failures = 0
        self._running = False

    def health(self) -> dict:
        task, success, started = self._task, self._success, self._started
        now = time.monotonic()
        interval = max(float(self._interval()), 0.001)
        age = max(0.0, now - success[0]) if success else None
        elapsed = max(0.0, now - started) if started is not None else 0.0
        if task is None or task.done():
            status = "stopped"
        elif (age if age is not None else elapsed) > max(30, 3 * interval):
            status = "overdue"
        elif self._failures:
            status = "failed" if self._failures >= 3 else "degraded"
        else:
            status = "ready" if success else "starting"
        return dict(status=status, running=self._running, intervalSeconds=interval,
                    lastSuccessAt=int(success[1] * 1000) if success else None,
                    lastSuccessAgeSeconds=round(age, 3) if age is not None else None,
                    consecutiveFailures=self._failures)

    async def start(self) -> None:
        async with self._lifecycle_lock:
            if self._task is None or self._task.done():
                self._started, self._success, self._failures = time.monotonic(), None, 0
                self._task = asyncio.create_task(self._run(), name=self._name)

    async def shutdown(self) -> None:
        async with self._lifecycle_lock:
            task, self._task = self._task, None
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def _run(self) -> None:
        while True:
            self._running = True
            try:
                await self._action()
                self._success = (time.monotonic(), time.time())
                self._failures = 0
            except asyncio.CancelledError:
                raise
            except Exception:
                self._failures += 1
                logger.exception("%s evaluation cycle failed", self._name)
            finally:
                self._running = False
            await asyncio.sleep(max(float(self._interval()), 0.001))
