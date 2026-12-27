"""Metrics from one token's observed, completed candles. No gap filling."""
from __future__ import annotations

import math

from app.domain.market.candles import closed_candles
from app.domain.market.constants import timeframe_to_milliseconds


def token_candles(rows, timeframe: str, cutoff: int) -> tuple[list[list[float]], bool]:
    return token_history_tail(closed_candles(rows, timeframe, cutoff), timeframe, 500)


def token_history_tail(rows, timeframe: str, limit: int) -> tuple[list[list[float]], bool]:
    """Use the same valid suffix for a screen and a chart, which can also show a live candle."""
    step = timeframe_to_milliseconds(timeframe)
    bars = {}
    invalid_until = 0
    for row in rows:
        stamp, opening, high, low, close, volume = row
        if stamp % step or stamp <= 0:
            raise ValueError("Invalid token timestamp")
        if (not all(math.isfinite(v) for v in row) or low <= 0 or low > min(opening, close)
                or high < max(opening, close) or volume < 0 or (stamp in bars and bars[stamp] != row)):
            # Some historical on-chain candles have an open outside the range.
            # Don't repair prices, bridge an invalid bar or fall back to an older quote.
            invalid_until = max(invalid_until, stamp)
        bars[stamp] = row
    tail = [bars[time] for time in sorted(bars)[-limit:] if time > invalid_until]
    if invalid_until and not tail:
        raise ValueError("Invalid latest token candle")
    return tail, bool(invalid_until)


def token_metrics(bars: list[list[float]], timeframe: str, cutoff: int) -> dict:
    if not bars:
        return {"status": "empty"}
    step = timeframe_to_milliseconds(timeframe)
    close_time = bars[-1][0] + step
    price = bars[-1][4]
    prior_volume = math.fsum(row[5] for row in bars[-11:-1])
    rvol = bars[-1][5] * 10 / prior_volume if len(bars) >= 11 and prior_volume > 0 else None
    # Wilder's RMA seeded by the first 14 true ranges, including high-low on bar 1.
    atr = None
    if len(bars) >= 14:
        ranges = [
            max(row[2], bars[i - 1][4]) - min(row[3], bars[i - 1][4]) if i else row[2] - row[3]
            for i, row in enumerate(bars)
        ]
        atr = math.fsum(ranges[:14]) / 14
        for value in ranges[14:]:
            atr = (atr * 13 + value) / 14
    return {
        "status": "ok" if close_time == cutoff else "stale",
        "close_time": close_time,
        "last_trade_time": next((row[0] + step for row in reversed(bars) if row[5] > 0), None),
        "count": len(bars),
        "gaps": (close_time - bars[0][0]) // step - len(bars),
        "price": price,
        "change": (price - bars[-2][4]) * 100 / bars[-2][4] if len(bars) >= 2 else None,
        "rvol": rvol,
        "atr": atr,
        "atr_pct": atr * 100 / price if atr is not None else None,
        **{
            f"sma{period}": math.fsum(row[4] for row in bars[-period:]) / period if len(bars) >= period else None
            for period in (20, 60, 120)
        },
    }
