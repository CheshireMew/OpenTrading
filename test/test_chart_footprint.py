from decimal import Decimal
from types import SimpleNamespace
import pytest
import httpx
from fastapi import FastAPI
from app.contracts.chart_footprint import FootprintRequest
from test.test_chart_ticks import market, trade, DAY_START


@pytest.mark.asyncio
async def test_aggressor_footprints_keep_real_price_levels_and_cut_time_windows_without_losing_simultaneous_trades(
    monkeypatch,
):
    info, venue, service = market(
        [
            trade(
                i, at=DAY_START + (1000 if i < 5 else 2000), price=100 + i % 3 / 100, quantity=i + 1, maker=i % 2 == 1
            )
            for i in range(10)
        ],
        monkeypatch,
    )
    info.metadata["mintick"] = 0.01
    body = FootprintRequest(
        symbol=info.id,
        ticks_per_row=2,
        windows=[
            {"time": DAY_START, "closeTime": DAY_START + 2000},
            {"time": DAY_START + 2000, "closeTime": DAY_START + 3000},
        ],
    )
    try:
        result = await service.footprints(body)
        assert result.source == "binance:aggressor"
        assert [item.tradeCount for item in result.footprints] == [5, 5]
        for index, item in enumerate(result.footprints):
            raw = venue.rows[index * 5 : (index + 1) * 5]
            assert item.complete and item.rowSize == 0.02
            assert item.buyVolume == float(sum(Decimal(row["qty"]) for row in raw if not row["isBuyerMaker"]))
            assert item.sellVolume == float(sum(Decimal(row["qty"]) for row in raw if row["isBuyerMaker"]))
            assert sum(row.buyVolume + row.sellVolume for row in item.rows) == item.buyVolume + item.sellVolume
            assert {row.price for row in item.rows} <= {100, 100.02}
        assert (await service.footprints(body)) is result
        cut = await service.footprints(body.model_copy(update={"cutoff": DAY_START + 2000}))
        assert cut.footprints[1].tradeCount == 0
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_native_footprints_use_real_quantities_at_aggregate_and_tick_candle_boundaries(monkeypatch):
    info, venue, service = market([trade(i, quantity=(i % 13 + 1) / 100) for i in range(2014)], monkeypatch)
    info.metadata["mintick"] = 0.01
    windows = [
        {
            "key": str(i),
            "time": DAY_START + 1000,
            "closeTime": DAY_START + 1000,
            "firstTradeId": str(i * 1000),
            "lastTradeId": str((i + 1) * 1000 - 1),
        }
        for i in range(2)
    ]
    try:
        result = await service.footprints(FootprintRequest(symbol=info.id, windows=windows))
        assert [
            (item.firstTradeId, item.lastTradeId, item.tradeCount, item.complete) for item in result.footprints
        ] == [("0", "999", 1000, True), ("1000", "1999", 1000, True)]
        for index, item in enumerate(result.footprints):
            assert item.buyVolume == float(
                sum(Decimal(row["qty"]) for row in venue.rows[index * 1000 : (index + 1) * 1000])
            )
        assert any(params.get("fromId") == 1000 for path, params, _ in venue.calls if path.endswith("historicalTrades"))
        assert all(item.sellVolume == 0 and item.maxDelta == item.buyVolume for item in result.footprints)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_incremental_footprints_keep_actual_id_cuts_and_report_a_capped_history_as_incomplete(monkeypatch):
    info, venue, service = market([trade(i, quantity=i + 1, maker=i % 2 == 1) for i in range(10)], monkeypatch)
    info.metadata["mintick"] = 0.01
    window = {
        "key": "tick",
        "time": DAY_START + 1000,
        "closeTime": DAY_START + 1000,
        "firstTradeId": "0",
        "lastTradeId": "9",
    }
    try:
        result = await service.footprints(FootprintRequest(symbol=info.id, windows=[window], max_ticks=3))
        item = result.footprints[0]
        assert not item.complete and (item.firstTradeId, item.lastTradeId, item.tradeCount) == ("7", "9", 3)
        assert item.buyVolume == 9 and item.sellVolume == 18 and item.minDelta == -9 and item.maxDelta == 1
        increment = await service.footprints(FootprintRequest(symbol=info.id, windows=[{**window, "after": "7"}]))
        item = increment.footprints[0]
        assert (
            item.complete
            and item.after == "7"
            and item.firstTradeId == "8"
            and item.lastTradeId == "9"
            and item.tradeCount == 2
        )
        assert item.buyVolume == 9 and item.sellVolume == 10
        duplicate = await service.footprints(FootprintRequest(symbol=info.id, windows=[{**window, "after": "9"}]))
        assert duplicate.footprints[0].lastTradeId == "9" and duplicate.footprints[0].rows == []
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_public_footprint_route_validates_window_order_price_steps_and_the_real_venue(monkeypatch):
    from app.routers.chart_workspace import router, services, chart_footprints
    from app.public_site import public_route

    info, venue, service = market([trade(i) for i in range(5)], monkeypatch)
    info.metadata["mintick"] = 0.01
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(ticks=service))
    valid = {"symbol": info.id, "windows": [{"time": DAY_START, "closeTime": DAY_START + 3000}]}
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            result = await client.post("/api/v1/chart-workspace/footprints", json=valid)
            assert result.status_code == 200 and result.json()["footprints"][0]["tradeCount"] == 5
            assert result.headers["cache-control"] == "no-store" and public_route(
                SimpleNamespace(name=chart_footprints.__name__)
            )
            for change in [
                {"ticks_per_row": 0},
                {"max_ticks": 3000001},
                {"windows": []},
                {"windows": valid["windows"] * 2},
                {"windows": [{"time": DAY_START, "closeTime": DAY_START, "firstTradeId": "4"}]},
            ]:
                assert (
                    await client.post("/api/v1/chart-workspace/footprints", json={**valid, **change})
                ).status_code == 422

        async def resolve(_):
            return info.model_copy(update={"market": "usdm"})

        service.resolve = resolve
        with pytest.raises(ValueError, match="现货"):
            await service.footprints(FootprintRequest.model_validate({**valid, "ticks_per_row": 3}))
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_session_delta_includes_earlier_ids_at_the_same_millisecond_and_keeps_the_original_anchor_on_increment(
    monkeypatch,
):
    info, venue, service = market([trade(i, quantity=i + 1, maker=i % 2 == 1) for i in range(10)], monkeypatch)
    info.metadata["mintick"] = 0.01
    window = {
        "key": "late",
        "time": DAY_START + 1000,
        "closeTime": DAY_START + 1000,
        "firstTradeId": "5",
        "lastTradeId": "9",
    }
    try:
        result = await service.footprints(FootprintRequest(symbol=info.id, windows=[window], include_session=True))
        session = result.sessions[0]
        assert (
            session.sessionStart == DAY_START
            and session.beforeKey == "late"
            and session.beforeTime == DAY_START + 1000
            and session.throughTradeId == "4"
        )
        assert session.complete and session.buyVolume - session.sellVolume == 3
        assert (
            result.footprints[0].buyVolume - result.footprints[0].sellVolume + session.buyVolume - session.sellVolume
            == -5
        )
        increment = await service.footprints(
            FootprintRequest(symbol=info.id, windows=[{**window, "after": "8"}], include_session=True)
        )
        assert increment.sessions == result.sessions and increment.footprints[0].tradeCount == 1
        capped = await service.footprints(
            FootprintRequest(symbol=info.id, windows=[window], include_session=True, max_ticks=3)
        )
        assert not capped.sessions[0].complete and not capped.footprints[0].complete
    finally:
        await service.close()
