"""Validate EOD CSVs without filling absent dates or changing source values."""

import csv
from datetime import datetime, timezone
import math
import re

DAY = 86400000


def seed_metadata(info, symbol):
    names = info.get("symbol", [])
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names) or len(set(names)) != len(names):
        raise RuntimeError("Seeds 品种列表格式无效或存在重复")
    if symbol not in names:
        raise ValueError("Seeds 品种未列入源的说明文件")
    index = names.index(symbol)

    def field(name, default=None):
        value = info.get(name, default)
        if isinstance(value, list):
            if len(value) != len(names):
                raise RuntimeError(f"Seeds {name} 数量与品种列表不一致")
            return value[index]
        return value

    scale = field("pricescale")
    if (
        isinstance(scale, bool)
        or not isinstance(scale, int)
        or scale < 1
        or scale > 10**22
        or str(scale)[0] != "1"
        or set(str(scale)[1:]) - {"0"}
    ):
        raise RuntimeError("Seeds pricescale 必须为 10 的非负整数次幂")
    description = field("description")
    if not isinstance(description, str) or not description:
        raise RuntimeError("Seeds 缺少品种说明")
    currency = field("currency", "")
    if not isinstance(currency, str):
        raise RuntimeError("Seeds currency 格式无效")
    return {
        "description": description,
        "pricescale": scale,
        "mintick": 1 / scale,
        "minmove": 1,
        "pointvalue": 1,
        "ticker": symbol,
        "currency": currency,
        "timezone": "Etc/UTC",
        "session": "24x7",
        "type": "economic",
    }


def seed_bars(data, end):
    rows = []
    previous = None
    for number, line in enumerate(data.decode("utf-8-sig").splitlines(), 1):
        values = next(csv.reader([line]))
        if len(values) != 6 or not re.fullmatch(r"\d{8}T", values[0]):
            raise RuntimeError(f"Seeds CSV 第 {number} 行不是 YYYYMMDDT,open,high,low,close,volume")
        try:
            stamp = int(datetime.strptime(values[0], "%Y%m%dT").replace(tzinfo=timezone.utc).timestamp() * 1000)
            o, h, low, c, v = map(float, values[1:])
        except ValueError as exc:
            raise RuntimeError(f"Seeds CSV 第 {number} 行日期或数字无效") from exc
        if previous is not None and stamp <= previous:
            raise RuntimeError("Seeds CSV 日期必须递增且不能重复")
        previous = stamp
        if (
            not all(math.isfinite(value) for value in (o, h, low, c, v))
            or v < 0
            or low > min(o, c)
            or h < max(o, c)
            or h < low
        ):
            raise RuntimeError(f"Seeds CSV 第 {number} 行 OHLCV 无效")
        if stamp + DAY <= end:
            rows.append(
                {
                    "time": stamp,
                    "open": o,
                    "high": h,
                    "low": low,
                    "close": c,
                    "volume": v,
                    "closeTime": stamp + DAY,
                    "closed": True,
                }
            )
    return rows
