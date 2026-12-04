"""Exact count bars. No interpolation of prices, timestamps or trade quantities."""

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import math

DAY = 86400000
TICK_COUNTS = {"1T": 1, "10T": 10, "100T": 100, "1000T": 1000}


class TickDataError(ValueError):
    """The venue evidence is incomplete or inconsistent; never synthesize it."""


def natural(value, label):
    if isinstance(value, bool) or not isinstance(value, (str, int)) or not str(value).isdigit():
        raise TickDataError(f"逐笔行情的{label}无效")
    result = int(value)
    if result < 0 or result > 9223372036854775807:
        raise TickDataError(f"逐笔行情的{label}无效")
    return result


def positive(value, label, *, zero=False):
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise TickDataError(f"逐笔行情的{label}无效") from exc
    if not result.is_finite() or not math.isfinite(float(result)) or result < 0 or not zero and float(result) <= 0:
        raise TickDataError(f"逐笔行情的{label}无效")
    return result


@dataclass(frozen=True, slots=True)
class TradeBlock:
    first: int
    last: int
    time: int
    price: Decimal
    quantity: Decimal
    buyer_maker: bool
    quote: Decimal | None = None
    aggregate_id: int | None = None

    @property
    def count(self):
        return self.last - self.first + 1

    def trade(self):
        if self.count != 1 or self.quote is None:
            raise ValueError("聚合成交不能作为独立逐笔返回")
        return dict(
            id=str(self.first),
            time=self.time,
            price=float(self.price),
            quantity=float(self.quantity),
            quoteQuantity=float(self.quote),
            buyerMaker=self.buyer_maker,
        )


def individual(payload):
    if not isinstance(payload, list):
        raise TickDataError("逐笔成交返回格式无效")
    result = []
    for row in payload:
        try:
            identifier = natural(row["id"], "成交 ID")
            at = natural(row["time"], "时间")
            if not isinstance(row["isBuyerMaker"], bool):
                raise TickDataError("逐笔行情的买卖方向无效")
            trade = TradeBlock(
                identifier,
                identifier,
                at,
                positive(row["price"], "价格"),
                positive(row["qty"], "数量"),
                row["isBuyerMaker"],
                positive(row["quoteQty"], "成交金额", zero=True),
            )
        except (KeyError, TypeError) as exc:
            raise TickDataError("逐笔成交缺少必要字段") from exc
        if result and (trade.first != result[-1].last + 1 or trade.time < result[-1].time):
            raise TickDataError("逐笔成交有缺口、重复或顺序错误")
        result.append(trade)
    return result


def aggregate(payload):
    if not isinstance(payload, list):
        raise TickDataError("聚合成交返回格式无效")
    result = []
    for row in payload:
        try:
            first, last, at, identifier = (
                natural(row[key], label)
                for key, label in [("f", "首笔 ID"), ("l", "末笔 ID"), ("T", "时间"), ("a", "聚合 ID")]
            )
            if last < first or not isinstance(row["m"], bool):
                raise TickDataError("聚合成交的范围或方向无效")
            block = TradeBlock(
                first,
                last,
                at,
                positive(row["p"], "价格"),
                positive(row["q"], "数量"),
                row["m"],
                aggregate_id=identifier,
            )
        except (KeyError, TypeError) as exc:
            raise TickDataError("聚合成交缺少必要字段") from exc
        if result and (
            block.first != result[-1].last + 1
            or block.time < result[-1].time
            or identifier != result[-1].aggregate_id + 1
        ):
            raise TickDataError("聚合成交有缺口、重复或顺序错误")
        result.append(block)
    return result


def stream_trade(row):
    try:
        identifier, at = natural(row["t"], "成交 ID"), natural(row["T"], "时间")
        if not isinstance(row["m"], bool):
            raise TickDataError("逐笔行情的买卖方向无效")
        return TradeBlock(identifier, identifier, at, positive(row["p"], "价格"), positive(row["q"], "数量"), row["m"])
    except (KeyError, TypeError) as exc:
        raise TickDataError("逐笔实时成交缺少必要字段") from exc


class TickBarBuilder:
    def __init__(self, count, anchors):
        if count not in TICK_COUNTS.values():
            raise ValueError("只支持 1、10、100、1000 笔周期")
        self.count, self.anchors = count, dict(anchors)
        self.bars = []
        self.current = None
        self.last = None

    def add(self, block):
        if self.last and (block.first != self.last.last + 1 or block.time < self.last.time):
            raise TickDataError("逐笔成交有缺口或顺序错误")
        day = block.time // DAY * DAY
        if day not in self.anchors:
            if not self.last or self.last.time // DAY == block.time // DAY:
                raise TickDataError("未核实逐笔交易日的起点")
            self.anchors[day] = block.first
        anchor = self.anchors[day]
        if block.first < anchor:
            raise TickDataError("逐笔成交早于交易日起点")
        slot = (block.first - anchor) // self.count
        first = anchor + slot * self.count
        if (block.last - anchor) // self.count != slot:
            raise TickDataError("聚合成交跨越计数边界，必须读取原始数量")
        current = self.current
        if current is None or current["day"] != day or current["first"] != first:
            if block.first != first:
                raise TickDataError("逐笔柱的起始成交不完整")
            if current:
                self._finish(session_end=current["day"] != day)
            current = self.current = {
                "day": day,
                "first": first,
                "last": block.last,
                "time": block.time,
                "end": block.time,
                "open": block.price,
                "high": block.price,
                "low": block.price,
                "close": block.price,
                "volume": Decimal(0),
                "buy": Decimal(0),
                "sell": Decimal(0),
                "count": 0,
            }
        current["last"] = block.last
        current["end"] = block.time
        current["close"] = block.price
        current["high"] = max(current["high"], block.price)
        current["low"] = min(current["low"], block.price)
        current["volume"] += block.quantity
        current["buy" if not block.buyer_maker else "sell"] += block.quantity
        current["count"] += block.count
        self.last = block

    def snapshot(self, session_end=False):
        value = self.current
        if value is None:
            return None
        return dict(
            key=f"tick:{value['day']}:{value['first']}:{self.count}",
            time=value["time"],
            closeTime=value["end"],
            open=float(value["open"]),
            high=float(value["high"]),
            low=float(value["low"]),
            close=float(value["close"]),
            volume=float(value["volume"]),
            closed=value["count"] == self.count or session_end,
            sessionStart=value["day"],
            sessionEnd=value["day"] + DAY,
            firstTradeId=str(value["first"]),
            lastTradeId=str(value["last"]),
            tradeCount=value["count"],
            buyVolume=float(value["buy"]),
            sellVolume=float(value["sell"]),
        )

    def updates(self):
        result = self.bars[:]
        self.bars.clear()
        current = self.snapshot()
        if current is not None:
            result.append(current)
        return result

    def _finish(self, session_end=False):
        value = self.snapshot(session_end)
        if value is None:
            return
        self.bars.append(value)
        self.current = None

    def result(self, *, session_end=False, include_forming=True):
        self._finish(session_end)
        return self.bars if include_forming else [bar for bar in self.bars if bar["closed"]]
