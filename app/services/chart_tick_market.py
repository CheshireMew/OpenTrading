"""Shared, cursor-based tick history; raw quantities are never split by estimate."""

from __future__ import annotations
import asyncio
import time
import json
from app.infra.async_cleanup import AsyncCleanup
from collections import OrderedDict
from app.contracts.chart_ticks import ChartTrades, ChartTickBars, ChartTickBar
from app.domain.market.ticks import (
    DAY,
    TICK_COUNTS,
    TickDataError,
    TickBarBuilder,
    individual,
    aggregate,
    natural,
    stream_trade,
)
from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.binance_api import BinanceApiSupport


class ChartTickMarket:
    def __init__(self, resolve, client=None, websocket=None):
        self.resolve = resolve
        self._owned = client is None
        self.client = client or BinanceApiSupport(
            base_url="https://api.binance.com", cache_namespace="chart:individual-trades"
        )
        self._primary = None
        self.websocket = websocket
        self._streams = {}
        self._cache = OrderedDict()
        self._raw = OrderedDict()
        self._anchors = OrderedDict()
        self._stream_raw = OrderedDict()
        self._stream_latest = OrderedDict()
        self._requests = {}
        self._waiters = {}
        self._closed = False
        self._rate_lock = asyncio.Lock()
        self._capacity = asyncio.Semaphore(4)
        self._next_request = 0.0
        self._weight_per_second = 80

    async def _symbol(self, key):
        info = await self.resolve(key)
        if info.exchange != "binance" or info.market != "spot":
            raise ValueError("当前只有 Binance 现货提供已接通的真实逐笔成交")
        return info

    async def _shared(self, key, make):
        if self._closed:
            raise RuntimeError("逐笔行情服务已关闭")
        cached = self._cache.get(key)
        if cached and cached[0] > time.monotonic():
            self._cache.move_to_end(key)
            return cached[1]
        task = self._requests.get(key)
        if task is None:

            async def load():
                value, ttl = await make()
                footprints = getattr(value, "footprints", None)
                units = (
                    sum(len(item.rows) for item in footprints)
                    if footprints is not None
                    else len(value)
                    if isinstance(value, list)
                    else len(getattr(value, "bars", getattr(value, "trades", [])))
                )
                if not self._closed:
                    self._cache[key] = (time.monotonic() + ttl, value, units)
                    self._cache.move_to_end(key)
                    total = sum(row[2] for row in self._cache.values())
                    while len(self._cache) > 128 or total > 40000:
                        _, removed = self._cache.popitem(last=False)
                        total -= removed[2]
                return value

            task = self._requests[key] = asyncio.create_task(load())

            def finished(completed):
                if self._requests.get(key) is completed:
                    self._requests.pop(key, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(finished)
        self._waiters[key] = self._waiters.get(key, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self._waiters[key] - 1
            if remaining:
                self._waiters[key] = remaining
            else:
                self._waiters.pop(key, None)
                if not task.done():
                    task.cancel()
                    if self._requests.get(key) is task:
                        self._requests.pop(key, None)

    async def _json(self, path, params):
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

    async def _latest(self, symbol):
        observed = self._stream_latest.get(symbol)
        if observed and time.monotonic() - observed[1] < 2:
            return observed[0]
        rows = await self._json("/api/v3/historicalTrades", {"symbol": symbol, "limit": 1})
        latest = rows[-1] if rows else None
        return observed[0] if observed and (latest is None or observed[0].last > latest.last) else latest

    async def _one(self, symbol, identifier):
        cached = self._raw.get((symbol, identifier)) or self._stream_raw.get((symbol, identifier))
        if cached is not None:
            return cached
        rows = await self._json("/api/v3/historicalTrades", {"symbol": symbol, "fromId": identifier, "limit": 1})
        if not rows or rows[0].first != identifier:
            raise MarketDataError(f"缺少成交 ID {identifier} 的原始数据")
        return rows[0]

    async def _first_at(self, symbol, at, latest):
        if at > latest.time:
            return latest.last + 1
        groups = await self._json("/api/v3/aggTrades", {"symbol": symbol, "startTime": at, "limit": 1})
        if groups:
            hint = groups[0].first
            current = await self._one(symbol, hint)
            previous = await self._one(symbol, hint - 1) if hint else None
            if current.time >= at and (previous is None or previous.time < at):
                return hint
        # Verify an aggregate hint against actual individual timestamps; a
        # future API grouping change must not silently shift a session start.
        low, high = 0, latest.last + 1
        while low < high:
            middle = (low + high) // 2
            row = await self._one(symbol, middle)
            if row.time < at:
                low = middle + 1
            else:
                high = middle
        return low

    async def _anchor(self, symbol, day, latest):
        key = (symbol, day)
        if key in self._anchors:
            self._anchors.move_to_end(key)
            return self._anchors[key]

        async def load():
            first = await self._first_at(symbol, day, latest)
            row = await self._one(symbol, first)
            if row.time // DAY * DAY != day:
                raise MarketDataError("未找到逐笔交易日的首笔成交")
            self._anchors[key] = first
            while len(self._anchors) > 1024:
                self._anchors.popitem(last=False)
            return first, 1800

        return await self._shared(("anchor", symbol, day), load)

    async def _raw_range(self, symbol, lower, upper, *, for_bars=False):
        cursor = lower
        while cursor <= upper:
            known = self._raw.get((symbol, cursor)) or (self._stream_raw.get((symbol, cursor)) if for_bars else None)
            if known is not None:
                yield known
                cursor += 1
                continue
            rows = await self._json(
                "/api/v3/historicalTrades", {"symbol": symbol, "fromId": cursor, "limit": min(1000, upper - cursor + 1)}
            )
            if not rows or rows[0].first != cursor:
                raise MarketDataError("逐笔历史有缺口，未补齐前不能生成计数柱")
            for row in rows:
                if row.first > upper:
                    break
                yield row
                cursor = row.last + 1

    async def _blocks(self, symbol, lower, upper, count, builder):
        if upper - lower < 10000 and all(
            (symbol, identifier) in self._raw or (symbol, identifier) in self._stream_raw
            for identifier in range(lower, upper + 1)
        ):
            async for row in self._raw_range(symbol, lower, upper, for_bars=True):
                yield row
            return
        if count < 1000:
            async for row in self._raw_range(symbol, lower, upper, for_bars=True):
                yield row
            return
        first = await self._one(symbol, lower)
        params = {"symbol": symbol, "startTime": first.time, "limit": 1000}
        expected = lower
        previous_aggregate = None
        while expected <= upper:
            groups = await self._json("/api/v3/aggTrades", params)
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
                    async for row in self._raw_range(symbol, expected, end, for_bars=True):
                        if row.price != block.price or row.buyer_maker != block.buyer_maker:
                            raise MarketDataError("聚合成交与原始成交的价格或方向不一致")
                        yield row
                expected = end + 1
                if expected > upper:
                    return
            params = {"symbol": symbol, "fromId": groups[-1].aggregate_id + 1, "limit": 1000}

    @staticmethod
    def _cursor(value):
        if value is None:
            return None
        try:
            return natural(value, "分页游标")
        except TickDataError as exc:
            raise ValueError(str(exc)) from exc

    async def trades(self, key, *, limit=1000, before=None, after=None):
        if not 1 <= limit <= 1000 or before is not None and after is not None:
            raise ValueError("逐笔分页参数无效")
        before, after = self._cursor(before), self._cursor(after)
        info = await self._symbol(key)

        async def load():
            latest = await self._latest(info.symbol)
            upper = (
                min(latest.last, before - 1)
                if latest is not None and before is not None
                else latest.last
                if latest is not None
                else -1
            )
            lower = after + 1 if after is not None else max(0, upper - limit + 1)
            upper = min(upper, lower + limit - 1)
            rows = [row.trade() async for row in self._raw_range(info.symbol, lower, upper)] if lower <= upper else []
            result = ChartTrades(
                symbol=info,
                trades=rows,
                observed_at=int(time.time() * 1000),
                next_before=rows[0]["id"] if rows and int(rows[0]["id"]) else None,
                next_after=rows[-1]["id"] if rows else str(after) if after is not None else None,
                history_exhausted=bool(rows and rows[0]["id"] == "0") or before == 0 or latest is None,
            )
            return result, 1800 if before is not None and latest is not None and before <= latest.last + 1 else 0.25

        return await self._shared(("trades", info.id, limit, before, after), load)

    async def bars(self, key, timeframe, *, limit=1000, before=None, end=None, through=None, boundary="closed"):
        if timeframe not in TICK_COUNTS or not 1 <= limit <= 1000:
            raise ValueError("只支持 1、10、100、1000 笔周期，每页最多 1000 根")
        if sum(value is not None for value in (before, end, through)) > 1:
            raise ValueError("逐笔历史只能指定一个成交游标或时间边界")
        if boundary not in {"closed", "asof", "containing"}:
            raise ValueError("逐笔边界模式无效")
        before, through = self._cursor(before), self._cursor(through)
        if end is not None and (isinstance(end, bool) or not isinstance(end, int) or end < 0):
            raise ValueError("逐笔历史时间无效")
        info = await self._symbol(key)
        count = TICK_COUNTS[timeframe]

        async def load():
            latest = await self._latest(info.symbol)
            now = int(time.time() * 1000)
            if latest is not None and through is not None and through > latest.last:
                known = await self._json(
                    "/api/v3/historicalTrades", {"symbol": info.symbol, "fromId": through, "limit": 1}
                )
                if known and known[0].first == through:
                    latest = known[0]
            if latest is None or before == 0:
                return ChartTickBars(
                    symbol=info,
                    timeframe=timeframe,
                    bars=[],
                    source="binance:individual-trades",
                    observed_at=now,
                    history_exhausted=True,
                ), 0.25
            upper = min(latest.last, before - 1) if before is not None else latest.last
            if through is not None:
                upper = min(upper, through)
            if end is not None:
                upper = min(upper, await self._first_at(info.symbol, end, latest) - 1)
            if upper < 0:
                return ChartTickBars(
                    symbol=info,
                    timeframe=timeframe,
                    bars=[],
                    source="binance:individual-trades",
                    observed_at=now,
                    history_exhausted=True,
                ), 1800
            if boundary == "containing":
                at = await self._one(info.symbol, upper)
                day = at.time // DAY * DAY
                anchor = await self._anchor(info.symbol, day, latest)
                upper = min(latest.last, anchor + ((upper - anchor) // count + 1) * count - 1)
                last = await self._one(info.symbol, upper)
                if last.time >= day + DAY:
                    upper = min(upper, await self._first_at(info.symbol, day + DAY, latest) - 1)
            lower = max(0, upper - (limit + 2) * count + 1)
            first = await self._one(info.symbol, lower)
            day = first.time // DAY * DAY
            anchor = await self._anchor(info.symbol, day, latest)
            lower = anchor + (lower - anchor) // count * count
            builder = TickBarBuilder(count, {day: anchor})
            try:
                async for block in self._blocks(info.symbol, lower, upper, count, builder):
                    builder.add(block)
                last = builder.last
                successor = await self._one(info.symbol, upper + 1) if upper < latest.last else None
                session_end = bool(
                    last
                    and (
                        successor
                        and successor.time // DAY != last.time // DAY
                        or upper == latest.last
                        and now >= last.time // DAY * DAY + DAY
                    )
                )
                if boundary == "asof" and last and (through is not None or before is not None or end is not None):
                    # An ID cutoff cannot learn that no further trades occurred
                    # later that day. A clock cutoff can confirm its session end.
                    session_end = end is not None and end >= last.time // DAY * DAY + DAY
                bars = [
                    ChartTickBar.model_validate(bar)
                    for bar in builder.result(
                        session_end=session_end, include_forming=boundary == "asof" or upper == latest.last
                    )
                ]
            except TickDataError as exc:
                raise MarketDataError(str(exc)) from exc
            bars = bars[-limit:]
            result = ChartTickBars(
                symbol=info,
                timeframe=timeframe,
                bars=bars,
                source="binance:individual-and-aggregate-trades" if count == 1000 else "binance:individual-trades",
                observed_at=int(time.time() * 1000),
                next_before=bars[0].firstTradeId if bars and bars[0].firstTradeId != "0" else None,
                next_after=bars[-1].lastTradeId if bars else None,
                history_exhausted=bool(bars and bars[0].firstTradeId == "0"),
            )
            return result, 1800 if upper < latest.last else 0.25

        return await self._shared(("bars", info.id, timeframe, limit, before, end, through, boundary), load)

    async def footprints(self, request):
        from app.services.chart_footprint import native_footprints

        async def load():
            value = await native_footprints(self, request)
            closed = all(
                window.closeTime < int(time.time() * 1000) - 2000 and window.after is None for window in request.windows
            )
            return value, 1800 if closed else 0.25

        return await self._shared(("footprints", request.model_dump_json()), load)

    def _subscribe(self, symbol, queue):
        entry = self._streams.get(symbol)
        if entry is None:
            listeners = set()
            task = asyncio.create_task(self._stream(symbol, listeners), name="chart-trades:" + symbol)
            entry = self._streams[symbol] = (task, listeners)
        entry[1].add(queue)

    async def _unsubscribe(self, symbol, queue):
        entry = self._streams.get(symbol)
        if entry is None:
            return
        entry[1].discard(queue)
        if not entry[1]:
            self._streams.pop(symbol, None)
            entry[0].cancel()
            await asyncio.gather(entry[0], return_exceptions=True)

    async def _stream(self, symbol, listeners):
        if self.websocket is None:
            raise RuntimeError("逐笔实时连接尚未配置")

        def send(message):
            for queue in tuple(listeners):
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait(message)

        previous = None
        while not self._closed:
            try:
                send({"type": "status", "status": "connecting"})
                async with self.websocket(f"wss://stream.binance.com:9443/ws/{symbol.lower()}@trade") as stream:
                    send({"type": "status", "status": "live"})
                    while True:
                        payload = json.loads(await stream.recv())
                        payload = payload.get("data", payload)
                        block = stream_trade(payload)
                        if previous and block.first <= previous.first:
                            if block.first == previous.first and block != previous:
                                raise MarketDataError("实时成交 ID 的价格或数量发生冲突")
                            continue
                        observed = natural(payload.get("E", block.time), "接收时间")
                        self._stream_latest[symbol] = (block, time.monotonic())
                        self._stream_latest.move_to_end(symbol)
                        self._stream_raw[(symbol, block.first)] = block
                        self._stream_raw.move_to_end((symbol, block.first))
                        while len(self._stream_latest) > 128:
                            self._stream_latest.popitem(last=False)
                        while len(self._stream_raw) > 10000:
                            self._stream_raw.popitem(last=False)
                        send({"type": "trade", "trade": block, "observed_at": observed})
                        previous = block
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                send({"type": "status", "status": "polling", "error": str(exc)})
                await asyncio.sleep(2)

    async def pump(self, key, timeframe, emit):
        if timeframe not in TICK_COUNTS:
            raise ValueError("不支持该逐笔周期")
        info = await self._symbol(key)
        queue = asyncio.Queue(maxsize=2000)
        self._subscribe(info.symbol, queue)
        pending = OrderedDict()
        published = OrderedDict()
        last_flush = time.monotonic()
        last_check = 0.0

        def flush():
            nonlocal last_flush
            for item in pending.values():
                bar = item["bar"]
                signature = (bar["lastTradeId"], bar["closed"])
                if published.get(bar["key"]) == signature:
                    continue
                emit("bar", **item)
                published[bar["key"]] = signature
                published.move_to_end(bar["key"])
            while len(published) > 2000:
                published.popitem(last=False)
            pending.clear()
            last_flush = time.monotonic()

        def consume(block, *, live=False, observed_at=None):
            builder.add(block)
            for bar in builder.updates():
                if int(bar["lastTradeId"]) == block.last:
                    pending[bar["key"]] = {
                        "bar": bar,
                        "live": live,
                        "observed_at": observed_at if observed_at is not None else block.time,
                    }
                elif bar["key"] in pending:
                    pending[bar["key"]]["bar"] = bar
                else:
                    pending[bar["key"]] = {"bar": bar, "live": False, "observed_at": bar["closeTime"]}
            if time.monotonic() - last_flush >= 0.05:
                flush()

        try:
            initial = await self.bars(key, timeframe, limit=2)
            for bar in initial.bars:
                emit("bar", bar=bar.model_dump(), live=False, observed_at=initial.observed_at)
            if initial.bars:
                last = initial.bars[-1]
                anchor = await self._anchor(info.symbol, last.sessionStart, await self._latest(info.symbol))
                builder = TickBarBuilder(TICK_COUNTS[timeframe], {last.sessionStart: anchor})
                async for block in self._raw_range(info.symbol, int(last.firstTradeId), int(last.lastTradeId)):
                    builder.add(block)
                builder.updates()
                identifier = int(last.lastTradeId)
            else:
                builder = TickBarBuilder(TICK_COUNTS[timeframe], {})
                identifier = -1
            while True:
                try:
                    message = await asyncio.wait_for(queue.get(), timeout=0.05)
                except TimeoutError:
                    message = None
                if message and message["type"] == "status":
                    emit(
                        "status",
                        status=message["status"],
                        **({"error": message["error"]} if message.get("error") else {}),
                    )
                if message and message["type"] == "trade":
                    block = message["trade"]
                    if block.first > identifier:
                        if identifier < 0:
                            day = block.time // DAY * DAY
                            builder.anchors[day] = await self._anchor(info.symbol, day, await self._latest(info.symbol))
                            identifier = (
                                builder.anchors[day]
                                + (block.first - builder.anchors[day])
                                // TICK_COUNTS[timeframe]
                                * TICK_COUNTS[timeframe]
                                - 1
                            )
                        async for missing in self._raw_range(info.symbol, identifier + 1, block.first - 1):
                            consume(missing)
                        consume(block, live=True, observed_at=message["observed_at"])
                        identifier = block.last
                if message is None and time.monotonic() - last_check >= 1:
                    last_check = time.monotonic()
                    latest = await self._latest(info.symbol)
                    if latest and latest.last > identifier:
                        if identifier < 0:
                            day = latest.time // DAY * DAY
                            anchor = await self._anchor(info.symbol, day, latest)
                            builder.anchors[day] = anchor
                            identifier = (
                                anchor + (latest.first - anchor) // TICK_COUNTS[timeframe] * TICK_COUNTS[timeframe] - 1
                            )
                        async for missing in self._raw_range(info.symbol, identifier + 1, latest.last):
                            # REST repair can contain trades already known to a
                            # different reader. Only a native stream event is live.
                            consume(missing, live=False, observed_at=missing.time)
                        identifier = latest.last
                    elif latest and builder.last and int(time.time() * 1000) >= builder.last.time // DAY * DAY + DAY:
                        bar = builder.snapshot(session_end=True)
                        if bar is not None:
                            pending[bar["key"]] = {"bar": bar, "live": False, "observed_at": latest.time}
                if time.monotonic() - last_flush >= 0.05:
                    flush()
        except TickDataError as exc:
            raise MarketDataError(str(exc)) from exc
        finally:
            await self._unsubscribe(info.symbol, queue)

    async def close(self):
        self._closed = True
        tasks = list(self._requests.values()) + [entry[0] for entry in self._streams.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._requests.clear()
        self._cache.clear()
        self._raw.clear()
        self._anchors.clear()
        self._streams.clear()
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
