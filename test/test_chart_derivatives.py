from __future__ import annotations

import hashlib
import io
import zipfile
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.contracts.chart_workspace import ChartSymbol
from app.domain.market.derivatives import HOUR, calculate_derivatives
from app.domain.market.derivatives_archive import SERIES, parse_archive
from app.infra.market_data.binance_derivatives_archive import BinanceDerivativesArchive
from app.infra.persistence.market.binance_market_research_store import BinanceMarketResearchStore
from app.services.binance_derivatives_collector import BinanceDerivativesCollector
from app.services.binance_derivatives_history import BinanceDerivativesHistory, scope
from app.services.chart_derivatives_market import ChartDerivativesMarket
from app.services.market.binance_spot_market import BinanceSpotMarketService
from app.services.market.binance_usdm_market import BinanceUsdmMarketService

START = int(datetime(2023, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
METRICS = "create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n2023-01-01 00:00:00,BTCUSDT,100,10000,,,1.2,0.8\n2023-01-01 01:00:00,BTCUSDT,110,11000,1.5,0.9,1.3,0.7\n2023-01-01 02:00:00,BTCUSDT,121,12100,1.6,0.8,1.4,0.6\n"


def candle(at, price=100, volume=1000, buy=400):
    return {"open_time": at, "close_time": at + HOUR - 1, "open": price, "high": price + 1, "low": price - 1,
            "close": price, "volume": 10, "quote_volume": volume, "taker_buy_base_volume": buy / 100,
            "taker_buy_quote_volume": buy}


def test_real_direction_fields_drive_cvd_and_windows_exclude_future():
    raw = {"perp": [candle(START, 100, buy=400), candle(START + HOUR, 99, buy=600), candle(START + 2 * HOUR, 500)],
           "spot": [candle(START), candle(START + HOUR)], "oi": [
               {"timestamp": START + i * HOUR, "sum_open_interest": value} for i, value in enumerate([100, 110, 121])],
           "funding": [{"timestamp": START, "rate": -.0001}, {"timestamp": START + 3 * HOUR, "rate": .5}]}
    result = calculate_derivatives(raw=raw, end=START + 2 * HOUR, hours=1, base="BTC", quote="USDT")
    metrics = {item["id"]: item for item in result["metrics"]}
    assert metrics["perp_price"]["value"] == 99
    assert metrics["oi"]["change_pct"] == pytest.approx(10)
    assert metrics["perp_delta"]["value"] == 200
    assert metrics["perp_buy"]["value"] == 600
    assert metrics["perp_sell"]["value"] == 400
    assert result["points"][-2]["perp_cvd"] == 0
    assert result["points"][-1]["perp_cvd"] == 200
    assert len(result["funding"]) == 1
    assert metrics["funding_pct"]["value"] == -.01
    assert all("liquidation" not in item["id"] for item in result["metrics"])


def test_missing_direction_is_not_zero_and_cvd_does_not_bridge_gaps():
    rows = [candle(START + i * HOUR) for i in range(4)]
    rows[1].pop("taker_buy_quote_volume")
    result = calculate_derivatives(raw={"perp": rows}, end=START + 4 * HOUR, hours=4, base="BTC", quote="USDT")
    metrics = {item["id"]: item for item in result["metrics"]}
    assert metrics["perp_delta"]["value"] is None
    assert metrics["perp_volume"]["value"] == 4000
    assert result["points"][1].get("perp_cvd") is None
    assert result["points"][2]["perp_cvd"] == -200
    assert result["points"][3]["perp_cvd"] == -400


def test_percentile_uses_only_preceding_complete_windows_and_minimum_sample_count():
    oi = [{"timestamp": START + i * HOUR, "sum_open_interest": 100 * 1.01 ** i} for i in range(80)]
    result = calculate_derivatives(raw={"oi": oi}, end=START + 79 * HOUR, hours=24, base="BTC", quote="USDT")
    metric = next(item for item in result["metrics"] if item["id"] == "oi")
    assert metric["samples"] == 32  # window ends 24..55; no overlap with the current 55..79 window
    assert metric["percentile"] == 50
    early = calculate_derivatives(raw={"oi": oi[:50]}, end=START + 49 * HOUR, hours=24, base="BTC", quote="USDT")
    assert next(item for item in early["metrics"] if item["id"] == "oi")["percentile"] is None


def test_archive_preserves_empty_metrics_and_spot_microseconds():
    decoded = parse_archive("metrics", "BTCUSDT", METRICS)
    assert decoded["oi"][0]["sum_open_interest"] == 100
    assert decoded["top_accounts"][0]["long_short_ratio"] is None
    assert decoded["top_positions"][1]["long_short_ratio"] == .9
    assert "taker_ratio" not in decoded  # Vision's five-minute ratio is not an hourly ratio.
    at = int(datetime(2025, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
    csv = f"{at * 1000},100,101,99,100,10,{(at + HOUR) * 1000 - 1},1000,20,4,400,0\n"
    row = parse_archive("spot", "BTCUSDT", csv)["spot"][0]
    assert row["open_time"] == at and row["close_time"] == at + HOUR - 1
    assert row["taker_buy_quote_volume"] == 400
    with pytest.raises(ValueError, match="symbol"):
        parse_archive("metrics", "ETHUSDT", METRICS)


def test_reported_hourly_flow_ratio_aligns_to_close_and_historical_ratio_uses_base_volume():
    raw = {"perp": [candle(START)], "taker_ratio": [{"timestamp": START, "buy_sell_ratio": .7}]}
    result = calculate_derivatives(raw=raw, end=START + HOUR, hours=1, base="BTC", quote="USDT")
    metric = {item["id"]: item["value"] for item in result["metrics"]}
    assert metric["taker_ratio"] == .7
    assert metric["perp_taker_ratio"] == pytest.approx(4 / 6)


@pytest.mark.asyncio
async def test_archive_checks_checksum_and_never_accepts_corrupt_content():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("metrics.csv", METRICS)
    payload = buffer.getvalue()
    corrupt = False
    def handler(request):
        if request.url.path.endswith(".CHECKSUM"):
            return httpx.Response(200, text=("0" * 64 if corrupt else hashlib.sha256(payload).hexdigest()) + " file.zip")
        return httpx.Response(200, content=payload)
    source = BinanceDerivativesArchive(httpx.MockTransport(handler))
    try:
        content, _ = await source.read("data/test.zip")
        assert content == METRICS
        corrupt = True
        with pytest.raises(ValueError, match="checksum"):
            await source.read("data/test.zip")
    finally:
        await source.close()


class OfflineClient:
    async def get_json(self, *args, **kwargs):
        raise RuntimeError("offline")


def binance_with_store(store):
    return SimpleNamespace(spot=BinanceSpotMarketService(OfflineClient(), research_store=store),
                           usdm=BinanceUsdmMarketService(OfflineClient(), research_store=store))


class FakeArchive:
    def __init__(self):
        self.calls = []
    async def read(self, path):
        self.calls.append(path)
        if path.endswith("BTCUSDT-metrics-2023-01-01.zip"):
            return METRICS, "sample-checksum"
        return None
    async def close(self):
        pass


@pytest.mark.asyncio
async def test_old_archive_survives_reopen_and_retention_and_is_queried_without_upstream(installed_database_runtime):
    store = BinanceMarketResearchStore(database_runtime=installed_database_runtime)
    archive = FakeArchive()
    history = BinanceDerivativesHistory(binance_with_store(store), archive)
    date = datetime(2023, 1, 1, tzinfo=timezone.utc)
    await history._file("BTCUSDT", "metrics", date, False, {})
    # Import is idempotent even after losing the process-local file map.
    marker = store.list_items(market="usdm", series="derivatives_archive_files", symbol="BTCUSDT")[0]
    await history._file("BTCUSDT", "metrics", date, False, {marker["key"]: marker})
    assert len(archive.calls) == 1
    assert store.describe(**scope("oi", "BTCUSDT"))["records"] == 3
    for id in ("spot", "perp"):
        store.save_items(**scope(id, "BTCUSDT"), timestamp_key="open_time",
                         items=[candle(START), candle(START + HOUR, 99)])
    await history.track("BTCUSDT", "BTC", "USDT")
    await history.close()
    from app.infra.persistence.data_retention import cleanup_old_data
    cleanup_old_data(installed_database_runtime)
    reopened = BinanceMarketResearchStore(database_runtime=installed_database_runtime)
    assert reopened.describe(**scope("oi", "BTCUSDT"))["records"] == 3
    info = ChartSymbol(id="binance:usdm:BTCUSDT", symbol="BTCUSDT", name="BTC/USDT", exchange="binance", market="usdm", currency="USDT", timeframes=["1h"])
    service = ChartDerivativesMarket(AsyncMock(return_value=info), binance_with_store(reopened))
    await service.history.archive.close()
    service.history.archive = FakeArchive()
    try:
        response = await service.get(info.id, 1, START + 2 * HOUR)
        assert response.collection.enabled
        assert next(item for item in response.metrics if item.id == "oi").value == 121
        assert response.as_of == START + 2 * HOUR
        source = next(item for item in response.sources if item.id == "oi")
        assert source.stored_first_time == START
        assert source.stored_last_time == START + 2 * HOUR
        assert response.model_dump().get("liquidations") is None
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_archive_nulls_do_not_overwrite_richer_existing_observations(installed_database_runtime):
    store = BinanceMarketResearchStore(database_runtime=installed_database_runtime)
    store.save_items(**scope("top_accounts", "BTCUSDT"), items=[{"timestamp": START, "long_short_ratio": 1.7, "long_account": .63}])
    history = BinanceDerivativesHistory(binance_with_store(store), FakeArchive())
    try:
        await history._file("BTCUSDT", "metrics", datetime(2023, 1, 1, tzinfo=timezone.utc), False, {})
        row = store.list_items(**scope("top_accounts", "BTCUSDT"))[0]
        assert row["long_short_ratio"] == 1.7 and row["long_account"] == .63
    finally:
        await history.close()


@pytest.mark.asyncio
async def test_short_history_window_keeps_the_preceding_actual_funding_settlement(installed_database_runtime):
    store = BinanceMarketResearchStore(database_runtime=installed_database_runtime)
    store.save_items(**scope("funding", "BTCUSDT"), items=[{"timestamp": START + 16 * HOUR, "rate": .0001}])
    history = BinanceDerivativesHistory(binance_with_store(store), FakeArchive())
    try:
        raw = await history.read("BTCUSDT", START + 19 * HOUR, START + 23 * HOUR)
        result = calculate_derivatives(raw=raw, end=START + 23 * HOUR, hours=4, base="BTC", quote="USDT")
        assert next(item for item in result["metrics"] if item["id"] == "funding_pct")["value"] == .01
        assert result["funding"][0]["time"] == START + 16 * HOUR
    finally:
        await history.close()


@pytest.mark.asyncio
async def test_background_restarts_from_persisted_watch_and_bounds_long_outage(installed_database_runtime):
    store = BinanceMarketResearchStore(database_runtime=installed_database_runtime)
    collector = BinanceDerivativesCollector(store)
    await collector.history.track("BTCUSDT", "BTC", "USDT")
    old = START + HOUR
    store.save_items(market="usdm", series="derivatives_collection", symbol="BTCUSDT", item_key_key="key",
                     items=[{"key": "state", "timestamp": START, "covered_until": old}])
    collector.history.read = AsyncMock(return_value={id: [] for id in SERIES})
    collector.history.load = AsyncMock(return_value={id: [] for id in SERIES})
    try:
        await collector.collect()
        pair, start, end = collector.history.load.call_args.args
        assert pair == "BTCUSDT" and start == old - HOUR
        assert end - start == 29 * 24 * HOUR
        state = await collector.history.collection(pair)
        assert state["covered_until"] == end and state["state"] == "partial"
        assert state["last_success"] is None
    finally:
        await collector.shutdown()


@pytest.mark.asyncio
async def test_public_http_contract_accepts_browser_query_and_rejects_invalid_windows(monkeypatch):
    from app.main import create_app
    from app.routers.chart_workspace import services
    from config import settings
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    app = create_app("api")
    result = {"symbol": "BTCUSDT", "base_asset": "BTC", "quote_asset": "USDT", "window_hours": 24,
              "as_of": START, "fetched_at": START, "window_start": START - 24 * HOUR,
              "history_start": START - 29 * 24 * HOUR, "sources": [], "points": [], "funding": [],
              "metrics": [], "collection": {"enabled": True}}
    derivative = SimpleNamespace(get=AsyncMock(return_value=result), track=AsyncMock(return_value={"enabled": True}))
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(derivatives=derivative))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://trade.blacknico.com") as client:
        response = await client.get("/api/v1/chart-workspace/derivatives", params={"symbol": "binance:spot:BTCUSDT", "hours": 24, "at": START})
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["schema_version"] == "chart.derivatives.v1"
        assert derivative.get.call_args.args == ("binance:spot:BTCUSDT", 24, START)
        assert (await client.get("/api/v1/chart-workspace/derivatives", params={"symbol": "BTCUSDT", "hours": 2})).status_code == 422
        response = await client.post("/api/v1/chart-workspace/derivatives/track", params={"symbol": "binance:spot:BTCUSDT"})
        assert response.status_code == 200 and response.json()["enabled"]
