from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.error import HTTPError

import httpx
import pytest
import json
from fastapi import FastAPI

from app.domain.market.pine_data import financial_points, economic_points, day_after, corporate_points, earnings_points
from app.services.chart_pine_data import ChartPineData
from app.services.chart_currency_rates import ChartCurrencyRates
from app.routers.chart_workspace import router, services
from app.public_site import public_route
from app.infra.market_data.pine_data import PineDataClient
from app.domain.serialization import StructuredDataError


def facts(rows, unit="USD", name="Revenues"):
    return {"facts": {"us-gaap": {name: {"units": {unit: rows}}}}}


def row(start, end, value, filed):
    return {
        "start": start,
        "end": end,
        "val": value,
        "filed": filed,
        "form": "10-K" if end.endswith("12-31") else "10-Q",
    }


def test_financial_periods_and_restatements_use_only_disclosures_already_available():
    raw = facts(
        [
            row("2025-01-01", "2025-03-31", 10, "2025-05-01"),
            row("2025-01-01", "2025-06-30", 30, "2025-08-01"),
            row("2025-01-01", "2025-09-30", 60, "2025-11-01"),
            row("2025-01-01", "2025-12-31", 100, "2026-02-01"),
            row("2025-01-01", "2025-03-31", 12, "2026-03-01"),
        ]
    )
    quarterly, unit = financial_points(raw, "TOTAL_REVENUE", "FQ")
    assert unit == "USD" and [p["value"] for p in quarterly] == [10, 20, 30, 40, 40]
    assert quarterly[0]["time"] == day_after("2025-05-01")
    ttm, _ = financial_points(raw, "TOTAL_REVENUE", "TTM")
    assert [p["value"] for p in ttm] == [None, None, None, 100, 100]
    assert ttm[3]["time"] == day_after("2026-02-01")
    annual, _ = financial_points(raw, "TOTAL_REVENUE", "FY")
    assert [p["value"] for p in annual] == [None, None, None, 100, 100]
    with pytest.raises(ValueError, match="时点"):
        financial_points(facts([]), "TOTAL_ASSETS", "TTM")
    with pytest.raises(ValueError, match="尚未映射"):
        financial_points(raw, "ADJUSTED_VENDOR_EPS", "FY")
    annual_only, _ = financial_points(
        facts([row("2025-01-01", "2025-12-31", 100, "2026-02-01")]), "TOTAL_REVENUE", "TTM"
    )
    assert annual_only == [{"time": day_after("2026-02-01"), "value": 100}]


def test_financial_eps_without_a_standalone_new_quarter_clears_the_old_value_instead_of_relabelling_it():
    raw = facts(
        [
            row("2025-07-01", "2025-09-30", 2.02, "2025-11-01"),
            row("2025-01-01", "2025-12-31", 8.98, "2026-02-01"),
        ],
        unit="USD/shares",
        name="EarningsPerShareDiluted",
    )
    quarterly, _ = financial_points(raw, "EARNINGS_PER_SHARE_DILUTED", "FQ")
    assert [p["value"] for p in quarterly] == [2.02, None]
    assert quarterly[-1]["time"] == day_after("2026-02-01")
    yearly, _ = financial_points(raw, "EARNINGS_PER_SHARE_DILUTED", "FY")
    assert yearly[-1]["value"] == 8.98


def test_fred_revisions_do_not_overwrite_more_recent_periods_or_appear_before_publication():
    points = economic_points(
        {
            "observations": [
                {"date": "2026-01-01", "realtime_start": "2026-02-06", "value": "4.1"},
                {"date": "2026-02-01", "realtime_start": "2026-03-06", "value": "4.2"},
                {"date": "2026-01-01", "realtime_start": "2026-03-10", "value": "3.9"},
                {"date": "2026-02-01", "realtime_start": "2026-04-01", "value": "4.0"},
            ]
        }
    )
    assert [p["value"] for p in points] == [4.1, 4.2, 4.2, 4]
    assert points[0]["time"] == day_after("2026-02-06")
    withdrawn = economic_points(
        {
            "observations": [
                {"date": "2026-01-01", "realtime_start": "2026-02-06", "value": "4.1"},
                {"date": "2026-01-01", "realtime_start": "2026-02-10", "value": "."},
            ]
        }
    )
    assert [p["value"] for p in withdrawn] == [4.1, None]


