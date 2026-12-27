"""Release market read requests when their caller leaves or their budget expires."""
from __future__ import annotations

import asyncio
import logging

from starlette.responses import JSONResponse

from app.infra.market_requests import run_until_disconnected
from config import settings


LOGGER = logging.getLogger(__name__)


class MarketReadMiddleware:
    def __init__(self, app, timeout_seconds: float):
        self.app = app
        self.timeout_seconds = timeout_seconds

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        tool = scope.get("method") == "POST" and path in {"/api/v1/tools/compare_pairs", "/api/v1/tools/dca_simulate"}
        if (scope["type"] != "http" or (not tool and scope.get("method") not in {"GET", "HEAD"})
                or not (path.startswith("/api/") or path in {"/health", "/health/live"})):
            return await self.app(scope, receive, send)

        started = False

        async def tracked_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        # Include queue time, body parsing and response generation. Leave a
        # margin before the browser's 180 s (account) and 660 s (tools) limits.
        timeout = settings.TOOL_REQUEST_TIMEOUT_SECONDS if tool else (
            settings.ACCOUNT_HISTORY_TIMEOUT_SECONDS if path == "/api/v1/binance-trades" else self.timeout_seconds)
        budget = asyncio.timeout(timeout)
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

                await run_until_disconnected(
                    self.app(scope, replay_receive, tracked_send), monitor(), name=f"market-read:{path}"
                )
        except TimeoutError:
            if not budget.expired():
                raise
            LOGGER.warning("market_request_timeout path=%s timeout_seconds=%s", path, timeout)
            if not started:
                await JSONResponse({"detail": "行情查询超时，请重试"}, status_code=504)(scope, receive, send)
