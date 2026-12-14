from __future__ import annotations

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.contracts.research import (
    ResearchArchiveCommand,
    SavedMarketScreenerCreateCommand,
    SavedMarketScreenerUpdateCommand,
)
from app.infra.persistence.market_screener_repository import MarketScreenerRepository
from app.services.market_screener_service import MarketScreenerService


@pytest.mark.asyncio
async def test_alerts_screeners_and_http_share_units_and_market_identity():
    from unittest.mock import AsyncMock
    from app.routers.market.binance_page import get_market_observations
    from app.services.market.binance_market_observations import BinanceMarketObservationService
    from app.services.research_alert_runtime import ResearchAlertRuntime

    snapshot = {"spot_ticker": {"items": [{"symbol": "BTCUSDT", "last_price": 90}]},
                "usdm_ticker": {"items": [{"symbol": "BTCUSDT", "last_price": 110}]},
                "usdm_mark": {"items": [{"symbol": "BTCUSDT", "last_funding_rate": 0.0001}]}}
    page = SimpleNamespace(monitor=SimpleNamespace(items=[]), contract_boards={})
    snapshots = SimpleNamespace(get_market_page_snapshot_data=AsyncMock(return_value=snapshot))
    pages = SimpleNamespace(get_page=AsyncMock(return_value=page))
    service = SimpleNamespace(observations=BinanceMarketObservationService(snapshots, pages))
    http = await get_market_observations(symbols="BTCUSDT,binance:usdm:BTCUSDT", extended=True, service=service)
    alert = ResearchAlertRuntime(research_repository=object(), market_query_service=object(), binance_market_service=object())
    value = await alert._resolve_value({"symbol": "BTC/USDT", "metric": "funding_rate_pct"}, snapshot=snapshot, market_page=page)
    rows = MarketScreenerService._filter(snapshot, page, {"market": "usdm"})
    assert value == http["BTCUSDT"]["funding_rate_pct"] == rows[0]["fundingRatePct"] == pytest.approx(0.01)
    assert http["BTCUSDT"]["price"] == 90
    assert http["BINANCE:USDM:BTCUSDT"]["price"] == 110
    assert await alert._resolve_value({"symbol": "BTC/USDT:PERPETUAL", "metric": "price"}, snapshot=snapshot, market_page=page) == 110


def _command(name="Momentum"):
    return SavedMarketScreenerCreateCommand.model_validate(
        {
            "name": name,
            "filters": {
                "market": "all",
                "quoteAsset": "usdt",
                "minPriceChangePct": 5,
                "minQuoteVolume": 1_000_000,
                "maxFundingRatePct": 0.1,
                "minBreakoutScore": 60,
                "limit": 25,
            },
        }
    )


def test_delete_screener_removes_runs_and_timeline_but_keeps_other_screeners(installed_database_runtime):
    from sqlalchemy import select
    from app.domain.research import ResearchRevisionConflictError
    from app.infra.db.schema import MarketScreenerRun, ResearchEvent, SavedMarketScreener

    repository=MarketScreenerRepository(installed_database_runtime)
    created=repository.create_screener({"name":"Delete", "description":"", "filters":{}})
    other=repository.create_screener({"name":"Keep", "description":"", "filters":{}})
    run=repository.save_run(created["id"],{"filters_snapshot":{},"result_items":[],"result_count":0,"snapshot_as_of":datetime(2026,1,1),"evaluated_at":datetime(2026,1,1)}, expected_version=created["version"])
    with pytest.raises(ResearchRevisionConflictError):
        repository.delete_screener(created["id"],2)
    repository.delete_screener(created["id"],1)
    with installed_database_runtime.session_scope() as session:
        assert session.get(SavedMarketScreener,created["id"]) is None
        assert session.get(MarketScreenerRun,run["id"]) is None
        assert session.get(SavedMarketScreener,other["id"]) is not None
        assert not list(session.scalars(select(ResearchEvent).where(ResearchEvent.entity_id==created["id"])))