def test_total_operating_expenses_include_cogs_and_require_matching_disclosed_periods():
    raw = facts([row("2025-01-01", "2025-03-31", 100, "2025-05-01")])
    raw["facts"]["us-gaap"]["OperatingIncomeLoss"] = {
        "units": {
            "USD": [
                row("2025-01-01", "2025-03-31", 20, "2025-05-02"),
                row("2025-04-01", "2025-06-30", 30, "2025-08-01"),
            ]
        }
    }
    values, _ = financial_points(raw, "TOTAL_OPER_EXPENSE", "FQ")
    assert values == [{"time": day_after("2025-05-02"), "value": 80}]


def test_corporate_actions_keep_actual_session_time_and_never_invent_net_dividends():
    raw = {
        "chart": {
            "result": [
                {
                    "meta": {"exchangeTimezoneName": "America/New_York", "currency": "USD"},
                    "events": {
                        "dividends": {"d": {"date": 1739197800, "amount": 0.25}},
                        "splits": {"s": {"date": 1598880600, "numerator": 4, "denominator": 1}},
                    },
                }
            ]
        }
    }
    values, currency = corporate_points(raw, "dividends", "dividends_gross")
    assert currency == "USD" and values[0] == {"time": 1739197800000, "value": 0.25, "session_time": 1739145600000}
    assert corporate_points(raw, "splits", "splits_numerator")[0][0]["value"] == 4
    assert corporate_points(raw, "splits", "splits_denominator")[0][0]["value"] == 1
    with pytest.raises(ValueError, match="net"):
        corporate_points(raw, "dividends", "dividends_net")


def test_earnings_do_not_claim_hour_rounded_calendar_times_are_actual_publication_times():
    raw = {
        "observations": [
            {"date": "2026-10-30T16:00:00-04:00", "timezone": "America/New_York", "actual": 2.1, "estimate": 2},
            {"date": "2026-11-01T01:00:00-04:00", "timezone": "America/New_York", "actual": 2.2, "estimate": None},
        ]
    }
    actual = earnings_points(raw, "earnings_actual")
    assert actual[0]["time"] == int(datetime(2026, 10, 31, 4, tzinfo=timezone.utc).timestamp() * 1000)
    assert actual[1]["time"] == int(datetime(2026, 11, 2, 5, tzinfo=timezone.utc).timestamp() * 1000)
    assert earnings_points(raw, "earnings_estimate")[1]["value"] is None
    with pytest.raises(ValueError, match="standardized"):
        earnings_points(raw, "earnings_standardized")


def test_earnings_pagination_covers_the_requested_start_and_reuses_the_same_source_for_fields(monkeypatch):
    from datetime import date, timedelta
    import pandas as pd
    import yfinance as yf

    offsets = []

    class Ticker:
        def __init__(self, *args):
            pass

        def get_info(self):
            return {
                "symbol": "AAPL",
                "quoteType": "EQUITY",
                "currency": "USD",
                "financialCurrency": "USD",
                "country": "United States",
            }

        def get_earnings_dates(self, limit, offset):
            offsets.append(offset)
            dates = [
                date(2025, 1, 1) - timedelta(days=90 * index)
                for index in (range(100) if offset == 0 else range(100, 101))
            ]
            return pd.DataFrame(
                {"Reported EPS": [2.0] * len(dates), "EPS Estimate": [1.8] * len(dates)},
                index=pd.to_datetime(dates).tz_localize("America/New_York"),
            )

    monkeypatch.setattr(yf, "Ticker", Ticker)
    client = PineDataClient()
    client._earnings = client._earnings_direct
    raw, _ = client.earnings("AAPL", date(2000, 7, 1))
    assert offsets == [0, 100] and len(raw["observations"]) == 101
    assert raw["observations"][0]["date"][:10] < "2000-07-01"
    assert client.earnings("AAPL", date(2000, 7, 1))[0] == raw and offsets == [0, 100]


