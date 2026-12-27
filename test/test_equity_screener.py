from __future__ import annotations

import asyncio
import time
from datetime import date
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from app.dependencies import get_equity_catalog_service
from app.domain.market.equity_financials import equity_financials
from app.domain.market.equity_screen import token_candles, token_metrics
from app.public_site import public_route
from app.routers.chart_access import services
from app.routers.market.equity_catalog import router
from app.services.market.equity_catalog_service import EquityCatalogService
from app.services.market.equity_screener_service import EquityScreenerService
from test.test_equity_catalog import payload_for

STEP = 900_000
CLOSE = 1_800_000_000_000
ADDRESS = "0x" + "AB" * 20
SPOT = "binance:spot:MUBUSDT"
CHAIN = "web3:bsc:" + ADDRESS.lower()


def market_data(request):
    payload = payload_for(request)
    if request.url.path.endswith("alpha/all/token/list"):
        token = payload["data"][0]
        token["contractAddress"] = ADDRESS
        token["rwaInfo"]["multiplier"] = "1.023"
    elif request.url.path.endswith("get-products"):
        product = payload["data"][0]
        payload["data"].extend([
            {**product, "s": "TENCENTBUSDT", "b": "TENCENTB"},
            {**product, "s": "AAPLBUSDT", "b": "AAPLB", "st": "HALT"},
            {**product, "s": "SOXLBUSDT", "b": "SOXLB", "an": "Leveraged ETF"},
        ])
    return httpx.Response(200, json=payload)


def history(end, n=120):
    return [[end - i * STEP, 100, 101, 99, 100, 10] for i in range(n, 0, -1)]


def test_closed_observations_volume_denominator_gaps_and_wilder_seed():
    rows = history(CLOSE)
    rows[-1][2:] = [115, 99, 112, 30]
    rows.append([CLOSE, 112, 500, 1, 400, 999999])
    bars, truncated = token_candles(rows, "15m", CLOSE)
    assert not truncated
    result = token_metrics(bars, "15m", CLOSE)
    assert result["rvol"] == 3 and result["price"] == 112
    assert result["change"] == pytest.approx(12)
    assert result["atr"] == pytest.approx((13 * 2 + 16) / 14)
    assert result["atr_pct"] == pytest.approx(3 / 112 * 100)
    assert result["sma20"] == 100.6 and result["sma120"] == 100.1
    assert result["status"] == "ok" and result["gaps"] == 0
    sparse = token_metrics([bars[0], *bars[-11:]], "15m", CLOSE + STEP)
    assert sparse["status"] == "stale" and sparse["gaps"] == 108
    assert sparse["atr"] is None and sparse["sma20"] is None
    for bar in bars[-11:-1]:
        bar[5] = 0
    assert token_metrics(bars, "15m", CLOSE)["rvol"] is None
    bars[-9][3] = 100.8  # open below the reported low
    short, truncated = token_candles(list(reversed(bars)), "15m", CLOSE)
    assert truncated and short == bars[-8:]
    assert token_metrics(short, "15m", CLOSE)["rvol"] is None
    bars[-1][5] = -1
    with pytest.raises(ValueError):
        token_candles(bars, "15m", CLOSE)


def facts():
    def point(value, end="2025-03-31", filed="2025-05-02", form="10-Q", **extra):
        return {"val": value, "end": end, "filed": filed, "form": form, **extra}

    def usd(*rows):
        return {"units": {"USD": list(rows)}}

    def flow(annual, current, prior):
        return usd(
            point(annual, end="2024-12-31", start="2024-01-01", filed="2025-02-01", form="10-K"),
            point(current, start="2025-01-01"),
            point(prior, start="2024-01-01", end="2024-03-31"),
        )

    return {"facts": {
        "us-gaap": {
            "Assets": usd(point(500), point(999, end="2025-06-30", filed="2025-08-09")),
            "Liabilities": usd(point(200)),
            "StockholdersEquity": usd(point(300), point(200, end="2024-03-31")),
            "AssetsCurrent": usd(point(180)),
            "LiabilitiesCurrent": usd(point(90)),
            "NetIncomeLoss": flow(60, 20, 10),
            "RevenueFromContractWithCustomerExcludingAssessedTax": flow(400, 150, 50),
            "GrossProfit": flow(100, 80, 30),
        },
        "dei": {"EntityCommonStockSharesOutstanding": {"units": {"shares": [point(20, end="2025-04-19")]}}},
    }}


