from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from app.infra.persistence.market.history import MarketHistoryDatabase
from app.infra.persistence.market.history.macro_repository import IndicatorRepository
from app.main import create_app
from app.services.market.history.liquidity_view import LiquidityView
from app.services.market.liquidity import LiquidityService, liquidity_definitions
from config.market_data import MarketDataConfig


def test_detail_reads_full_history_and_derived_series_without_rebuilding_scores(installed_database_runtime, tmp_path, monkeypatch):
    database = MarketHistoryDatabase(tmp_path / "market", engine=installed_database_runtime.engine)
    repository = IndicatorRepository(database)
    repository.upsert_indicator_series(liquidity_definitions())
    now = datetime(2026, 11, 29, tzinfo=timezone.utc)
    for indicator_id, value in {"TGA": 900.0, "SOFR": 4.6, "IORB": 4.5, "FED_BALANCE": 6700.0, "ONRRP": 0.35}.items():
        repository.upsert_indicator_observations(indicator_id, [
            {"observation_date": (now - timedelta(days=400 - index)).date(), "value": value + (index * 0.01 if indicator_id == "TGA" else 0)}
            for index in range(400)
        ], source="fixture", retrieved_at=now, snapshot_hash=f"fixture-{indicator_id}")
    service = LiquidityService(database)
    monkeypatch.setattr(service.score_engine, "composite_snapshot_and_history", lambda *args, **kwargs: pytest.fail("Detail must not rebuild pressure scores"))
    queries = []
    original = service._indicators.indicator_history
    monkeypatch.setattr(service._indicators, "indicator_history", lambda ids, **kwargs: (queries.append(tuple(ids)), original(ids, **kwargs))[1])

    detail = service.indicator_history("TGA", days=365, as_of=now)
    assert len(detail["history"]) == 365
    assert detail["history"][0]["date"] == (now - timedelta(days=365)).date().isoformat()
    assert detail["current_value"] == pytest.approx(903.99)
    assert detail["unit"] == "M USD"
    assert detail["data_lag_days"] == 1
    assert queries == [("TGA",)]
    overview = service._indicator_payloads({"TGA": original(["TGA"])["TGA"]}, now - timedelta(days=365), now)
    assert len(next(item for item in overview if item["indicator_id"] == "TGA")["history"]) == 50

    spread = service.indicator_history("SOFR_IORB", days=180, as_of=now)
    assert len(spread["history"]) == 180
    assert spread["unit"] == "bp"
    assert all(item["value"] == pytest.approx(10.0) for item in spread["history"])
    assert queries[-1] == ("SOFR", "IORB")
    net = service.indicator_history("NET_LIQUIDITY", days=1095, as_of=now)
    assert len(net["history"]) == 400
    assert net["current_value"] == pytest.approx(6700 - 903.99 - 350)
    assert not net["is_scored"]
    assert queries[-1] == ("FED_BALANCE", "TGA", "ONRRP")
    assert service.indicator_history("M2", as_of=now)["history"] == []
    with pytest.raises(ValueError, match="Unknown liquidity indicator"):
        service.indicator_history("not-an-indicator", as_of=now)


@pytest.mark.parametrize("public", [False, True])
def test_indicator_detail_route_returns_readable_history_and_validates_range(installed_database_runtime, tmp_path, monkeypatch, public):
    from config import settings

    monkeypatch.setattr(settings, "PUBLIC_SITE", public)
    database = MarketHistoryDatabase(tmp_path / "market", engine=installed_database_runtime.engine)
    view = LiquidityView(MarketDataConfig.from_settings(settings), database.root, database)
    app = create_app("api")
    app.state.runtime_services = SimpleNamespace(infra=SimpleNamespace(market_data=SimpleNamespace(views=SimpleNamespace(liquidity=view))))
    client = TestClient(app, base_url="https://trade.blacknico.com")
    response = client.get("/api/v1/signal-lab/liquidity/indicator", params={"indicator_id": "M2", "days": 1825})
    assert response.status_code == 200, response.text
    assert response.json()["indicator_id"] == "M2"
    assert response.json()["history"] == []
    assert client.get("/api/v1/signal-lab/liquidity/indicator?indicator_id=M2&days=4000").status_code == 422
    assert client.get("/api/v1/signal-lab/liquidity/indicator?indicator_id=invalid").status_code == 400
