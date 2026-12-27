from __future__ import annotations

import csv
from datetime import date
from io import StringIO
import logging
import shutil
import subprocess
import sys
from typing import Any, Callable
from urllib.parse import urlencode

from app.infra.executor import check_external_cancellation
from app.infra.market_data.http import HttpPolicy, HttpTransport, HttpxJsonTransport, UrllibJsonTransport
from app.infra.structured_data import read_bounded_response


_CSV_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv"
_LOGGER = logging.getLogger(__name__)


class _FredCsvTransport(UrllibJsonTransport):
    """Use the system curl for FRED's public CSV on Linux, with one urllib fallback."""

    def __init__(self, executable: str, *, log_errors: bool) -> None:
        super().__init__(HttpPolicy(timeout_seconds=15, attempts=1, log_errors=log_errors))
        self._executable = executable

    def get_bytes(self, url: str, params=None, headers=None, *, max_response_bytes=None) -> bytes:
        if url != _CSV_URL or headers:
            return super().get_bytes(url, params, headers, max_response_bytes=max_response_bytes)
        limit = max_response_bytes or self.policy.max_response_bytes
        check_external_cancellation()
        try:
            # No shell, user curl config, redirects or API credentials. Discard partial downloads.
            command = [
                self._executable, "-q", "--fail", "--silent", "--globoff", "--proto", "=https",
                "--connect-timeout", "5", "--max-time", "25", "--max-filesize", str(limit),
                "--url", _CSV_URL + "?" + urlencode(params or {}),
            ]
            with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL) as proc:
                try:
                    assert proc.stdout is not None
                    body = read_bounded_response(proc.stdout, source=url, max_bytes=limit)
                    code = proc.wait(timeout=2)
                finally:
                    if proc.poll() is None:
                        proc.kill()
            check_external_cancellation()
            if code == 0 and body:
                return body
            if self.policy.log_errors:
                _LOGGER.warning("FRED CSV curl returned %s, retrying with urllib", code)
        except (OSError, subprocess.TimeoutExpired) as exc:
            if self.policy.log_errors:
                _LOGGER.warning("FRED CSV curl failed (%s), retrying with urllib", type(exc).__name__)
        return super().get_bytes(url, params, headers, max_response_bytes=limit)


class FredObservationClient:
    """Own the HTTP and wire-format details for FRED observation series."""

    api_url = "https://api.stlouisfed.org/fred/series/observations"
    csv_url = _CSV_URL

    @classmethod
    def public_csv(cls, transport: HttpTransport | None = None, *, log_errors: bool = True) -> FredObservationClient:
        if transport is None:
            curl = shutil.which("curl") if sys.platform == "linux" else None
            transport = _FredCsvTransport(curl, log_errors=log_errors) if curl else UrllibJsonTransport(
                HttpPolicy(timeout_seconds=15, attempts=2, log_errors=log_errors),
            )
        return cls(transport=transport)

    def __init__(
        self,
        api_key: str | Callable[[], str] = "",
        transport: HttpTransport | None = None,
    ) -> None:
        self._api_key = api_key
        self.transport = transport or HttpxJsonTransport()

    @property
    def api_key(self) -> str:
        return self._api_key() if callable(self._api_key) else self._api_key

    def fetch_latest(
        self,
        series_id: str,
        start: date,
        end: date,
    ) -> tuple[dict[str, Any], str]:
        api_key = self.api_key
        if api_key:
            payload = self.transport.get_json(
                self.api_url,
                {
                    "series_id": series_id,
                    "api_key": api_key,
                    "file_type": "json",
                    "observation_start": start.isoformat(),
                    "observation_end": end.isoformat(),
                    "limit": "100000",
                },
                {},
            )
            return self._observations_payload(payload, series_id), "series_observations_api"

        text = self.transport.get_bytes(
            self.csv_url,
            {"id": series_id, "cosd": start.isoformat(), "coed": end.isoformat()},
            {},
        ).decode("utf-8-sig")
        observations = [
            {
                "date": row.get("DATE") or row.get("observation_date"),
                "value": row.get(series_id),
            }
            for row in csv.DictReader(StringIO(text))
        ]
        return {
            "observations": observations,
            "count": len(observations),
            "source": "fredgraph.csv",
        }, "fredgraph_csv"

    def fetch_all_vintages(self, series_id: str, start: date, end: date) -> dict[str, Any]:
        api_key = self.api_key
        if not api_key:
            raise ValueError("FRED_API_KEY is required")
        base_params = {
            "series_id": series_id,
            "api_key": api_key,
            "file_type": "json",
            "observation_start": start.isoformat(),
            "observation_end": end.isoformat(),
            "realtime_start": "1776-07-04",
            "realtime_end": "9999-12-31",
            "output_type": "1",
            "limit": "100000",
        }
        offset = 0
        observations: list[Any] = []
        metadata: dict[str, Any] | None = None
        while True:
            payload = self.transport.get_json(
                self.api_url,
                {**base_params, "offset": str(offset)},
                {},
            )
            validated = self._observations_payload(payload, series_id)
            metadata = metadata or {
                key: value for key, value in validated.items() if key != "observations"
            }
            page = validated["observations"]
            observations.extend(page)
            total = int(validated.get("count", len(observations)))
            if not page or len(observations) >= total:
                break
            offset += len(page)
        return {**(metadata or {}), "observations": observations, "count": len(observations)}

    @staticmethod
    def _observations_payload(payload: Any, series_id: str) -> dict[str, Any]:
        if not isinstance(payload, dict) or not isinstance(payload.get("observations"), list):
            raise ValueError(f"FRED response for {series_id} has no observations list")
        return payload
