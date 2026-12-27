"""Build the closed and live candle buckets used by the Binance monitor."""
from decimal import Decimal

FIVE_MINUTES = 300_000
HOUR = 12 * FIVE_MINUTES
WINDOW_BARS = 80
FULL_REQUEST = WINDOW_BARS * (HOUR // FIVE_MINUTES)
PREVIEW_BARS = 288
DAILY_BARS = 24 * (HOUR // FIVE_MINUTES)
LIQUIDITY_WINDOWS = {60: 6, DAILY_BARS: 29}
MAX_NARROW_BARS = DAILY_BARS * 15 // 100
# Previous close, 24 hours of completed bars and the currently forming bar.
HISTORY_BARS = max(PREVIEW_BARS, max(LIQUIDITY_WINDOWS) + 2)


def _traded(bar: list) -> bool:
    return int(bar[8]) > 0 if len(bar) > 8 else float(bar[5]) > 0


def frequent_gaps(raw: list, now_ms: int) -> bool:
    """Check completed 5m candles. A missing API row is not a price gap."""
    closed = [bar for bar in raw[-HISTORY_BARS:] if int(bar[0]) + FIVE_MINUTES <= now_ms]
    if not closed or now_ms - int(closed[-1][0]) > 2 * FIVE_MINUTES:
        return False
    gaps = empty = 0
    # Count backwards so a shorter history can still pass the 5h check.
    for count, current in enumerate(reversed(closed[-max(LIQUIDITY_WINDOWS):]), 1):
        previous = closed[-count - 1] if count < len(closed) else None
        if previous and int(current[0]) - int(previous[0]) != FIVE_MINUTES:
            return False
        if not _traded(current):
            empty += 1
        elif previous:
            close = float(previous[4])
            if close > 0 and abs(float(current[1]) - close) >= 0.003 * close:
                gaps += 1
        cutoff = LIQUIDITY_WINDOWS.get(count)
        if cutoff and (gaps >= cutoff or empty >= cutoff):
            return True
    return False


def frequent_narrow_bars(raw: list, now_ms: int, tick_size: float | None) -> bool:
    """Require a full day of closed bars. Exactly one price tick counts."""
    if not tick_size or tick_size <= 0:
        return False
    end = now_ms // FIVE_MINUTES * FIVE_MINUTES
    bars = raw[-DAILY_BARS - 1:-1] if raw and int(raw[-1][0]) >= end else raw[-DAILY_BARS:]
    if len(bars) != DAILY_BARS:
        return False
    tick = Decimal(str(tick_size))
    narrow = 0
    for offset, bar in enumerate(reversed(bars), 1):
        if int(bar[0]) != end - offset * FIVE_MINUTES:
            return False
        # Exchange quotes are decimal strings. Binary subtraction can put
        # an exact one-tick range just above the threshold.
        if Decimal(str(bar[2])) - Decimal(str(bar[3])) <= tick:
            narrow += 1
    return narrow > MAX_NARROW_BARS


def score_windows(raw: list, previous_hours: list[dict] | None = None) -> tuple[dict, dict]:
    """Rebuild complete hour buckets and the live hour from overlapping 5m bars."""
    short, hourly = [], []
    traded = False
    for bar in raw:
        stamp = int(bar[0])
        if stamp % FIVE_MINUTES or (short and stamp != short[-1]["open_time"] + FIVE_MINUTES):
            raise ValueError("Missing or misaligned 5m kline")
        row = dict(open_time=stamp, open=float(bar[1]), high=float(bar[2]),
                   low=float(bar[3]), close=float(bar[4]))
        short.append(row)
        has_trades = _traded(bar)
        if stamp % HOUR == 0:
            hourly.append(row.copy())
            traded = has_trades
        elif hourly and has_trades:
            # Ignore a partial leading hour. Keep the unfinished hour at the
            # end, as Binance does when returning native 1h klines.
            hour = hourly[-1]
            if not traded:
                # No-trade bars repeat the previous close. The first trade of
                # the hour sets its open, not that carried-forward price.
                hour.update(row, open_time=hour["open_time"])
                traded = True
            else:
                hour["high"] = max(hour["high"], row["high"])
                hour["low"] = min(hour["low"], row["low"])
                hour["close"] = row["close"]
    if previous_hours and hourly:
        # The first short candle can land mid-hour. Keep that whole hour from
        # the previous window, replacing every bucket we can reconstruct.
        first = hourly[0]["open_time"]
        hourly = [row for row in previous_hours if row["open_time"] < first] + hourly
    return {"items": short[-WINDOW_BARS:]}, {"items": hourly[-WINDOW_BARS:]}
