from __future__ import annotations

import math
from datetime import date, datetime, timedelta

import requests

from app.infra.executor import check_external_cancellation
from config import settings

FRANKFURTER_URL = "https://api.frankfurter.dev/v1"
ALL_RATES_TODAY_URL = "https://allratestoday.com/api/compat/frankfurter"
ALL_RATES_TODAY_MAX_DAYS = 366


def _parse_rates(payload: object, currency: str, start: date, end: date) -> dict[str, float]:
    if not isinstance(payload, dict) or not isinstance(payload.get("rates"), dict):
        raise ValueError(f"{currency}/USD 历史汇率格式错误")
    if payload.get("base", currency) != currency:
        raise ValueError(f"{currency}/USD 历史汇率的基准币种不符")

    rates: dict[str, float] = {}
    for key, values in payload["rates"].items():
        if not isinstance(key, str):
            raise ValueError(f"{currency}/USD 历史汇率日期无效")
        day = date.fromisoformat(key)
        # Frankfurter may include the fixing before the requested start.
        if not start <= day <= end:
            continue
        if not isinstance(values, dict):
            raise ValueError(f"{currency}/USD 在 {key} 的汇率格式错误")
        if not values:
            continue
        value = values.get("USD")
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            raise ValueError(f"{currency}/USD 在 {key} 的汇率无效")
        try:
            rate = float(value)
        except (ValueError, OverflowError) as exc:
            raise ValueError(f"{currency}/USD 在 {key} 的汇率无效") from exc
        if not math.isfinite(rate) or rate <= 0:
            raise ValueError(f"{currency}/USD 在 {key} 的汇率无效")
        rates[day.isoformat()] = rate
    if not rates:
        raise ValueError(f"{currency}/USD 在 {start} 至 {end} 没有可用汇率")
    return rates


def _request_rates(
    base_url: str, currency: str, start: date, end: date, params: dict[str, str],
) -> dict[str, float]:
    check_external_cancellation()
    response = requests.get(
        f"{base_url}/{start}..{end}",
        params=params,
        headers={"User-Agent": "Mozilla/5.0"},
        timeout=settings.INDEX_HISTORY_REQUEST_TIMEOUT,
    )
    response.raise_for_status()
    return _parse_rates(response.json(), currency, start, end)


class IndexCurrencyHistoryProvider:
    """Historical currency conversion for index benchmark prices."""

    def fetch_usd_fx_rates(
        self, currency: str, start_dt: datetime, end_dt: datetime,
    ) -> dict[str, float]:
        start, end = start_dt.date(), end_dt.date()
        if start > end:
            raise ValueError("汇率开始日期不能晚于结束日期")
        try:
            return _request_rates(FRANKFURTER_URL, currency, start, end, {"base": currency, "symbols": "USD"})
        except (requests.RequestException, ValueError):
            # Balance the inclusive windows to avoid a weekend-only final request.
            days = (end - start).days + 1
            windows = math.ceil(days / ALL_RATES_TODAY_MAX_DAYS)
            span = math.ceil(days / windows)
            rates: dict[str, float] = {}
            params = {"from": currency, "to": "USD"}
            while start <= end:
                last = min(start + timedelta(days=span - 1), end)
                rates.update(_request_rates(ALL_RATES_TODAY_URL, currency, start, last, params))
                start = last + timedelta(days=1)
            return rates
