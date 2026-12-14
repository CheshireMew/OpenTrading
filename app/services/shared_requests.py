"""Share a cancellable read among observers on the same event loop."""

import asyncio
from collections.abc import Callable, Coroutine, Hashable
from typing import Any, TypeVar

T = TypeVar("T")


class SharedRequests:
    def __init__(self):
        self.tasks: dict[Hashable, asyncio.Task] = {}
        # Count by task, not key. A replacement may start before old waiters unwind.
        self.waiters: dict[asyncio.Task, int] = {}
        self._pending: set[asyncio.Task] = set()
        self._closed = False

    def _finish(self, key, task):
        self._pending.discard(task)
        if self.tasks.get(key) is task:
            self.tasks.pop(key)
        if not task.cancelled():
            task.exception()

    async def run(
        self, key: Hashable, load: Callable[[], Coroutine[Any, Any, T]], *,
        name: str | None = None, limit: int | None = None, busy: Callable[[], Exception] | None = None,
    ) -> T:
        if self._closed:
            raise RuntimeError("行情请求服务已关闭")
        task = self.tasks.get(key)
        if task is None:
            if limit is not None and len(self.tasks) >= limit:
                raise busy() if busy else RuntimeError("行情请求已满")
            task = asyncio.create_task(load(), name=name)
            self.tasks[key] = task
            self._pending.add(task)
            task.add_done_callback(lambda done: self._finish(key, done))
        self.waiters[task] = self.waiters.get(task, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            self.waiters[task] -= 1
            if not self.waiters[task]:
                self.waiters.pop(task)
                if not task.done():
                    task.cancel()
                if self.tasks.get(key) is task:
                    self.tasks.pop(key)

    async def close(self):
        self._closed = True
        # Include a just-cancelled task still unwinding its cleanup.
        pending = self._pending.copy()
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
