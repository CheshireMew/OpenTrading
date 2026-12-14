"""Shared, cursor-based tick history; raw quantities are never split by estimate."""

from __future__ import annotations
from app.services.shared_requests import SharedRequests
import time
from collections import OrderedDict
from app.contracts.chart_ticks import ChartTrades, ChartTickBars, ChartTickBar
from app.domain.market.ticks import DAY, TICK_COUNTS, TickDataError, TickBarBuilder, natural
from app.infra.market_data.exchange import MarketDataError
from app.services.chart_tick_history import TickHistory
from app.services.chart_tick_stream import TickStream


class ChartTickMarket:
    def __init__(self, resolve, client=None, websocket=None):
        self._cache = OrderedDict()
        self._reads = SharedRequests()
        self._closed = False
        self.history = TickHistory(resolve, client, self._shared)
        self.live = TickStream(self.history, self.bars, websocket)
        self.pump = self.live.pump
        self._streams = self.live._streams

    @property
    def resolve(self):
        return self.history.resolve

    @resolve.setter
    def resolve(self, resolver):
        self.history.resolve = resolver

    @property
    def websocket(self):
        return self.live.websocket

    @websocket.setter
    def websocket(self, connect):
        self.live.websocket = connect

    async def _shared(self, key, make):
        if self._closed:
            raise RuntimeError("逐笔行情服务已关闭")
        cached = self._cache.get(key)
        if cached and cached[0] > time.monotonic():
            self._cache.move_to_end(key)
            return cached[1]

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

        return await self._reads.run(key, load)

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
        info = await self.history.symbol(key)

        async def load():
            latest = await self.history.latest(info.symbol)
            upper = (
                min(latest.last, before - 1)
                if latest is not None and before is not None
                else latest.last
                if latest is not None
                else -1
            )
            lower = after + 1 if after is not None else max(0, upper - limit + 1)
            upper = min(upper, lower + limit - 1)
            rows = [row.trade() async for row in self.history.raw_range(info.symbol, lower, upper)] if lower <= upper else []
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
        info = await self.history.symbol(key)
        count = TICK_COUNTS[timeframe]

        async def load():
            latest = await self.history.latest(info.symbol)
            now = int(time.time() * 1000)
            if latest is not None and through is not None and through > latest.last:
                known = await self.history.json(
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
                upper = min(upper, await self.history.first_at(info.symbol, end, latest) - 1)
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
                at = await self.history.one(info.symbol, upper)
                day = at.time // DAY * DAY
                anchor = await self.history.anchor(info.symbol, day, latest)
                upper = min(latest.last, anchor + ((upper - anchor) // count + 1) * count - 1)
                last = await self.history.one(info.symbol, upper)
                if last.time >= day + DAY:
                    upper = min(upper, await self.history.first_at(info.symbol, day + DAY, latest) - 1)
            lower = max(0, upper - (limit + 2) * count + 1)
            first = await self.history.one(info.symbol, lower)
            day = first.time // DAY * DAY
            anchor = await self.history.anchor(info.symbol, day, latest)
            lower = anchor + (lower - anchor) // count * count
            builder = TickBarBuilder(count, {day: anchor})
            try:
                async for block in self.history.blocks(info.symbol, lower, upper, count, builder):
                    builder.add(block)
                last = builder.last
                successor = await self.history.one(info.symbol, upper + 1) if upper < latest.last else None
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
            value = await native_footprints(self.history, request)
            closed = all(
                window.closeTime < int(time.time() * 1000) - 2000 and window.after is None for window in request.windows
            )
            return value, 1800 if closed else 0.25

        return await self._shared(("footprints", request.model_dump_json()), load)

    async def close(self):
        self._closed = True
        await self.live.close()
        await self._reads.close()
        self._cache.clear()
        await self.history.close()
