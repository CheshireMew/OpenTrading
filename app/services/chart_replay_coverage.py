"""Distinguish verified exchange closures from missing replay observations."""

from datetime import date, datetime, timedelta, timezone

from app.contracts.chart_workspace import ReplayCoverage, ReplayRange
from app.domain.market.index_catalog import INDEX_CATALOG
from app.infra.market_calendar import session_dates
from app.domain.market.candles import utc_datetime


def daily_replay_coverage(info, timeframe: str, start: int, end: int, bars, limit: int) -> ReplayCoverage:
    """Check actual session dates; never fill a closed day with a price candle."""
    from app.domain.market.candles import candle_end_ms, current_candle_open_ms as period_open

    if info.market in {"stock", "etf"}:
        from app.infra.market_calendar import equity_periods

        upper = min(end, bars[-1].closeTime) if len(bars) >= limit and bars else end
        periods = equity_periods(info, timeframe, start, upper + 70 * 86400000)
        listed = info.metadata.get("history_start", -2208988800000)
        selected = {
            stamp: period
            for stamp, period in periods.items()
            if stamp >= start and period["end"] <= upper and period["end"] >= listed
        }
        observed = {bar.time for bar in bars}
        missing = [
            ReplayRange(start=stamp, end=period["end"]) for stamp, period in selected.items() if stamp not in observed
        ]
        non_trading = []
        cursor = start
        for stamp, period in sorted(selected.items()):
            if stamp > cursor:
                non_trading.append(ReplayRange(start=cursor, end=stamp))
            cursor = max(cursor, period["end"])
        if cursor < upper:
            non_trading.append(ReplayRange(start=cursor, end=upper))
        after = bars[-1].closeTime if bars else upper
        next_start = next(
            (stamp for stamp, period in sorted(periods.items()) if period["end"] > after and stamp >= after), None
        )
        return ReplayCoverage(
            complete=not missing, non_trading_ranges=non_trading, missing_ranges=missing, next_start=next_start
        )
    first_day = utc_datetime(start).date()
    upper = min(end, bars[-1].closeTime) if len(bars) >= limit and bars else end
    last_day = utc_datetime(upper).date()
    if info.market == "index":
        instrument = INDEX_CATALOG[info.symbol]
        _, dates, _ = session_dates(instrument.calendar or instrument.market, first_day, last_day + timedelta(days=35))
        dates = [date.fromisoformat(day) for day in dates]
    else:
        from app.domain.market.history.catalog_seed import seed_records
        from app.domain.market.history.coverage import expected_dates

        instrument = next(
            record.instrument for record in seed_records() if record.instrument.canonical_code == info.symbol
        )
        dates, note = expected_dates(instrument, first_day, last_day + timedelta(days=35))
        if note and info.market != "fx":
            raise ValueError(f"{info.name} 的交易日历不可验证：{note}")
    expected = sorted(
        {
            period_open(int(datetime.combine(day, datetime.min.time(), timezone.utc).timestamp() * 1000), timeframe)
            for day in dates
        }
    )
    observed = {bar.time for bar in bars}
    selected = [stamp for stamp in expected if stamp >= start and candle_end_ms(stamp, timeframe) <= upper]
    missing = [
        ReplayRange(start=stamp, end=candle_end_ms(stamp, timeframe)) for stamp in selected if stamp not in observed
    ]
    non_trading, cursor = [], start
    for stamp in selected:
        if stamp > cursor:
            non_trading.append(ReplayRange(start=cursor, end=stamp))
        cursor = max(cursor, candle_end_ms(stamp, timeframe))
    if cursor < upper:
        non_trading.append(ReplayRange(start=cursor, end=upper))
    after = bars[-1].closeTime if bars else upper
    next_start = next((stamp for stamp in expected if stamp >= after), None)
    return ReplayCoverage(
        complete=not missing, non_trading_ranges=non_trading, missing_ranges=missing, next_start=next_start
    )


def index_replay_coverage(info, start: int, end: int, bars, limit: int) -> ReplayCoverage:
    from app.infra.market_calendar import chart_session_windows

    # A bounded lookahead finds the next session across weekends and long holidays;
    # it contains calendar intervals only, never future prices.
    windows = chart_session_windows(info, start, end + 35 * 86400000)
    # A full page stops at its last observation. Later sessions belong to the
    # next page, rather than being diagnosed as an unfilled tail of this one.
    upper = min(end, bars[-1].closeTime) if len(bars) >= limit and bars else end
    active = [(max(start, left), min(upper, right)) for left, right in windows if left < upper and right > start]
    non_trading, missing = [], []
    cursor = start
    for opening, closing in active:
        if opening > cursor:
            non_trading.append(ReplayRange(start=cursor, end=opening))
        cursor = closing
        observed = opening
        for bar in bars:
            if bar.closeTime > opening and bar.time < closing:
                if bar.time > observed:
                    missing.append(ReplayRange(start=observed, end=bar.time))
                observed = max(observed, min(closing, bar.closeTime))
        if observed < closing:
            missing.append(ReplayRange(start=observed, end=closing))
    if cursor < upper:
        non_trading.append(ReplayRange(start=cursor, end=upper))
    # Empty closed windows may be skipped directly to the next verified open.
    after = bars[-1].closeTime if bars else upper
    next_start = next((max(after, opening) for opening, closing in windows if closing > after), None)
    return ReplayCoverage(
        complete=not missing, non_trading_ranges=non_trading, missing_ranges=missing, next_start=next_start
    )
