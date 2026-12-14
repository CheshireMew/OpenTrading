"""Read, rate-limit and index exchange trades for bars and footprints."""

from __future__ import annotations
import asyncio
import time
from app.infra.async_cleanup import AsyncCleanup
from collections import OrderedDict
from app.domain.market.ticks import DAY, TickDataError, individual, aggregate
from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.binance_api import BinanceApiSupport


class TickHistory:
    def __init__(self, resolve, client, shared):
        self._shared = shared
        self.resolve = resolve
        self._owned = client is None
        self.client = client or BinanceApiSupport(
            base_url="https://api.binance.com", cache_namespace="chart:individual-trades"
        )
        self._primary = None
        self._raw = OrderedDict()
        self._anchors = OrderedDict()
        self._stream_raw = OrderedDict()
        self._stream_latest = OrderedDict()
        self._rate_lock = asyncio.Lock()
        self._capacity = asyncio.Semaphore(4)
        self._next_request = 0.0
        self._weight_per_second = 80

    async def symbol(self, key):
        info = await self.resolve(key)
        if info.exchange != "binance" or info.market != "spot":
            raise ValueError("当前只有 Binance 现货提供已接通的真实逐笔成交")
        return info

    async def json(self, path, params):
        key = ("source", path, tuple(sorted(params.items())))

        async def load():
            # Binance currently allows 6000 IP weight/minute. Tick reads share
            # at most 4800, leaving capacity for the established market feeds.
            weight = 4 if path.endswith("aggTrades") else 25
            async with self._rate_lock:
                now = time.monotonic()
                when = max(now, self._next_request)
                self._next_request = when + weight / self._weight_per_second
            if when > now:
                await asyncio.sleep(when - now)
            async with self._capacity:
                try:
                    payload = await self.client.get_json(path, params=params, use_cache=False)
                except Exception as exc:
                    # The data-only host omits old-trade lookup. Keep an
                    # explicitly configured normal/proxy host for other cases.
                    if getattr(
                        getattr(exc, "response", None), "status_code", None
                    ) != 404 or "data-api.binance.vision" not in getattr(self.client, "base_url", ""):
                        raise
                    if self._primary is None:
                        self._primary = BinanceApiSupport(
                            base_url="https://api.binance.com", cache_namespace="chart:individual-trades:primary"
                        )
                    payload = await self._primary.get_json(path, params=params, use_cache=False)
            try:
                rows = (aggregate if path.endswith("aggTrades") else individual)(payload)
            except TickDataError as exc:
                raise MarketDataError(str(exc)) from exc
            if not path.endswith("aggTrades"):
                for row in rows:
                    old = self._raw.get((params["symbol"], row.first))
                    if old is not None and old != row:
                        raise MarketDataError("同一成交 ID 的原始数据发生冲突")
                    self._raw[(params["symbol"], row.first)] = row
                    self._raw.move_to_end((params["symbol"], row.first))
                while len(self._raw) > 10000:
                    self._raw.popitem(last=False)
            immutable = (
                path.endswith("historicalTrades") and "fromId" in params and len(rows) == params.get("limit", 500)
            )
            return rows, 1800 if immutable else 0.25

        return await self._shared(key, load)

    async def latest(self, symbol):
        observed = self._stream_latest.get(symbol)
        if observed and time.monotonic() - observed[1] < 2:
            return observed[0]
        rows = await self.json("/api/v3/historicalTrades", {"symbol": symbol, "limit": 1})
        latest = rows[-1] if rows else None
        return observed[0] if observed and (latest is None or observed[0].last > latest.last) else latest

    async def one(self, symbol, identifier):
        cached = self._raw.get((symbol, identifier)) or self._stream_raw.get((symbol, identifier))
        if cached is not None:
            return cached
        rows = await self.json("/api/v3/historicalTrades", {"symbol": symbol, "fromId": identifier, "limit": 1})
        if not rows or rows[0].first != identifier:
            raise MarketDataError(f"缺少成交 ID {identifier} 的原始数据")
        return rows[0]

    async def first_at(self, symbol, at, latest):
        if at > latest.time:
            return latest.last + 1
        groups = await self.json("/api/v3/aggTrades", {"symbol": symbol, "startTime": at, "limit": 1})
        if groups:
            hint = groups[0].first
            current = await self.one(symbol, hint)
            previous = await self.one(symbol, hint - 1) if hint else None
            if current.time >= at and (previous is None or previous.time < at):
                return hint
        # Verify an aggregate hint against actual individual timestamps; a
        # future API grouping change must not silently shift a session start.
        low, high = 0, latest.last + 1
        while low < high:
            middle = (low + high) // 2
            row = await self.one(symbol, middle)
            if row.time < at:
                low = middle + 1
            else:
                high = middle
        return low

    async def anchor(self, symbol, day, latest):
        key = (symbol, day)
        if key in self._anchors:
            self._anchors.move_to_end(key)
            return self._anchors[key]

        async def load():
            first = await self.first_at(symbol, day, latest)
            row = await self.one(symbol, first)
            if row.time // DAY * DAY != day:
                raise MarketDataError("未找到逐笔交易日的首笔成交")
            self._anchors[key] = first
            while len(self._anchors) > 1024:
                self._anchors.popitem(last=False)
            return first, 1800

        return await self._shared(("anchor", symbol, day), load)

    async def raw_range(self, symbol, lower, upper, *, for_bars=False):
        cursor = lower
        while cursor <= upper:
            known = self._raw.get((symbol, cursor)) or (self._stream_raw.get((symbol, cursor)) if for_bars else None)
            if known is not None:
                yield known
                cursor += 1
                continue
            rows = await self.json(
                "/api/v3/historicalTrades", {"symbol": symbol, "fromId": cursor, "limit": min(1000, upper - cursor + 1)}
            )
            if not rows or rows[0].first != cursor:
                raise MarketDataError("逐笔历史有缺口，未补齐前不能生成计数柱")
            for row in rows:
                if row.first > upper:
                    break
                yield row
                cursor = row.last + 1

    async def blocks(self, symbol, lower, upper, count, builder):
        if upper - lower < 10000 and all(
            (symbol, identifier) in self._raw or (symbol, identifier) in self._stream_raw
            for identifier in range(lower, upper + 1)
        ):
            async for row in self.raw_range(symbol, lower, upper, for_bars=True):
                yield row
            return
        if count < 1000:
            async for row in self.raw_range(symbol, lower, upper, for_bars=True):
                yield row
            return
        first = await self.one(symbol, lower)
        params = {"symbol": symbol, "startTime": first.time, "limit": 1000}
        expected = lower
        previous_aggregate = None
        while expected <= upper:
            groups = await self.json("/api/v3/aggTrades", params)
            if not groups:
                raise MarketDataError("聚合成交未覆盖所需的真实逐笔范围")
            for block in groups:
                if previous_aggregate is not None and block.aggregate_id != previous_aggregate + 1:
                    raise MarketDataError("聚合成交分页有缺口或没有前进")
                previous_aggregate = block.aggregate_id
                if block.last < expected:
                    continue
                if block.first > expected:
                    raise MarketDataError("聚合成交缺少真实成交 ID")
                end = min(upper, block.last)
                day = block.time // DAY * DAY
                anchor = builder.anchors.get(day, block.first)
                whole = (
                    block.first == expected
                    and block.last == end
                    and (block.first - anchor) // count == (block.last - anchor) // count
                )
                if whole:
                    yield block
                else:
                    async for row in self.raw_range(symbol, expected, end, for_bars=True):
                        if row.price != block.price or row.buyer_maker != block.buyer_maker:
                            raise MarketDataError("聚合成交与原始成交的价格或方向不一致")
                        yield row
                expected = end + 1
                if expected > upper:
                    return
            params = {"symbol": symbol, "fromId": groups[-1].aggregate_id + 1, "limit": 1000}

    def cached(self, symbol, identifier):
        return (symbol, identifier) in self._raw or (symbol, identifier) in self._stream_raw

    def observe(self, symbol, block):
        self._stream_latest[symbol] = (block, time.monotonic())
        self._stream_latest.move_to_end(symbol)
        self._stream_raw[(symbol, block.first)] = block
        self._stream_raw.move_to_end((symbol, block.first))
        while len(self._stream_latest) > 128:
            self._stream_latest.popitem(last=False)
        while len(self._stream_raw) > 10000:
            self._stream_raw.popitem(last=False)

    async def close(self):
        self._raw.clear()
        self._anchors.clear()
        self._stream_raw.clear()
        self._stream_latest.clear()
        if not hasattr(self, "_cleanup"):
            actions = []
            if self._owned:
                actions.append(("ticks.client", self.client.aclose))
            if self._primary is not None:
                actions.append(("ticks.primary", self._primary.aclose))
            self._cleanup = AsyncCleanup(actions)
        await self._cleanup.close()
