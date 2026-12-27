from __future__ import annotations

import asyncio
import hashlib
import json
from collections import Counter
from functools import cache
from typing import Any
from urllib.parse import urlencode

import httpx

from app.infra.market_data.exchange import MarketDataError
from config import settings
from utils.logger import logger

from app.infra.cache import CacheService, optional_cache_aget, optional_cache_aset


class BinanceRateLimited(MarketDataError):
    def __init__(self, status_code: int, retry_after: str):
        super().__init__("币安行情请求被限流，请稍后重试")
        self.status_code = status_code
        self.retry_after = retry_after


@cache
def _binance_tls_context():
    # Reuse HTTPX's normal certificate verification and environment settings
    # across the spot and futures connection pools, including proxy transports.
    return httpx.create_ssl_context()


class BinanceApiSupport:
    def __init__(
        self,
        *,
        base_url: str,
        cache_namespace: str,
        user_agent: str | None = None,
        cache_service: CacheService | None = None,
        reserve_quotes: bool = False,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.cache_namespace = cache_namespace
        self.user_agent = user_agent
        self.cache_service = cache_service
        self.timeout = settings.BINANCE_PUBLIC_TIMEOUT
        self.cache_ttl = settings.BINANCE_PUBLIC_CACHE_TTL
        self.max_retries = settings.BINANCE_PUBLIC_MAX_RETRIES
        self.retry_delay = settings.BINANCE_PUBLIC_RETRY_DELAY
        self._client: httpx.AsyncClient | None = None
        self._quotes: httpx.AsyncClient | None = None
        capacity = max(1, int(settings.BINANCE_PUBLIC_MAX_CONNECTIONS))
        self._reserved = min(4, capacity // 2) if reserve_quotes else 0
        self._capacity = capacity - self._reserved
        self._active: Counter[httpx.AsyncClient] = Counter()
        self._client_lock = asyncio.Lock()
        self._inflight_lock = asyncio.Lock()
        self._inflight: dict[str, asyncio.Task[Any]] = {}

    def _headers(self, extra_headers: dict[str, str] | None = None) -> dict[str, str]:
        headers = {"accept": "application/json"}
        if self.user_agent:
            headers["User-Agent"] = self.user_agent
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _cache_key(self, method: str, path: str, params: dict[str, Any] | None, body: dict[str, Any] | None) -> str:
        raw = json.dumps(
            {
                "base_url": self.base_url,
                "method": method,
                "path": path,
                "params": params or {},
                "body": body or {},
            },
            ensure_ascii=True,
            sort_keys=True,
            separators=(",", ":"),
        )
        digest = hashlib.md5(raw.encode("utf-8")).hexdigest()
        return f"{self.cache_namespace}:{digest}"

    async def _get_client(self, quotes: bool = False) -> httpx.AsyncClient:
        current = self._quotes if quotes else self._client
        if current is not None:
            return current
        async with self._client_lock:
            current = self._quotes if quotes else self._client
            if current is None:
                capacity = self._reserved if quotes else self._capacity
                timeout = min(self.timeout, 8.0) if quotes else self.timeout
                current = httpx.AsyncClient(
                    verify=_binance_tls_context(),
                    timeout=httpx.Timeout(timeout, pool=min(timeout, 2.0)),
                    headers=self._headers(),
                    limits=httpx.Limits(
                        max_connections=capacity,
                        max_keepalive_connections=min(capacity, max(int(settings.BINANCE_PUBLIC_MAX_KEEPALIVE_CONNECTIONS), 1)),
                    ),
                )
                if quotes:
                    self._quotes = current
                else:
                    self._client = current
        return current

    async def _send(self, method: str, path: str, **kwargs) -> httpx.Response:
        quotes = bool(self._reserved) and path.endswith(("/exchangeInfo", "/ticker/24hr", "/premiumIndex"))
        client = await self._get_client(quotes)
        self._active[client] += 1
        try:
            return await client.request(method=method, url=f"{self.base_url}{path}", **kwargs)
        except httpx.PoolTimeout:
            # Interrupted proxy handshakes can leave a pool with no usable
            # slots. Rotate it only once, and let existing requests finish.
            capacity = self._reserved if quotes else self._capacity
            if self._active[client] <= capacity and (self._quotes if quotes else self._client) is client:
                if quotes:
                    self._quotes = None
                else:
                    self._client = None
                logger.warning("Binance %s %s pool timed out, renewing connections", self.cache_namespace,
                               "quotes" if quotes else "data")
            raise
        finally:
            self._active[client] -= 1
            if not self._active[client]:
                del self._active[client]
                if client is not self._client and client is not self._quotes and not client.is_closed:
                    await client.aclose()

    async def _request_json(
        self,
        *,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        ttl: int | None = None,
        extra_headers: dict[str, str] | None = None,
        use_cache: bool = True,
    ) -> Any:
        cache_key = self._cache_key(method, path, params, body)
        if use_cache:
            cached = await optional_cache_aget(self.cache_service, cache_key)
            if cached is not None:
                return cached

            async with self._inflight_lock:
                task = self._inflight.get(cache_key)
                if task is None:
                    task = asyncio.create_task(
                        self._fetch_json(
                            method=method,
                            path=path,
                            params=params,
                            body=body,
                            ttl=ttl,
                            extra_headers=extra_headers,
                            cache_key=cache_key,
                            use_cache=True,
                        )
                    )
                    self._inflight[cache_key] = task
                    task.add_done_callback(
                        lambda completed, key=cache_key: self._on_inflight_done(key, completed)
                    )
            try:
                return await asyncio.shield(task)
            finally:
                if task.done():
                    async with self._inflight_lock:
                        if self._inflight.get(cache_key) is task:
                            self._inflight.pop(cache_key, None)

        return await self._fetch_json(
            method=method,
            path=path,
            params=params,
            body=body,
            ttl=ttl,
            extra_headers=extra_headers,
            cache_key=cache_key,
            use_cache=False,
        )

    def _on_inflight_done(self, cache_key: str, task: asyncio.Task[Any]) -> None:
        if not task.cancelled():
            try:
                task.exception()
            except (asyncio.CancelledError, Exception):
                pass
        try:
            asyncio.get_running_loop().create_task(self._remove_inflight(cache_key, task))
        except RuntimeError:
            pass

    async def _remove_inflight(self, cache_key: str, task: asyncio.Task[Any]) -> None:
        async with self._inflight_lock:
            if self._inflight.get(cache_key) is task:
                self._inflight.pop(cache_key, None)

    async def _fetch_json(
        self,
        *,
        method: str,
        path: str,
        params: dict[str, Any] | None,
        body: dict[str, Any] | None,
        ttl: int | None,
        extra_headers: dict[str, str] | None,
        cache_key: str,
        use_cache: bool,
    ) -> Any:
        last_error: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            try:
                response = await self._send(
                    method, path,
                    params=params,
                    json=body,
                    headers=self._headers(extra_headers),
                )
                response.raise_for_status()
                try:
                    payload = response.json()
                except ValueError as exc:
                    raise MarketDataError("行情接口返回内容无效，请稍后重试") from exc
                if use_cache:
                    await optional_cache_aset(
                        self.cache_service,
                        cache_key,
                        payload,
                        ttl=ttl,
                        default_ttl=self.cache_ttl,
                    )
                return payload
            except httpx.HTTPStatusError as exc:
                last_error = exc
                status_code = exc.response.status_code
                if status_code >= 500 and attempt < self.max_retries:
                    await asyncio.sleep(self.retry_delay * attempt)
                    continue
                logger.warning(f"Binance API request failed: {method} {path} status={status_code}")
                break
            except httpx.RequestError as exc:
                last_error = exc
                if attempt < self.max_retries:
                    if not isinstance(exc, httpx.PoolTimeout):
                        await asyncio.sleep(self.retry_delay * attempt)
                    continue
                logger.warning("Binance API request error: %s %s %s: %s", method, path, type(exc).__name__, exc)
                break
            except MarketDataError as exc:
                last_error = exc
                if attempt < self.max_retries:
                    await asyncio.sleep(self.retry_delay * attempt)
                    continue
                break

        if isinstance(last_error, httpx.HTTPStatusError):
            response = last_error.response
            if response.status_code in (418, 429):
                raise BinanceRateLimited(response.status_code, response.headers.get("Retry-After", "")) from last_error
        if isinstance(last_error, httpx.HTTPError):
            raise MarketDataError("币安行情请求失败，请稍后重试") from last_error
        if last_error is not None:
            raise last_error
        raise RuntimeError(f"Binance API request failed: {method} {path}")

    async def aclose(self) -> None:
        async with self._inflight_lock:
            tasks = list(self._inflight.values())
            self._inflight.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        clients = [client for client in (self._client, self._quotes) if client is not None]
        self._client = self._quotes = None
        await asyncio.gather(*(client.aclose() for client in clients))

    async def get_json(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        ttl: int | None = None,
        extra_headers: dict[str, str] | None = None,
        use_cache: bool = True,
    ) -> Any:
        return await self._request_json(
            method="GET",
            path=path,
            params=params,
            ttl=ttl,
            extra_headers=extra_headers,
            use_cache=use_cache,
        )

    async def post_json(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        ttl: int | None = None,
        extra_headers: dict[str, str] | None = None,
        use_cache: bool = True,
    ) -> Any:
        return await self._request_json(
            method="POST",
            path=path,
            params=params,
            body=body,
            ttl=ttl,
            extra_headers=extra_headers,
            use_cache=use_cache,
        )


def encode_symbol_list(symbols: list[str] | None) -> str | None:
    if not symbols:
        return None
    return json.dumps([str(symbol).upper() for symbol in symbols], separators=(",", ":"))


def compact_query(params: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in params.items()
        if value is not None and value != "" and value != []
    }


def build_query_key(params: dict[str, Any]) -> str:
    return urlencode(compact_query(params), doseq=True)
