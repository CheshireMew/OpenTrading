"""Candle time boundaries and observation metadata, independent of transport."""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from app.domain.market.constants import timeframe_to_milliseconds


def utc_datetime(timestamp_ms: int) -> datetime:
    """Convert Unix milliseconds, including pre-1970 observations on Windows."""
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=timestamp_ms)


def candle_end_ms(timestamp: int, timeframe: str) -> int:
    if timeframe.endswith("M") and timeframe[:-1].isdigit():
        start = utc_datetime(timestamp)
        months = start.year * 12 + start.month - 1 + int(timeframe[:-1])
        return int(start.replace(year=months // 12, month=months % 12 + 1, day=1).timestamp() * 1000)
    interval = timeframe_to_milliseconds(timeframe)
    if interval <= 0:
        raise ValueError(f"Unsupported candle timeframe: {timeframe}")
    return timestamp + interval


class CandleRow(list):
    """Six numeric OHLCV fields with optional upstream finality evidence."""
    def __init__(self, values, *, confirmed: bool | None = None):
        super().__init__(values)
        self.confirmed = confirmed


def closed_candles(rows: list[list[float]], timeframe: str, observed_at_ms: int) -> list[list[float]]:
    return [row for row in rows if getattr(row, "confirmed", None) is not False
            and candle_end_ms(int(row[0]), timeframe) <= observed_at_ms]


def current_candle_open_ms(now_ms: int, timeframe: str) -> int:
    if timeframe.endswith("M") and timeframe[:-1].isdigit():
        now = utc_datetime(now_ms)
        months = now.year * 12 + now.month - 1
        months -= months % int(timeframe[:-1])
        return int(datetime(months // 12, months % 12 + 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
    interval = timeframe_to_milliseconds(timeframe)
    if interval <= 0:
        raise ValueError(f"Unsupported candle timeframe: {timeframe}")
    origin = 345_600_000 if timeframe.endswith("w") else 0  # Monday, 1970-01-05.
    return (now_ms - origin) // interval * interval + origin


def candle_count_between(first_ms: int, last_ms: int, timeframe: str) -> int:
    """Count inclusive candle boundaries using the same calendar as producers."""
    if last_ms < first_ms:
        return 0
    first = current_candle_open_ms(first_ms, timeframe)
    last = current_candle_open_ms(last_ms, timeframe)
    if timeframe.endswith("M"):
        left = utc_datetime(first)
        right = utc_datetime(last)
        return ((right.year - left.year) * 12 + right.month - left.month) // int(timeframe[:-1]) + 1
    return (last - first) // timeframe_to_milliseconds(timeframe) + 1


@dataclass(frozen=True, slots=True)
class RecentCandles:
    rows: list[list[float]]
    observed_at_ms: int | None
    source: str
    missing_ranges: tuple[tuple[int, int], ...] = ()

    def fresh(self, now_ms: int, max_age_seconds: float) -> bool:
        return not self.missing_ranges and self.source != "incomplete_history" and self.observed_at_ms is not None and -5_000 <= now_ms - self.observed_at_ms <= max_age_seconds * 1000


def recent_candles(rows, observed_at_ms, source, timeframe) -> RecentCandles:
    gaps = tuple((candle_end_ms(int(left[0]), timeframe), int(right[0]))
                 for left, right in zip(rows, rows[1:]) if candle_end_ms(int(left[0]), timeframe) < int(right[0]))
    return RecentCandles(rows, observed_at_ms, source, gaps)
