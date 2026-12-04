"""Release market read requests when their caller leaves or their budget expires."""
from __future__ import annotations

import asyncio
import logging

from starlette.responses import JSONResponse


LOGGER = logging.getLogger(__name__)


class MarketReadMiddleware:
    def __init__(self, app, timeout_seconds: float):
        self.app = app
        self.timeout_seconds = timeout_seconds

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if (scope["type"] != "http" or scope.get("method") not in {"GET", "HEAD"}
                or not (path.startswith("/api/") or path in {"/health", "/health/live"})):
            return await self.app(scope, receive, send)

        started = False

        async def tracked_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        budget = asyncio.timeout(self.timeout_seconds)
        try:
            async with budget:
                # Own the upstream receive stream. A second concurrent reader
                # would steal request bodies or disconnect events from Starlette.
                messages = []
                while True:
                    message = await receive()
                    if message["type"] == "http.disconnect":
                        return
                    messages.append(message)
                    if not message.get("more_body", False):
                        break
                disconnected = asyncio.Event()
                cursor = 0

                async def replay_receive():
                    nonlocal cursor
                    if cursor < len(messages):
                        message = messages[cursor]
                        cursor += 1
                        return message
                    await disconnected.wait()
                    return {"type": "http.disconnect"}

                async def monitor():
                    while (await receive())["type"] != "http.disconnect":
                        pass
                    disconnected.set()

                operation = asyncio.create_task(self.app(scope, replay_receive, tracked_send),
                                                name=f"market-read:{path}")
                watcher = asyncio.create_task(monitor(), name="market-read-disconnect")
                try:
                    done, _ = await asyncio.wait({operation, watcher}, return_when=asyncio.FIRST_COMPLETED)
                    if operation in done:
                        await operation
                    else:
                        await watcher
                finally:
                    for task in (operation, watcher):
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(operation, watcher, return_exceptions=True)
        except TimeoutError:
            if not budget.expired():
                raise
            LOGGER.warning("market_request_timeout path=%s timeout_seconds=%s", path, self.timeout_seconds)
            if not started:
                await JSONResponse({"detail": "行情查询超时，请重试"}, status_code=504)(scope, receive, send)
