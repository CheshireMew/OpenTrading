from __future__ import annotations

import asyncio
import os
import uuid
from dataclasses import dataclass
from enum import Enum
from pathlib import Path

from app.infra.async_cleanup import AsyncCleanup, wait_for_completion
from app.runtime import AppRuntimeServices, RuntimeRole, runtime_role_has_target
from config import settings
from utils.logger import logger
from app.infra.persistence.runtime_status_repository import BACKGROUND_COMPONENT


class BackgroundRuntimeStatus(str, Enum):
    DISABLED = "disabled"
    STANDBY = "standby"
    STARTING = "starting"
    READY = "ready"
    FAILED = "failed"


class _ProcessFileLock:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._handle = None

    def acquire(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(self.path, "a+b")
        try:
            # 后台任务只能有一个进程持有。这里不用轮询等待，拿不到就直接退回 standby，
            # 避免 API worker 因抢不到后台职责而阻塞启动。
            if os.name == "nt":
                import msvcrt

                if handle.seek(0, os.SEEK_END) == 0:
                    handle.write(b"0")
                    handle.flush()
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            return False
        self._handle = handle
        return True

    def release(self) -> None:
        if self._handle is None:
            return
        try:
            if os.name == "nt":
                import msvcrt

                self._handle.seek(0)
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
        finally:
            self._handle.close()
            self._handle = None


@dataclass(slots=True)
class BackgroundRuntimeState:
    status: BackgroundRuntimeStatus
    owner: bool = False
    error: Exception | None = None


class BackgroundRuntimeController:
    def __init__(self, runtime_services: AppRuntimeServices, *, role: RuntimeRole | None = None) -> None:
        self.runtime_services = runtime_services
        self.role = role or settings.APP_RUNTIME_ROLE
        self._lifecycle = asyncio.Lock()
        self._lock = _ProcessFileLock(settings.BACKGROUND_RUNTIME_LOCK_PATH)
        self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.DISABLED)
        self._startup_task: asyncio.Task[None] | None = None
        self._owner_id = f"{os.getpid()}-{uuid.uuid4().hex}"

    @property
    def state(self) -> BackgroundRuntimeState:
        return self._state

    def should_run(self) -> bool:
        return runtime_role_has_target(self.role, "background")

    async def start(self) -> None:
        async with self._lifecycle:
            if self._state.owner:
                return
            if not self.should_run():
                self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.DISABLED)
                return
            # A cancelled to_thread() keeps running. Wait for the real lock result
            # before deciding whether this controller needs to relinquish ownership.
            self._startup_task = None
            try:
                await wait_for_completion(asyncio.create_task(self._claim()))
                if self._state.owner:
                    self._startup_task = asyncio.create_task(self._bootstrap(), name="background-runtime-startup")
            except BaseException as exc:
                if self._state.owner:
                    await self._finish(exc if isinstance(exc, Exception) else None, services=False)
                raise

    async def _claim(self) -> None:
        if not await asyncio.to_thread(self._lock.acquire):
            self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.STANDBY)
            return
        self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.STARTING, owner=True)
        status = self.runtime_services.infra.runtime_status
        if status is not None:
            await asyncio.to_thread(status.mark_starting, BACKGROUND_COMPONENT, self._owner_id)

    async def wait_until_started(self) -> None:
        if self._startup_task is not None:
            await asyncio.shield(self._startup_task)

    async def shutdown(self) -> None:
        async with self._lifecycle:
            await wait_for_completion(asyncio.create_task(self._stop()))

    async def _stop(self) -> None:
        task, self._startup_task = self._startup_task, None
        if task is not None:
            if not task.done():
                task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        if self._state.owner:
            await self._finish()
        elif self._state.status != BackgroundRuntimeStatus.FAILED:
            self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.DISABLED)

    async def _bootstrap(self) -> None:
        try:
            await self.runtime_services.require_background().market_scheduler.start(self._owner_id)
            infra = self.runtime_services.infra
            if infra.market_data is not None:
                await wait_for_completion(asyncio.create_task(asyncio.to_thread(infra.market_data.start)))
            if infra.runtime_status is not None:
                await wait_for_completion(asyncio.create_task(asyncio.to_thread(
                    infra.runtime_status.mark_ready, BACKGROUND_COMPONENT, self._owner_id,
                )))
            self._state = BackgroundRuntimeState(status=BackgroundRuntimeStatus.READY, owner=True)
        except asyncio.CancelledError:
            await self._finish()
            raise
        except Exception as exc:
            logger.error("后台运行时启动失败: %s", type(exc).__name__)
            await self._finish(exc)

    async def _finish(self, error: Exception | None = None, *, services: bool = True) -> None:
        infra = self.runtime_services.infra
        background = self.runtime_services.background
        actions = []
        if services and infra.market_data is not None:
            actions.append(("market-data", lambda: asyncio.to_thread(infra.market_data.shutdown)))
        if services and background is not None:
            actions.append(("market-scheduler", background.market_scheduler.shutdown))
        status = infra.runtime_status
        if status is not None:
            def mark_finished():
                if error is None:
                    status.mark_stopped(BACKGROUND_COMPONENT, self._owner_id)
                else:
                    status.mark_failed(BACKGROUND_COMPONENT, self._owner_id,
                                       error_code="startup_failed", error_detail=str(error))

            actions.append(("background-status", lambda: asyncio.to_thread(mark_finished)))

        async def release():
            try:
                await asyncio.to_thread(self._lock.release)
            finally:
                self._state = BackgroundRuntimeState(
                    status=BackgroundRuntimeStatus.FAILED if error else BackgroundRuntimeStatus.DISABLED,
                    error=error,
                )

        await AsyncCleanup(actions, finalizers=(("background-lock", release),)).close()
