from __future__ import annotations

from datetime import datetime

import requests

from config import settings

# Tried in order. The second host serves the same Frankfurter time-series shape
# (ECB reference rates) and is only asked when the first request fails.
FX_BASE_URLS = (
    "https://api.frankfurter.app",
    "https://allratestoday.com/api/compat/frankfurter",
)


class IndexCurrencyHistoryProvider:
    """Historical currency conversion for index benchmark prices."""

    def fetch_usd_fx_rates(
        self, currency: str, start_dt: datetime, end_dt: datetime,
    ) -> dict[str, float]:
        period = f"{start_dt.strftime('%Y-%m-%d')}..{end_dt.strftime('%Y-%m-%d')}"
        last_error: Exception | None = None
        for base_url in FX_BASE_URLS:
            try:
                response = requests.get(
                    f"{base_url}/{period}",
                    params={"from": currency, "to": "USD"},
                    headers={"User-Agent": "Mozilla/5.0"},
                    timeout=settings.INDEX_HISTORY_REQUEST_TIMEOUT,
                )
                response.raise_for_status()
                rates = response.json().get("rates") or {}
                break
            except (requests.RequestException, ValueError) as exc:
                last_error = exc
        else:
            raise last_error
        return {
            date_text: float((values or {}).get("USD"))
            for date_text, values in rates.items()
            if (values or {}).get("USD") is not None
        }
