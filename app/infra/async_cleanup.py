"""Drain independently owned resources, retaining failed actions for retry."""
from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable, Iterable

from utils.logger import logger


async def wait_for_completion(task: asyncio.Task) -> None:
    """Propagate cancellation only after the owned operation has finished."""
    cancelled = None
    # The caller can be cancelled repeatedly while resources are draining.
    # Keep ownership until the same cleanup task has actually terminated.
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
        except BaseException:
            break
    if cancelled is not None:
        try:
            task.result()
        except BaseException as exc:
            raise cancelled from exc
        raise cancelled
    task.result()


class AsyncCleanup:
    def __init__(self, actions: Iterable[tuple[str, Callable]], *, finalizers=()):
        self.pending = dict(actions)
        self.finalizers = dict(finalizers)
        self._finalizer_failed = False
        self._task: asyncio.Task | None = None

    async def close(self):
        if self._task is None or self._task.done() and (self.pending or self._finalizer_failed):
            self._task = asyncio.create_task(self._drain(), name="resource-cleanup")
        await wait_for_completion(self._task)

    async def _drain(self):
        errors = []
        self._finalizer_failed = False
        for name, action in (*self.pending.items(), *self.finalizers.items()):
            try:
                result = action()
                if inspect.isawaitable(result):
                    await result
            except BaseException as exc:
                exc.add_note(f"Resource cleanup: {name}")
                logger.error("Resource cleanup failed: %s (%s)", name, type(exc).__name__)
                errors.append(exc)
                if name in self.finalizers:
                    self._finalizer_failed = True
            else:
                self.pending.pop(name, None)
        if errors:
            raise BaseExceptionGroup("Resource cleanup failed", errors)
