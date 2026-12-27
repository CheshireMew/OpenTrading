from __future__ import annotations

import asyncio
from contextvars import ContextVar, copy_context
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import TypeVar
from threading import Event

from config import settings

T = TypeVar("T")


class BlockingWorkCancelled(BaseException):
    """Stop abandoned I/O without treating cancellation as a provider failure."""


_cancelled_work: ContextVar[Event | None] = ContextVar("cancelled_blocking_work", default=None)


def check_external_cancellation() -> None:
    cancelled = _cancelled_work.get()
    if cancelled is not None and cancelled.is_set():
        raise BlockingWorkCancelled()


@dataclass(slots=True)
class BlockingExecutorRuntime:
    workspace: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_WORKSPACE_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-workspace",
    ))
    database: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_DATABASE_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-db",
    ))
    compute: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_COMPUTE_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-compute",
    ))
    external_io: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_EXTERNAL_IO_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-external",
    ))
    account: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=2, thread_name_prefix="opentrading-account",
    ))
    background: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_BACKGROUND_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-background",
    ))
    tools: ThreadPoolExecutor = field(default_factory=lambda: ThreadPoolExecutor(
        max_workers=max(int(settings.BLOCKING_TOOL_MAX_WORKERS), 1),
        thread_name_prefix="opentrading-tools",
    ))

    def shutdown(self) -> None:
        for executor in (self.database, self.compute, self.external_io, self.account, self.background, self.tools, self.workspace):
            executor.shutdown(wait=True, cancel_futures=True)


_executor_runtime: BlockingExecutorRuntime | None = None


def _get_executor_runtime() -> BlockingExecutorRuntime:
    global _executor_runtime
    if _executor_runtime is None:
        _executor_runtime = BlockingExecutorRuntime()
    return _executor_runtime


def shutdown_blocking_executors() -> None:
    global _executor_runtime
    if _executor_runtime is None:
        return
    _executor_runtime.shutdown()
    _executor_runtime = None


async def _run(executor: ThreadPoolExecutor, action: Callable[[], T]) -> T:
    loop = asyncio.get_running_loop()
    cancelled = Event()
    context = copy_context()

    def invoke():
        token = _cancelled_work.set(cancelled)
        try:
            check_external_cancellation()
            return action()
        finally:
            _cancelled_work.reset(token)

    try:
        return await loop.run_in_executor(executor, context.run, invoke)
    except asyncio.CancelledError:
        cancelled.set()
        raise


async def run_database(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().database, action)


async def run_compute(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().compute, action)


async def run_external_io(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().external_io, action)


async def run_account_sync(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().account, action)


async def run_background(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().background, action)


async def run_tool(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().tools, action)


async def run_workspace(action: Callable[[], T]) -> T:
    return await _run(_get_executor_runtime().workspace, action)