def test_saved_screener_is_versioned_archivable_and_replays_as_of(installed_database_runtime):
    repository = MarketScreenerRepository(installed_database_runtime)
    service = MarketScreenerService(repository=repository, binance_market_service=object())
    created = service.create(_command())
    updated = service.update(
        created.id,
        SavedMarketScreenerUpdateCommand(
            expectedVersion=created.version,
            **_command("Momentum v2").model_dump(),
        ),
    )
    first_time = datetime(2026, 1, 1, 12)
    second_time = first_time + timedelta(days=1)
    repository.save_run(
        created.id,
        {
            "filters_snapshot": updated.filters.model_dump(),
            "result_items": [{"symbol": "BTCUSDT"}],
            "result_count": 1,
            "snapshot_as_of": first_time,
            "evaluated_at": first_time,
        },
        expected_version=updated.version,
    )
    repository.save_run(
        created.id,
        {
            "filters_snapshot": updated.filters.model_dump(),
            "result_items": [{"symbol": "ETHUSDT"}],
            "result_count": 1,
            "snapshot_as_of": second_time,
            "evaluated_at": second_time,
        },
        expected_version=updated.version,
    )

    replay = repository.get_run_as_of(created.id, first_time + timedelta(hours=1))
    assert replay["resultItems"][0]["symbol"] == "BTCUSDT"
    assert replay["historicalReplay"] is True

    archived = service.archive(created.id, ResearchArchiveCommand(expectedVersion=updated.version), archived=True)
    assert archived.archivedAt is not None


@pytest.mark.asyncio
async def test_unranked_symbol_is_enriched_and_missing_indicators_cannot_be_saved():
    from unittest.mock import AsyncMock
    from app.exceptions import ServiceUnavailableError
    from app.services.market.binance_market_observations import BinanceMarketObservations
    from app.services.research_alert_runtime import ResearchAlertRuntime

    data = {"usdm_ticker": {"items": [{"symbol": "BTCUSDT", "last_price": 110}]}}
    projection = BinanceMarketObservations(data)
    assert projection.metrics("BTCUSDT")["price"] is None
    assert projection.metrics("BTC/USDT:PERPETUAL")["price"] == 110
    data["spot_ticker"] = {"items": [{"symbol": "BTCUSDT", "last_price": 100}]}
    assert BinanceMarketObservations(data).metrics("OKX:SPOT:BTC-USDT")["price"] is None
    load = AsyncMock(return_value={"BTCUSDT":{"oi_change_1h_pct":3}})
    page = SimpleNamespace(updated_at=1, monitor=SimpleNamespace(items=[]), contract_boards={})
    market = SimpleNamespace(page=SimpleNamespace(get_ready_page=AsyncMock(return_value=page),
                             oi_enricher=SimpleNamespace(load_symbols=load)),
                             snapshot_service=SimpleNamespace(get_ready_snapshot=AsyncMock(return_value=data)))
    response = SimpleNamespace(status="fresh", indicators=SimpleNamespace(rsi=68))
    query = SimpleNamespace(get_realtime=AsyncMock(return_value=response))
    evaluator = ResearchAlertRuntime(research_repository=None, market_query_service=query, binance_market_service=market)
    rule = {"symbol":"BTC/USDT","metric":"rsi"}
    assert await evaluator._resolve_value(rule,snapshot=data,market_page=None) == 68
    service = MarketScreenerService(repository=None, market_query_service=query, binance_market_service=market)
    data["usdm_ticker"]["items"][0]["price_change_pct"] = 4
    data["usdm_ticker"]["items"].append({"symbol": "ETHUSDT", "price_change_pct": -2})
    filters = {"market":"usdm","minPriceChangePct":2,"minOiChange1hPct":1,"minRsi":0}
    assert (await service.preview(filters))["result_count"] == 1
    load.assert_awaited_once_with(["BTCUSDT"])
    response.status = "stale"
    assert await evaluator._resolve_value(rule,snapshot=data,market_page=None) is None
    with pytest.raises(ServiceUnavailableError, match="RSI"):
        await service.preview(filters)
    load.return_value = {}
    with pytest.raises(ServiceUnavailableError, match="持仓量"):
        await service.preview(filters)


def test_screener_filter_combines_snapshot_scores_funding_and_oi():
    snapshot = {
        "spot_ticker": {
            "items": [{"symbol": "BTCUSDT", "last_price": 100, "price_change_pct": 8, "quote_volume": 5_000_000}]
        },
        "usdm_ticker": {
            "items": [{"symbol": "ETHUSDT", "last_price": 50, "price_change_pct": 7, "quote_volume": 4_000_000}]
        },
        "usdm_mark": {"items": [{"symbol": "ETHUSDT", "funding_rate_pct": 0.02}]},
    }
    monitor = [
        SimpleNamespace(market="spot", symbol="BTCUSDT", natural_score=70, momentum_score=80, verdict="优先关注")
    ]
    contract = SimpleNamespace(symbol="ETHUSDT", oi_change_1h_pct=4)
    page = SimpleNamespace(
        monitor=SimpleNamespace(items=monitor), contract_boards={"oi": SimpleNamespace(items=[contract])}
    )
    filters = _command().filters.model_dump()

    result = MarketScreenerService._filter(snapshot, page, filters)

    assert [item["symbol"] for item in result] == ["BTCUSDT"]
    assert result[0]["breakoutScore"] == 80


