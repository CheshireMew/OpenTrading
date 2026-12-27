"""Periodic, persistent reads of shared server data; private local routes stay local."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from urllib.parse import parse_qsl, urlencode

import httpx
from dataclasses import dataclass

from app.application.errors import RemoteDataUnavailable
from app.infra.persistence.remote_data_cache import RemoteDataCache, RemoteSnapshot

LOGGER = logging.getLogger(__name__)
RELAY_HEADER = "x-opentrading-data-relay"


def _pending(content):
    try:
        data = json.loads(content)
        status = data.get("refresh_status") or {}
        return any(status.get(field) is False for field in ("monitor_ready", "snapshot_ready", "boards_ready"))
    except (ValueError, AttributeError, TypeError):
        return True


@dataclass(frozen=True)
class UpstreamRejection:
    content: bytes
    status_code: int
    headers: dict[str, str]


class RemoteDataSource:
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
            LOGGER.warning("remote_data_startup_pending; using saved snapshots")
        self.periodic = asyncio.create_task(self._run(), name="remote-data-periodic-update")

    async def _run(self):
        while True:
            await self.sleep(self.refresh_seconds)
            try:
                await self.update()
            except Exception as exc:
                LOGGER.warning("remote_data_periodic_update_failed error=%s", type(exc).__name__)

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
                self.requested_at.pop(key, None)
                continue
            requests.append(request)
        # A bounded burst followed by pacing respects the upstream's request
        # budget even when many symbols were opened during the previous period.
        for offset in range(0, len(requests), 4):
            if offset:
                await asyncio.sleep(4)
            await asyncio.gather(
                *(self.snapshot(*request, force=True, _periodic=True) for request in requests[offset : offset + 4])
            )

    def _remember(self, method, path, query, body, route_name, *, touch=True):
        params = dict(parse_qsl(query, keep_blank_values=True))
        bounded = any(params.get(field) for field in ("end", "before", "until", "to"))
        mutable = method == "GET" and not path.endswith(("/history", "/observations", "/market/snapshot")) and not bounded
        query = urlencode(sorted(params.items()))
        url = self.origin + path + ("?" + query if query else "")
        identity = self.origin + path + "?" + query
        key = hashlib.sha256(method.encode() + b"\0" + identity.encode() + b"\0" + body).hexdigest()
        active = key in self.requests
        if mutable:
            if not active and len(self.requests) >= 512:
                oldest = next((key for key in self.requests if key not in self.bootstrap), next(iter(self.requests)))
                self.requests.pop(oldest)
                self.requested_at.pop(oldest, None)
            self.requests[key] = (method, path, query, body, route_name)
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

    async def snapshot(
        self, method: str, path: str, query: str, body: bytes, route_name: str, *, force=False, _periodic=False
    ) -> RemoteSnapshot | UpstreamRejection:
        key, url, mutable, active = self._remember(method, path, query, body, route_name, touch=not _periodic)
        snapshot = await asyncio.to_thread(self.cache.get, key)
        age = self.clock() - snapshot.attempted_at if snapshot else 0
        # Failed first reads, persisted errors and pending pages are never
        # immutable. Observation requests are live and only cached on demand.
        transient = snapshot and (snapshot.error or snapshot.content is None)
        pending = snapshot and not transient and path.endswith("/market/page") and _pending(snapshot.content)
        realtime = path.endswith(("/market/observations", "/market/snapshot")) or route_name == "market_page"
        if (
            force
            or snapshot is None
            or age < 0
            or (transient and age >= 5)
            or (pending and age >= 2)
            or (realtime and age >= 5)
            or (not path.endswith("/history") and (not mutable or self.periodic is None or not active)
                and age >= self.refresh_seconds)
        ):
            task = self.inflight.get(key)
            if task is None:
                task = asyncio.create_task(self._fetch(key, method, url, body, route_name), name="remote-data-update")
                self.inflight[key] = task
                task.add_done_callback(lambda done: self.inflight.pop(key, None))
            return await asyncio.shield(task)
        return snapshot

    async def _fetch(self, key, method, url, body, route_name):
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
                    return UpstreamRejection(content, upstream.status_code, headers)
            if "json" in headers.get("content-type", "") or "/api/v1/" in url:
                data = json.loads(content)
                if not isinstance(data, (dict, list)):
                    raise ValueError("服务器数据格式错误")
            now = self.clock()
            await asyncio.to_thread(self.cache.save, key, content, headers, now)
            return RemoteSnapshot(content, headers, now, now, None)
        except (httpx.HTTPError, ValueError) as exc:
            LOGGER.warning("remote_data_update_failed route=%s error=%s", route_name, type(exc).__name__)
            message = "服务器数据更新失败，保留上次结果；稍后自动重试。"
            await asyncio.to_thread(self.cache.failed, key, message, self.clock())
            return (await asyncio.to_thread(self.cache.get, key)
                    or RemoteSnapshot(None, {}, 0, self.clock(), message))

    async def market_json(self, resource, **params):
        """Require a fresh snapshot for research, even when the UI can show stale data."""
        result = await self.snapshot("GET", "/api/v1/binance/market/" + resource,
                                     urlencode(params), b"", "market_" + resource)
        if isinstance(result, UpstreamRejection) and result.status_code == 404:
            raise LookupError(resource)
        if isinstance(result, UpstreamRejection) or result.error or result.content is None:
            raise RemoteDataUnavailable("服务器行情暂不可用")
        return json.loads(result.content)
