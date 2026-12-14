"""Manage live trade channels and repair ordered trade gaps."""

from __future__ import annotations
import asyncio
import time
import json
from collections import OrderedDict
from app.domain.market.ticks import DAY, TICK_COUNTS, TickDataError, TickBarBuilder, natural, stream_trade
from app.infra.market_data.exchange import MarketDataError
from app.services.chart_tick_history import TickHistory


class TickStream:
    def __init__(self, history: TickHistory, bars, websocket):
        self.history, self.bars, self.websocket = history, bars, websocket
        self._streams = {}
        self._closed = False

    async def close(self):
        self._closed = True
        tasks = [entry[0] for entry in self._streams.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._streams.clear()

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
                        self.history.observe(symbol, block)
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
        info = await self.history.symbol(key)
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
                anchor = await self.history.anchor(info.symbol, last.sessionStart, await self.history.latest(info.symbol))
                builder = TickBarBuilder(TICK_COUNTS[timeframe], {last.sessionStart: anchor})
                async for block in self.history.raw_range(info.symbol, int(last.firstTradeId), int(last.lastTradeId)):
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
                            builder.anchors[day] = await self.history.anchor(info.symbol, day, await self.history.latest(info.symbol))
                            identifier = (
                                builder.anchors[day]
                                + (block.first - builder.anchors[day])
                                // TICK_COUNTS[timeframe]
                                * TICK_COUNTS[timeframe]
                                - 1
                            )
                        async for missing in self.history.raw_range(info.symbol, identifier + 1, block.first - 1):
                            consume(missing)
                        consume(block, live=True, observed_at=message["observed_at"])
                        identifier = block.last
                if message is None and time.monotonic() - last_check >= 1:
                    last_check = time.monotonic()
                    latest = await self.history.latest(info.symbol)
                    if latest and latest.last > identifier:
                        if identifier < 0:
                            day = latest.time // DAY * DAY
                            anchor = await self.history.anchor(info.symbol, day, latest)
                            builder.anchors[day] = anchor
                            identifier = (
                                anchor + (latest.first - anchor) // TICK_COUNTS[timeframe] * TICK_COUNTS[timeframe] - 1
                            )
                        async for missing in self.history.raw_range(info.symbol, identifier + 1, latest.last):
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
