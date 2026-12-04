"""CME product sessions and the configured FX reference feed's publication window."""

from datetime import date, datetime, time, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo
import pandas_market_calendars as calendars
from pandas import isna
from app.domain.market.candles import utc_datetime

# The upstream calendar omits the post-Thanksgiving overnight cancellation.
# Date-specific correction, checked against the broker's published CME schedule:
# https://www.ironbeam.com/thanksgiving-futures-trading-hours-2026/
_GRAINS_DAY_ONLY = {date(2026, 11, 27)}


@lru_cache(maxsize=32)
def _windows(calendar, first, last):
    if calendar == "YAHOO_FX":
        # The reference feed starts on Monday in London, rather than claiming
        # to cover the entire decentralised FX market's Sunday opening.
        london, new_york = ZoneInfo("Europe/London"), ZoneInfo("America/New_York")
        result = []
        for offset in range((last - first).days + 1):
            day = first + timedelta(days=offset)
            if day.weekday() > 4:
                continue
            opening = datetime.combine(day, time(), london)
            closing = datetime.combine(day + timedelta(days=1), time(), london)
            if day.weekday() == 4:
                closing = min(closing, datetime.combine(day, time(17), new_york))
            result.append((int(opening.timestamp() * 1000), int(closing.timestamp() * 1000)))
        return tuple(result)
    if calendar not in {"CMEGlobex_Grains", *(f"CMEGlobex_{root}" for root in ("GC", "SI", "HG", "CL", "NG"))}:
        raise ValueError("该外汇或期货没有已核实的盘中交易日历")
    schedule = calendars.get_calendar(calendar).schedule(first, last)
    result = []
    for _, row in schedule.iterrows():
        opening, closing = row["market_open"], row["market_close"]
        if calendar == "CMEGlobex_Grains" and closing.tz_convert("America/Chicago").date() in _GRAINS_DAY_ONLY:
            opening = row["break_end"]
        if "break_start" in row and not isna(row["break_start"]) and not isna(row["break_end"]):
            spans = ((opening, row["break_start"]), (row["break_end"], closing))
        else:
            spans = ((opening, closing),)
        result.extend(
            (int(left.timestamp() * 1000), int(right.timestamp() * 1000)) for left, right in spans if left < right
        )
    return tuple(result)


def cross_asset_session_windows(info, start, end):
    return _windows(
        info.metadata["calendar_market"],
        utc_datetime(start).date() - timedelta(days=2),
        utc_datetime(end).date() + timedelta(days=2),
    )
