"""Own one optional, local-only catalog sync per API instance."""
from __future__ import annotations

import asyncio
import sys

from app.infra.worker_process import WorkerProcess, start_worker
from config import settings
from config.settings import BASE_DIR
from utils.logger import logger


class AlphaPilotSync:
    def __init__(self):
        self.task: asyncio.Task | None = None

    def start(self) -> str:
        if settings.PUBLIC_SITE or not settings.ALPHAPILOT_SYNC_ON_OPEN:
            return "disabled"
        if self.task is not None and not self.task.done():
            return "running"
        self.task = asyncio.create_task(self._run(), name="alphapilot-sync")
        return "started"

    async def _run(self) -> None:
        worker = WorkerProcess()
        try:
            command = [sys.executable, "-X", "utf8", "-u", "-m", "scripts.sync_alphapilot"]
            process = await worker.start(asyncio.to_thread(start_worker, command, cwd=BASE_DIR))
            while process.poll() is None:
                await asyncio.sleep(0.5)
            if process.returncode:
                logger.warning("AlphaPilot 数据同步未完成，下次打开时重试。")
        except Exception:
            logger.exception("无法启动 AlphaPilot 同步，本地已有数据仍可使用。")
        finally:
            await worker.close()

    async def close(self) -> None:
        if self.task is not None and not self.task.done():
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
