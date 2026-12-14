"""Observation dates covered by the latest scheduled US dollar and bank releases."""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo

from pandas.tseries.holiday import USFederalHolidayCalendar

from app.domain.market.liquidity_definitions import FRESHNESS_DAYS_BY_FREQUENCY, LiquidityIndicatorDefinition


_EASTERN = ZoneInfo("America/New_York")
_RELEASE_TIME = time(16, 15)
_BANK_SERIES = {"CASACBW027SBOG", "TLAACBW027SBOG", "BANK_CASH_BUFFER"}


@lru_cache(maxsize=32)
def _holidays(year: int) -> frozenset[date]:
    dates = USFederalHolidayCalendar().holidays(start=date(year, 1, 1), end=date(year, 12, 31))
    return frozenset(dates.date)


def _business_day(day: date, step: int) -> date:
    while day.weekday() >= 5 or day in _holidays(day.year):
        day += timedelta(days=step)
    return day


def release_dates(as_of: datetime) -> tuple[date, date]:
    """Return the observation cutoffs, not the dates on which files were downloaded."""
    local = as_of.astimezone(_EASTERN)
    day = local.date() if local.time() >= _RELEASE_TIME else local.date() - timedelta(days=1)
    monday = day - timedelta(days=day.weekday())
    # H.10 reports the previous business week on Monday, delayed by federal holidays.
    # https://www.federalreserve.gov/releases/h10/default.htm
    dollar_week = monday if _business_day(monday, 1) <= day else monday - timedelta(days=7)
    dollar = _business_day(dollar_week - timedelta(days=3), -1)

    # H.8 reports the prior week's Wednesday on Friday (Thursday on a Friday holiday).
    # https://www.federalreserve.gov/releases/h8/
    friday = monday + timedelta(days=4)
    if _business_day(friday, -1) > day:
        friday -= timedelta(days=7)
    return dollar, friday - timedelta(days=9)


def freshness_days(definition: LiquidityIndicatorDefinition, as_of: datetime) -> int:
    """Maximum observation age in UTC days at this point in the release cycle."""
    key = definition.indicator_id
    if key != "DXY" and key not in _BANK_SERIES:
        return FRESHNESS_DAYS_BY_FREQUENCY[definition.frequency]
    dollar, bank = release_dates(as_of)
    return (as_of.astimezone(timezone.utc).date() - (dollar if key == "DXY" else bank)).days