def test_filings_use_only_public_matching_periods_and_never_mix_denominators():
    data = facts()
    today = date(2025, 8, 9)
    result = equity_financials(data, "AAPL", today)
    assert result == {
        "filed": "2025-05-02", "period_end": "2025-03-31", "status": "ok",
        "current_ratio": 2, "liabilities_pct": 40, "earnings_per_share": 3.5,
        "book_per_share": 15, "roe": 28, "gross_margin": 30,
    }
    assert equity_financials(data, "BRK.B", today)["book_per_share"] is None
    gaap = data["facts"]["us-gaap"]
    gaap["NetIncomeLoss"]["units"]["USD"].pop()
    gaap["GrossProfit"]["units"]["USD"][-1]["end"] = "2024-04-01"
    gaap["LiabilitiesCurrent"] = {"units": {"EUR": [{"val": 800}]}}
    result = equity_financials(data, "AAPL", today)
    assert all(result[field] is None for field in ("roe", "earnings_per_share", "current_ratio", "gross_margin"))
    assert equity_financials(data, "AAPL", date(2026, 7, 1))["status"] == "stale"
    assert equity_financials({"facts": {"ifrs-full": gaap}}, "TSM", today)["status"] == "unsupported"


@pytest.mark.asyncio
async def test_public_api_accepts_only_catalogued_tokens_and_shares_one_closed_snapshot():
    catalog = EquityCatalogService(transport=httpx.MockTransport(market_data))
    calls, companies = [], []

    async def token_history(key, timeframe, cutoff):
        calls.append(key)
        if key == CHAIN:
            raise TimeoutError()
        return SimpleNamespace(metadata={"mintick": 0.01}), history(cutoff)

    def company(key):
        companies.append(key)
        return facts(), "https://data.sec.gov/fixture"

    service = EquityScreenerService(SimpleNamespace(token_history=token_history), SimpleNamespace(company=company))
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_equity_catalog_service] = lambda: catalog
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(equity_screener=service))
    try:
        directory = await catalog.get_catalog()
        assert {token.chart_id for token in directory.tokens} == {SPOT, CHAIN, "binance:spot:SOXLBUSDT"}
        assert next(t.shares_per_token for t in directory.tokens if t.chart_id == CHAIN) == 1.023
        assert all(public_route(route) for route in router.routes)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
            query = {"symbols": ",".join([SPOT, CHAIN, "binance:spot:BTCUSDT"])}
            first, second = await asyncio.gather(*(http.get("/equities/screener", params=query) for _ in range(2)))
            assert first.status_code == second.status_code == 200
            snapshot = first.json()
            assert snapshot == second.json()
            assert [row["status"] for row in snapshot["items"]] == ["ok", "unavailable", "unavailable"]
            assert snapshot["items"][0]["bars"] is None and snapshot["items"][0]["rvol"] == 1
            assert 0 < time.time() * 1000 - snapshot["close_time"] < STEP + 5000
            response = await http.get("/equities/screener", params={
                "close_time": snapshot["close_time"], "symbols": SPOT, "bars": "true",
            })
            assert response.json()["items"][0]["bars"] == history(snapshot["close_time"])
            assert snapshot["items"][0]["history_id"]
            assert snapshot["items"][0]["history_id"] == response.json()["items"][0]["history_id"]
            assert calls == [SPOT, CHAIN]
            for extra in ({"timeframe": "1s"}, {"close_time": 1}, {"symbols": ",".join(map(str, range(17)))}):
                assert (await http.get("/equities/screener", params={**query, **extra})).status_code == 422
            for _ in range(2):
                reports = await http.get("/equities/financials", params={"tickers": "MU,SOXL,BTC"})
                assert reports.status_code == 200
                assert [item["status"] for item in reports.json()["items"][1:]] == ["unsupported", "unsupported"]
            assert companies == ["MU"]
    finally:
        await service.close()
        await catalog.aclose()
