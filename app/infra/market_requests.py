"""Tie an asynchronous operation to the lifetime of its observer."""

import asyncio
from collections.abc import Coroutine
from typing import Any, TypeVar

T = TypeVar("T")


async def run_until_disconnected(
    operation: Coroutine[Any, Any, T], monitor: Coroutine[Any, Any, None] | None, *, name: str | None = None,
) -> tuple[bool, T | None]:
    # The operation may legitimately return None. Keep disconnects distinguishable.
    task = asyncio.create_task(operation, name=name)
    watcher = asyncio.create_task(monitor, name="market-read-disconnect") if monitor is not None else None
    tasks = (task, watcher) if watcher else (task,)
    try:
        if watcher:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            if task not in done:
                await watcher
                return False, None
        return True, await task
    finally:
        for pending in tasks:
            if not pending.done():
                pending.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
