"""Periodic, persistent reads of shared server data; private local routes stay local."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from urllib.parse import parse_qsl, urlencode

import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import compile_path

from app.infra.persistence.remote_data_cache import RemoteDataCache, RemoteSnapshot

LOGGER = logging.getLogger(__name__)
RELAY_HEADER = "x-opentrading-data-relay"


class RemoteDataGateway:
    def __init__(
        self,
        origin: str,
        cache: RemoteDataCache,
        *,
        refresh_seconds=1800,
        transport=None,
        clock=time.time,
        sleep=asyncio.sleep,
    ):
        self.origin, self.cache = origin, cache
        self.refresh_seconds, self.clock = refresh_seconds, clock
        self.transport = transport
        self.sleep = sleep
        self.client: httpx.AsyncClient | None = None
        self.inflight: dict[str, asyncio.Task] = {}
        self.requests: dict[str, tuple] = {}
        self.windows: dict[str, dict[str, int]] = {}
        self.requested_at: dict[str, float] = {}
        self.bootstrap: set[str] = set()
        self.periodic: asyncio.Task | None = None

    async def start(self):
        if self.periodic is not None:
            return
        # Always obtain the same server ledger at launch, even if yesterday's local snapshot exists.
        for path, query, name in (
            ("/api/v1/strategy-comparison", "", "get_strategy_comparison"),
            ("/api/v1/strategy-comparison/curve", "", "get_strategy_comparison_curve"),
            ("/api/v1/strategy-comparison/fills", "limit=30&offset=0", "get_strategy_comparison_fills"),
        ):
            self.bootstrap.add(self._remember("GET", path, query, b"", name)[0])
        try:
            await asyncio.wait_for(self.update(), timeout=20)
        except TimeoutError:
            LOGGER.warning("remote_data_startup_pending source=%s; using saved snapshots", self.origin)
        self.periodic = asyncio.create_task(self._run(), name="remote-data-periodic-update")

    async def _run(self):
        while True:
            await self.sleep(self.refresh_seconds)
            try:
                await self.update()
            except Exception:
                LOGGER.exception("remote_data_periodic_update_failed")

    async def update(self):
        requests = []
        for key, request in list(self.requests.items()):
            # Default ledger reads remain active. Other pages stop consuming
            # server work after an hour without an actual local observer.
            if (
                self.clock() - self.requested_at[key] > max(3600, self.refresh_seconds * 2)
                and key not in self.bootstrap
            ):
                self.requests.pop(key, None)
                self.windows.pop(key, None)
                self.requested_at.pop(key, None)
                continue
            method, path, query, body, name = request
            if key in self.windows:
                params = dict(parse_qsl(query, keep_blank_values=True))
                for field, offset in self.windows[key].items():
                    params[field] = str(int(self.clock() * 1000) + offset)
                query = urlencode(sorted(params.items()))
            requests.append((method, path, query, body, name))
        # A bounded burst followed by pacing respects the upstream's request
        # budget even when many symbols were opened during the previous period.
        for offset in range(0, len(requests), 4):
            if offset:
                await asyncio.sleep(4)
            await asyncio.gather(
                *(self.read(*request, force=True, _periodic=True) for request in requests[offset : offset + 4])
            )

    def _remember(self, method, path, query, body, route_name, *, touch=True):
        params = dict(parse_qsl(query, keep_blank_values=True))
        now = int(self.clock() * 1000)
        windows = {}
        bounded = any(params.get(field) for field in ("end", "before", "until", "to"))
        # Only a chart head ending at "now" is a sliding window. Explicit
        # historical ranges, frozen backtests and POST calculations stay cached.
        if path.endswith("/bars") and params.get("end"):
            try:
                if abs(int(params["end"]) - now) <= 120_000:
                    windows = {field: int(params[field]) - now for field in ("start", "end") if params.get(field)}
            except ValueError:
                pass
        mutable = method == "GET" and not path.endswith("/history") and (not bounded or bool(windows))
        query = urlencode(sorted(params.items()))
        url = self.origin + path + ("?" + query if query else "")
        canonical = {**params}
        if windows:
            # Chart polling changes wall-clock end on every read. Share one
            # cached head per symbol/period/window, refreshed only by the timer.
            canonical["end"] = "latest"
            if "start" in windows:
                canonical["start"] = str((windows["start"] - windows["end"]) // 60_000)
        identity = self.origin + path + "?" + urlencode(sorted(canonical.items()))
        key = hashlib.sha256(method.encode() + b"\0" + identity.encode() + b"\0" + body).hexdigest()
        active = key in self.requests
        if mutable:
            if not active and len(self.requests) >= 512:
                oldest = next((key for key in self.requests if key not in self.bootstrap), next(iter(self.requests)))
                self.requests.pop(oldest)
                self.windows.pop(oldest, None)
                self.requested_at.pop(oldest, None)
            self.requests[key] = (method, path, query, body, route_name)
            if windows:
                self.windows[key] = windows
            if touch or key not in self.requested_at:
                self.requested_at[key] = self.clock()
        return key, url, mutable, active

    async def close(self):
        if self.periodic is not None:
            self.periodic.cancel()
            await asyncio.gather(self.periodic, return_exceptions=True)
            self.periodic = None
        tasks = list(self.inflight.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self.client is not None:
            await self.client.aclose()
            self.client = None

    async def read(
        self, method: str, path: str, query: str, body: bytes, route_name: str, *, force=False, _periodic=False
    ) -> Response:
        key, url, mutable, active = self._remember(method, path, query, body, route_name, touch=not _periodic)
        snapshot = await asyncio.to_thread(self.cache.get, key)
        if (
            force
            or snapshot is None
            or (
                (method != "GET" or mutable and (self.periodic is None or not active))
                and self.clock() - snapshot.attempted_at >= self.refresh_seconds
            )
        ):
            task = self.inflight.get(key)
            if task is None:
                task = asyncio.create_task(self._fetch(key, method, url, body), name="remote-data-update")
                self.inflight[key] = task
                task.add_done_callback(lambda done: self.inflight.pop(key, None))
            result = await asyncio.shield(task)
            if isinstance(result, Response):
                return result
            snapshot = result
        return self._render(snapshot, route_name)

    async def _fetch(self, key, method, url, body):
        if self.client is None:
            self.client = httpx.AsyncClient(
                timeout=httpx.Timeout(90, connect=8),
                transport=self.transport,
                headers={"User-Agent": "OpenTrading-Local-Data", RELAY_HEADER: "1"},
                limits=httpx.Limits(max_connections=8, max_keepalive_connections=4),
            )
        try:
            async with self.client.stream(
                method, url, content=body, headers={"Content-Type": "application/json"} if body else {}
            ) as upstream:
                if upstream.status_code >= 500 or upstream.status_code == 429:
                    raise httpx.HTTPStatusError(
                        f"HTTP {upstream.status_code}", request=upstream.request, response=upstream
                    )
                chunks, size = [], 0
                async for chunk in upstream.aiter_bytes():
                    size += len(chunk)
                    if size > 64 * 1024**2:
                        raise ValueError("服务器响应超过单次读取上限")
                    chunks.append(chunk)
                content = b"".join(chunks)
                headers = {
                    key: upstream.headers[key]
                    for key in ("content-type", "etag", "last-modified")
                    if key in upstream.headers
                }
                if upstream.status_code != 200:
                    return Response(content, upstream.status_code, headers=headers)
            now = self.clock()
            await asyncio.to_thread(self.cache.save, key, content, headers, now)
            return RemoteSnapshot(content, headers, now, now, None)
        except (httpx.HTTPError, ValueError) as exc:
            LOGGER.warning("remote_data_update_failed url=%s error=%s", url, type(exc).__name__)
            message = "服务器数据更新失败，保留上次结果；稍后自动重试。"
            await asyncio.to_thread(self.cache.failed, key, message, self.clock())
            return await asyncio.to_thread(self.cache.get, key)

    def _render(self, snapshot: RemoteSnapshot, route_name: str) -> Response:
        headers = {
            **snapshot.headers,
            "Cache-Control": "no-store",
            "X-OpenTrading-Data-Source": self.origin,
            "X-OpenTrading-Data-Updated-At": str(int(snapshot.updated_at * 1000)),
            "X-OpenTrading-Data-Stale": "true" if snapshot.error else "false",
        }
        if snapshot.content is None:
            return JSONResponse({"detail": "暂时无法读取服务器数据，请稍后重试。"}, 503, headers=headers)
        content = snapshot.content
        if route_name == "get_strategy_comparison":
            data = json.loads(content)
            data.update(refresh_interval_seconds=self.refresh_seconds, can_start=False, can_stop=False)
            if snapshot.error:
                data["last_error"] = "；".join(filter(None, (data.get("last_error"), snapshot.error)))
            content = json.dumps(data, ensure_ascii=False).encode()
            headers.pop("etag", None)
        return Response(content, headers=headers)


class RemoteDataMiddleware:
    def __init__(self, app, *, gateway: RemoteDataGateway, routes):
        self.app, self.gateway = app, gateway
        self.routes = [(compile_path(path)[0], methods, name) for path, methods, name in routes]

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        method, path = scope["method"], scope["path"]
        route_name = next(
            (name for pattern, methods, name in self.routes if method in methods and pattern.fullmatch(path)), None
        )
        if route_name is None:
            return await self.app(scope, receive, send)
        if route_name in {"start_strategy_comparison", "stop_strategy_comparison"}:
            response = JSONResponse({"detail": "当前展示服务器的策略跟踪，请在服务器管理跟踪。"}, 409)
        elif RELAY_HEADER.encode() in dict(scope["headers"]):
            response = JSONResponse({"detail": "服务器数据地址形成循环，请检查 REMOTE_DATA_SERVER_URL。"}, 508)
        else:
            request = Request(scope, receive)
            response = await self.gateway.read(
                method, path, scope.get("query_string", b"").decode("ascii"), await request.body(), route_name
            )
        await response(scope, receive, send)
