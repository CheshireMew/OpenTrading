"""Stream exact price/side groups; never divide a group's quantity by trade count."""

from bisect import bisect_right
from decimal import Decimal, ROUND_FLOOR
from types import SimpleNamespace
import time
from app.contracts.chart_footprint import ChartFootprints, NativeFootprint, FootprintLevel, FootprintSession
from app.infra.market_data.exchange import MarketDataError


async def footprint_blocks(market, symbol, lower, upper, boundaries):
    if upper - lower < 10000 and all(
        (symbol, identifier) in market._raw or (symbol, identifier) in market._stream_raw
        for identifier in range(lower, upper + 1)
    ):
        async for block in market._raw_range(symbol, lower, upper, for_bars=True):
            yield block
        return
    first = await market._one(symbol, lower)
    expected = lower
    previous = None
    params = {"symbol": symbol, "startTime": first.time, "limit": 1000}
    while expected <= upper:
        groups = await market._json("/api/v3/aggTrades", params)
        if not groups:
            raise MarketDataError("足迹缺少实际成交，不能生成完整价位分布")
        for block in groups:
            if previous is not None and block.aggregate_id != previous + 1:
                raise MarketDataError("足迹成交分页有缺口或没有前进")
            previous = block.aggregate_id
            if block.last < expected:
                continue
            if block.first > expected:
                raise MarketDataError("足迹缺少实际成交 ID")
            last = min(block.last, upper)
            # A group crossing a candle/ID cutoff has no per-trade quantities.
            # Read the actual constituent trades at just these boundaries.
            whole = (
                block.first == expected
                and block.last == last
                and bisect_right(boundaries, block.first) == bisect_right(boundaries, block.last)
            )
            if whole:
                yield block
            else:
                async for row in market._raw_range(symbol, expected, last, for_bars=True):
                    if row.price != block.price or row.buyer_maker != block.buyer_maker:
                        raise MarketDataError("足迹聚合成交与原始价格或方向不一致")
                    yield row
            expected = last + 1
            if expected > upper:
                return
        params = {"symbol": symbol, "fromId": groups[-1].aggregate_id + 1, "limit": 1000}


async def native_footprints(market, request):
    info = await market._symbol(request.symbol)
    tick = Decimal(str(info.metadata.get("mintick", 0)))
    if not tick.is_finite() or tick <= 0:
        raise ValueError("足迹需要真实的最小报价跳动")
    step = tick * request.ticks_per_row
    now = int(time.time() * 1000)
    cutoff = min(now, request.cutoff if request.cutoff is not None else now)
    latest = await market._latest(info.symbol)
    if (
        latest is not None
        and request.windows[-1].lastTradeId is not None
        and int(request.windows[-1].lastTradeId) > latest.last
    ):
        latest = await market._one(info.symbol, int(request.windows[-1].lastTradeId))
    windows = []
    total_rows = 0

    def state(window, lower, upper, session=None):
        return {
            "window": window,
            "lower": lower,
            "upper": upper,
            "rows": {},
            "buy": Decimal(0),
            "sell": Decimal(0),
            "delta": Decimal(0),
            "min": Decimal(0),
            "max": Decimal(0),
            "count": 0,
            "first": None,
            "last": None,
            "session": session,
        }

    sessions = set()
    for window in request.windows:
        end = min(window.closeTime, cutoff)
        if latest is None:
            lower, upper = 0, -1
        elif window.firstTradeId is not None:
            lower, upper = int(window.firstTradeId), min(int(window.lastTradeId), latest.last)
            if (await market._one(info.symbol, lower)).time > cutoff:
                upper = lower - 1
            elif upper >= lower and (await market._one(info.symbol, upper)).time > cutoff:
                upper = await market._first_at(info.symbol, cutoff + 1, latest) - 1
        else:
            lower = await market._first_at(info.symbol, window.time, latest)
            upper = await market._first_at(info.symbol, end, latest) - 1 if end > window.time else lower - 1
        if request.include_session:
            day = window.time // 86400000 * 86400000
            if day not in sessions:
                first = await market._first_at(info.symbol, day, latest) if latest else 0
                prefix = SimpleNamespace(time=day, closeTime=window.time, key=window.key, after=None)
                windows.append(state(prefix, first, lower - 1, day))
                sessions.add(day)
        if window.after is not None:
            lower = max(lower, int(window.after) + 1)
        windows.append(state(window, lower, upper))
    available = sorted((item for item in windows if item["lower"] <= item["upper"]), key=lambda item: item["lower"])
    floor = max(0, available[-1]["upper"] - request.max_ticks + 1) if available else 0
    if available:
        boundaries = sorted({item["upper"] + 1 for item in available} | {item["lower"] for item in available})
        index = 0
        async for block in footprint_blocks(
            market, info.symbol, max(floor, available[0]["lower"]), available[-1]["upper"], boundaries
        ):
            while index < len(available) and block.first > available[index]["upper"]:
                index += 1
            if index >= len(available):
                break
            item = available[index]
            if block.first < item["lower"]:
                continue
            if block.last > item["upper"]:
                raise MarketDataError("足迹成交跨越柱边界")
            if item["session"] is None:
                slot = int((block.price / step).to_integral_value(rounding=ROUND_FLOOR))
                row = item["rows"].get(slot)
                if row is None:
                    if len(item["rows"]) >= 4096 or total_rows >= 40000:
                        raise ValueError("足迹价位过多，请增大每行最小跳动数或减少可见柱")
                    row = item["rows"][slot] = [Decimal(0), Decimal(0), 0]
                    total_rows += 1
                side = 1 if block.buyer_maker else 0
                row[side] += block.quantity
                row[2] += block.count
            item["sell" if block.buyer_maker else "buy"] += block.quantity
            item["delta"] += -block.quantity if block.buyer_maker else block.quantity
            item["min"] = min(item["min"], item["delta"])
            item["max"] = max(item["max"], item["delta"])
            item["count"] += block.count
            item["first"] = item["first"] if item["first"] is not None else block.first
            item["last"] = block.last
    result = []
    session_results = []
    for item in windows:
        window = item["window"]
        complete = item["lower"] >= floor or item["lower"] > item["upper"]
        if item["session"] is not None:
            session_results.append(
                FootprintSession(
                    sessionStart=item["session"],
                    beforeKey=window.key,
                    beforeTime=window.closeTime,
                    throughTradeId=str(item["upper"]) if item["upper"] >= 0 else None,
                    buyVolume=float(item["buy"]),
                    sellVolume=float(item["sell"]),
                    complete=complete,
                )
            )
            continue
        result.append(
            NativeFootprint(
                key=window.key,
                time=window.time,
                closeTime=window.closeTime,
                rowSize=float(step),
                rows=[
                    FootprintLevel(
                        price=float(step * slot), buyVolume=float(row[0]), sellVolume=float(row[1]), tradeCount=row[2]
                    )
                    for slot, row in sorted(item["rows"].items())
                ],
                firstTradeId=str(item["first"]) if item["first"] is not None else None,
                lastTradeId=str(item["last"]) if item["last"] is not None else window.after,
                after=window.after,
                tradeCount=item["count"],
                buyVolume=float(item["buy"]),
                sellVolume=float(item["sell"]),
                minDelta=float(item["min"]),
                maxDelta=float(item["max"]),
                complete=complete,
            )
        )
    return ChartFootprints(symbol=info, observed_at=now, footprints=result, sessions=session_results)
