"""Verified exchange-session calendars; unsupported dates fail explicitly."""

from datetime import date, timedelta
from functools import lru_cache

import exchange_calendars
from pandas import DatetimeIndex, isna


# Official HKEX full-day cancellations, absent from exchange-calendars 4.13.2.
# https://www.hkex.com.hk/News/Market-Communications/2023/2309012news
# https://www.hkex.com.hk/News/Market-Communications/2023/2309083news
_HKEX_CLOSURES = {date(2023, 9, 1), date(2023, 9, 8)}


@lru_cache(maxsize=24)
def session_dates(market: str, start: date, end: date) -> tuple[str, list[str], list[str]]:
    code = {"US": "XNYS", "CN": "XSHG", "HK": "XHKG", "ICEUS": "ICEUS", "DE": "XETR", "XETR": "XETR"}[market]
    if end < start:
        return code, [], []
    calendar = exchange_calendars.get_calendar(
        code, start=(start - timedelta(days=14)).isoformat(), end=end.isoformat()
    )
    # The dependency's generated sessions can retain pre-1970 holidays on
    # Windows even though its holiday rules correctly identify those dates.
    regular = calendar.regular_holidays
    holidays = {stamp.date() for stamp in regular.holidays(start, end)} if regular is not None else set()
    holidays.update(DatetimeIndex(calendar.adhoc_holidays).date)
    if code == "XHKG":
        holidays.update(_HKEX_CLOSURES)
    sessions = [
        stamp.date().isoformat()
        for stamp in calendar.sessions
        if start <= stamp.date() <= end and stamp.date() not in holidays
    ]
    present = set(sessions)
    non_trading = [
        (start + timedelta(days=offset)).isoformat()
        for offset in range((end - start).days + 1)
        if (start + timedelta(days=offset)).isoformat() not in present
    ]
    return code, sessions, non_trading


@lru_cache(maxsize=24)
def session_windows(market: str, start: date, end: date) -> tuple[tuple[int, int], ...]:
    """Actual UTC trading intervals, including lunch breaks and early closes."""
    code, dates, _ = session_dates(market, start, end)
    if not dates:
        return ()
    calendar = exchange_calendars.get_calendar(
        code, start=(start - timedelta(days=14)).isoformat(), end=end.isoformat()
    )
    windows = []
    for day in dates:
        row = calendar.schedule.loc[day]
        opening, closing = row["open"], row["close"]
        if not isna(row["break_start"]) and not isna(row["break_end"]):
            windows.extend(
                (
                    (int(opening.timestamp() * 1000), int(row["break_start"].timestamp() * 1000)),
                    (int(row["break_end"].timestamp() * 1000), int(closing.timestamp() * 1000)),
                )
            )
        else:
            windows.append((int(opening.timestamp() * 1000), int(closing.timestamp() * 1000)))
    return tuple(windows)


@lru_cache(maxsize=32)
def _index_windows(symbol, timezone_name, first_day, last_day):
    from app.domain.market.index_catalog import INDEX_CATALOG
    from app.domain.market.candles import utc_datetime
    from zoneinfo import ZoneInfo

    instrument = INDEX_CATALOG[symbol]
    windows = session_windows(instrument.calendar or instrument.market, first_day, last_day)
    if symbol == "US_VIX":
        windows = tuple(
            (
                int(
                    utc_datetime(left).astimezone(ZoneInfo(timezone_name)).replace(hour=2, minute=0).timestamp() * 1000
                ),
                right + 15 * 60000,
            )
            for left, right in windows
        )
    return windows


def index_session_windows(symbol, timezone_name, start, end):
    from app.domain.market.candles import utc_datetime

    return _index_windows(
        symbol,
        timezone_name,
        utc_datetime(start).date() - timedelta(days=2),
        utc_datetime(end).date() + timedelta(days=2),
    )


def chart_calendar_market(info):
    if info.market == "index":
        from app.domain.market.index_catalog import INDEX_CATALOG

        instrument = INDEX_CATALOG[info.symbol]
        return instrument.calendar or instrument.market
    market = info.metadata.get("calendar_market")
    if market not in {"US", "CN", "HK", "DE"}:
        raise ValueError("该品种没有已核实的交易日历")
    return market


def chart_session_windows(info, start, end):
    from app.domain.market.candles import utc_datetime

    if info.market == "index":
        return index_session_windows(info.symbol, info.timezone, start, end)
    if info.market in {"fx", "commodity"}:
        from app.infra.cross_asset_calendar import cross_asset_session_windows

        return cross_asset_session_windows(info, start, end)
    return equity_session_windows(
        info, utc_datetime(start).date() - timedelta(days=2), utc_datetime(end).date() + timedelta(days=2)
    )


def equity_session_windows(info, first, last):
    from zoneinfo import ZoneInfo
    from app.domain.market.candles import utc_datetime

    windows = list(session_windows(chart_calendar_market(info), first, last))
    zone = ZoneInfo(info.timezone)
    overrides = info.metadata.get("provider_sessions", {})
    first_open = {}
    for left, _ in windows:
        first_open.setdefault(utc_datetime(left).astimezone(zone).date().isoformat(), left)
    for index, (left, right) in enumerate(windows):
        day = utc_datetime(left).astimezone(zone).date().isoformat()
        proof = overrides.get(day)
        if not proof:
            continue
        if proof.get("start") != first_open[day]:
            raise ValueError("股票来源的开市时间与已核实交易日历不符")
        same_day = (
            index + 1 < len(windows) and utc_datetime(windows[index + 1][0]).astimezone(zone).date().isoformat() == day
        )
        if not same_day:
            # The source may extend only the final close (a closing auction),
            # never create a trading day or turn a half-day into a full session.
            extension = proof["end"] - right
            if 0 <= extension <= 15 * 60000:
                windows[index] = (left, proof["end"])
            elif extension:
                raise ValueError("股票来源的收市时间与已核实交易日历不符")
    return tuple(windows)


def equity_periods(info, timeframe, start, end):
    """Session-date bars use UTC labels and their actual final session close."""
    from datetime import datetime, timezone
    from zoneinfo import ZoneInfo
    from app.domain.market.candles import current_candle_open_ms, candle_end_ms, utc_datetime

    first = current_candle_open_ms(start, timeframe)
    last = candle_end_ms(current_candle_open_ms(end, timeframe), timeframe) - 1
    windows = equity_session_windows(info, utc_datetime(first).date(), utc_datetime(last).date())
    groups = {}
    zone = ZoneInfo(info.timezone)
    for left, right in windows:
        day = utc_datetime(left).astimezone(zone).date()
        label = int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp() * 1000)
        key = current_candle_open_ms(label, timeframe)
        value = groups.setdefault(key, {"start": left, "end": right, "days": set()})
        value["end"] = max(value["end"], right)
        value["days"].add(label)
    return groups
