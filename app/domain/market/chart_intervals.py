"""Calendar boundaries and source selection for custom chart intervals."""

import re
from app.domain.market.candles import current_candle_open_ms, candle_end_ms, utc_datetime
from app.domain.market.constants import timeframe_to_milliseconds

CUSTOM_INTERVAL_LIMITS = {"s": 299, "m": 1440, "h": 24, "d": 365, "w": 52, "M": 12}


def has_trading_sessions(info):
    return info.market in {"index", "fx", "commodity", "stock", "etf"} and not (
        info.exchange == "binance" and info.metadata.get("price_basis") == "reference_index"
    )


def custom_interval(value):
    match = re.fullmatch(r"([1-9]\d*)([smhdwM])", str(value))
    if not match:
        return None
    count, unit = int(match[1]), match[2]
    return (count, unit) if count <= CUSTOM_INTERVAL_LIMITS[unit] else None


def interval_source(value, available, *, session_market=False):
    parsed = custom_interval(value)
    if parsed is None:
        return None
    _, unit = parsed
    if unit == "M":
        return "1M" if "1M" in available and not session_market else "1d" if "1d" in available else None
    if session_market:
        if unit in {"d", "w"}:
            return "1d" if "1d" in available else None
        # The vendors' hourly windows can use a different anchor. Minute
        # observations retain session opens, lunch breaks and early closes.
        choices = [tf for tf in available if re.fullmatch(r"\d+[sm]", tf)]
    else:
        choices = [tf for tf in available if re.fullmatch(r"\d+[smhdw]", tf) and (not tf.endswith("w") or unit == "w")]
    duration = timeframe_to_milliseconds(value)
    choices = [tf for tf in choices if duration % timeframe_to_milliseconds(tf) == 0]
    return max(choices, key=timeframe_to_milliseconds) if choices else None


def shift_interval(time, value, count):
    if value.endswith("M"):
        date = utc_datetime(time)
        month = date.year * 12 + date.month - 1 + int(value[:-1]) * count
        return int(date.replace(year=month // 12, month=month % 12 + 1, day=1).timestamp() * 1000)
    if value.endswith(("s", "m", "h")):
        for _ in range(abs(count)):
            time = interval_bounds(time - 1, value)[0] if count < 0 else interval_bounds(time, value)[1]
        return time
    return time + timeframe_to_milliseconds(value) * count


def interval_bounds(time, value, session_start=None, session_end=None):
    if value.endswith(("s", "m", "h")):
        if session_start is None or session_end is None:
            session_start = current_candle_open_ms(time, "1d")
            session_end = session_start + 86400000
        if not session_start <= time < session_end:
            return None
        size = timeframe_to_milliseconds(value)
        start = session_start + (time - session_start) // size * size
        return start, min(start + size, session_end)
    start = current_candle_open_ms(time, value)
    return start, candle_end_ms(start, value)
