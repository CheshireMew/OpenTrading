from __future__ import annotations

from bisect import bisect_right
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone


FxRateFetcher = Callable[[str, datetime, datetime], dict[str, float]]
MAX_FX_AGE = timedelta(days=7)


def convert_ohlcv_rows_to_usd(
    rows: list[list[float]],
    native_currency: str,
    start_at: datetime,
    end_at: datetime,
    fetch_rates: FxRateFetcher,
) -> list[list[float]]:
    currency = str(native_currency or "").upper()
    if not rows or currency in {"", "USD", "USDT"}:
        return rows

    # An ETF can trade on an ECB holiday, including the first day of a cache gap.
    fx_rates = fetch_rates(currency, start_at - MAX_FX_AGE, end_at)
    fixing_dates = sorted(date.fromisoformat(day) for day in fx_rates)
    converted: list[list[float]] = []
    for row in rows:
        row_date = datetime.fromtimestamp(int(row[0]) / 1000, tz=timezone.utc).date()
        index = bisect_right(fixing_dates, row_date) - 1
        if index < 0 or row_date - fixing_dates[index] > MAX_FX_AGE:
            continue
        rate = fx_rates[fixing_dates[index].isoformat()]
        converted.append([
            row[0],
            row[1] * rate,
            row[2] * rate,
            row[3] * rate,
            row[4] * rate,
            row[5],
        ])
    return converted