def test_sec_company_facts_accepts_a_full_issuer_history_and_reuses_it_across_metrics():
    from app.infra.market_data.http import HttpxJsonTransport

    rows = [{"end": "2025-12-31", "val": 100, "filed": "2026-02-01", "form": "10-K"} for _ in range(40000)]
    raw = json.dumps({"facts": {"us-gaap": {"Assets": {"units": {"USD": rows}}}}}).encode()
    calls = []

    def response(request):
        calls.append(request.url.path)
        if request.url.path.endswith("company_tickers.json"):
            return httpx.Response(200, json={"0": {"ticker": "AAPL", "cik_str": 320193}})
        return httpx.Response(200, content=raw, headers={"Content-Type": "application/json"})

    client = PineDataClient(transport=HttpxJsonTransport(transport=httpx.MockTransport(response)))
    facts, url = client.company("AAPL")
    assert len(facts["facts"]["us-gaap"]["Assets"]["units"]["USD"]) == 40000
    assert client.company("AAPL") == (facts, url) and len(calls) == 2


@pytest.mark.asyncio
async def test_pine_data_service_snapshots_original_source_and_reports_network_failures():
    class Client:
        calls = 0

        def company(self, symbol):
            self.calls += 1
            return facts([row("2025-01-01", "2025-03-31", 10, "2025-05-01")]), "https://data.sec.gov/fixture"

    client = Client()
    service = ChartPineData(client)
    args = ("financial", "NASDAQ:AAPL", "TOTAL_REVENUE", "FQ", day_after("2025-06-01"), day_after("2026-01-01"))
    result = await service.load(*args)
    assert result.currency == "USD" and len(result.sources[0].snapshot_hash) == 64
    assert result.points[0].value == 10 and result.warnings
    assert await service.load(*args) == result and client.calls == 1
    with pytest.raises(ValueError, match="期间"):
        await service.load("financial", "NASDAQ:AAPL", "TOTAL_REVENUE", "BAD", args[-2], args[-1])
    assert client.calls == 1

    def failed(symbol):
        raise HTTPError("https://example.invalid", 403, "Forbidden", {}, None)

    client.company = failed
    with pytest.raises(RuntimeError, match="暂不可用"):
        await service.load("financial", "NYSE:MSFT", *args[2:])

    def malformed(symbol):
        raise StructuredDataError("invalid.json", "fixture", "malformed")

    client.company = malformed
    with pytest.raises(RuntimeError, match="响应无效"):
        await service.load("financial", "NYSE:IBM", *args[2:])
    await service.close()


@pytest.mark.asyncio
async def test_public_pine_data_and_currency_routes_return_typed_data_and_actionable_errors():
    class Client:
        def economic(self, *args):
            raise RuntimeError("需要配置 FRED_API_KEY")

    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[services] = lambda: SimpleNamespace(
        market=SimpleNamespace(currencies=ChartCurrencyRates(None), pine_data=ChartPineData(Client()))
    )
    routes = [
        route for route in router.routes if getattr(route, "name", "") in {"chart_pine_data", "chart_currency_rates"}
    ]
    assert len(routes) == 2 and all(public_route(route) for route in routes)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        query = {"from": "USDT", "to": "USD", "start": 0, "end": 86400000}
        response = await client.get("/api/v1/chart-workspace/currency-rates", params=query)
        assert response.status_code == 200 and response.json()["rates"][0]["rate"] == 1
        response = await client.get("/api/v1/chart-workspace/currency-rates", params={**query, "from": "BAD"})
        assert response.status_code == 422
        response = await client.get(
            "/api/v1/chart-workspace/currency-rates", params={**query, "from": "USD", "to": "EUR"}
        )
        assert response.status_code == 502
        query = {"kind": "economic", "symbol": "US", "field": "UR", "start": 0, "end": 86400000}
        response = await client.get("/api/v1/chart-workspace/pine-data", params=query)
        assert response.status_code == 502 and "FRED_API_KEY" in response.json()["detail"]
        response = await client.get("/api/v1/chart-workspace/pine-data", params={**query, "field": "UNVERIFIED"})
        assert response.status_code == 422