class _RsiQuery:
    async def get_realtime(self, *, symbol, **_kwargs):
        values = {"BTC/USDT": 68.0, "ETH/USDT": 81.0}
        return SimpleNamespace(indicators=SimpleNamespace(rsi=values[symbol]))


class _Web3HeatRanks:
    async def get_web3_heat_rank_boards(self, **_kwargs):
        metrics = SimpleNamespace(
            percent_change_24h=12,
            volume_24h=2_000_000,
            smart_money_risk_level=2,
            price=0.5,
        )
        item = SimpleNamespace(
            symbol="TOKEN",
            contract_address="0xabc",
            chain_id="56",
            platform="bsc",
            heat_score=88,
            rank=3,
            metrics=metrics,
        )
        return SimpleNamespace(boards={"heat_score_desc": SimpleNamespace(items=[item])})


@pytest.mark.asyncio
async def test_screener_applies_rsi_and_web3_risk_filters():
    service = MarketScreenerService(
        repository=object(),
        binance_market_service=object(),
        market_query_service=_RsiQuery(),
        binance_web3_heat_rank_service=_Web3HeatRanks(),
    )
    exchange = await service._apply_rsi_filters(
        [{"symbol": "BTCUSDT"}, {"symbol": "ETHUSDT"}],
        {"quoteAsset": "USDT", "minRsi": 60, "maxRsi": 70},
    )
    web3 = await service._load_web3_items(
        {
            "includeWeb3": True,
            "web3ChainId": "56",
            "maxWeb3RiskLevel": 2,
            "symbols": [],
            "limit": 30,
        }
    )

    assert exchange == [{"symbol": "BTCUSDT", "rsi": 68.0}]
    assert web3[0]["contractAddress"] == "0xabc"
    assert web3[0]["web3RiskLevel"] == 2


@pytest.mark.asyncio
async def test_screener_filters_entire_universe_before_limit_and_saves_snapshot(installed_database_runtime):
    from app.contracts.research import MarketScreenerRunCommand
    from test.screener_support import full_universe_screener

    service = full_universe_screener(installed_database_runtime)
    created = service.create(SavedMarketScreenerCreateCommand(name="Full universe", filters={
        "market": "spot", "quoteAsset": "USDT", "minRsi": 70, "limit": 1}))
    result = await service.run(created.id, MarketScreenerRunCommand())
    assert [item["symbol"] for item in result.resultItems] == ["C0500USDT"]
    reopened = MarketScreenerRepository(installed_database_runtime).get_run_as_of(created.id, result.snapshotAsOf)
    assert reopened["resultItems"] == result.resultItems
    assert reopened["resultCount"] == 1


def test_screener_cli_saves_the_same_full_universe_result(installed_database_runtime, monkeypatch, capsys):
    import json
    import sys
    from unittest.mock import AsyncMock
    import scripts.research_cli as cli
    from test.screener_support import full_universe_screener

    service = full_universe_screener(installed_database_runtime)
    created = service.create(SavedMarketScreenerCreateCommand(name="CLI universe", filters={
        "market": "spot", "minRsi": 70, "limit": 1}))
    api = SimpleNamespace(market_screeners=service, market=SimpleNamespace(binance_intel=SimpleNamespace(start=AsyncMock())))
    runtime = SimpleNamespace(require_api=lambda: api, shutdown=AsyncMock())
    monkeypatch.setattr(cli, "build_app_runtime_services", lambda role: runtime)
    monkeypatch.setattr(sys, "argv", ["research_cli", "screener", created.id])
    assert cli.main() == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True
    assert [item["symbol"] for item in result["data"]["resultItems"]] == ["C0500USDT"]
    stored, total = MarketScreenerRepository(installed_database_runtime).list_runs(created.id, offset=0, limit=10)
    assert total == 1 and stored[0]["id"] == result["data"]["id"]


def test_screener_zero_change_sorts_ahead_of_negative_change():
    snapshot = {"spot_ticker": {"items": [
        {"symbol": symbol, "last_price": 100, "price_change_pct": change, "quote_volume": 1000}
        for symbol, change in (("FLATUSDT", 0), ("DOWNUSDT", -1))
    ]}}
    page = SimpleNamespace(monitor=SimpleNamespace(items=[]), contract_boards={})
    result = MarketScreenerService._filter(snapshot, page, {"market": "spot", "limit": 1})
    assert result[0]["symbol"] == "FLATUSDT"
