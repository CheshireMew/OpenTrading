from datetime import datetime, timedelta

from app.domain.market.indicator_catalog import MARKET_INDICATOR_META
from app.infra.persistence.data_health_repository import DataHealthRepository
from app.infra.persistence.market.indicator_repository import MarketIndicatorRepository
from app.services.data_health_service import DataHealthService
from app.services.market.indicator_service import IndicatorService
from app.services.market_scheduler_runtime import _build_indicator_providers
from config.settings import AppSettings


def test_retired_macro_history_is_preserved_but_not_served_or_monitored(installed_database_runtime):
    repository = MarketIndicatorRepository(database_runtime=installed_database_runtime)
    now = datetime.now()
    retired = {"US10Y", "US02Y", "FED_RATE", "NASDAQ", "WTI", "GOLD"}
    repository.upsert_points([
        {"indicator_id": indicator_id, "timestamp": now - timedelta(days=300), "value": 1.0}
        for indicator_id in retired
    ], {indicator_id: (indicator_id, "Macro", "%") for indicator_id in retired})
    repository.upsert_points([
        {"indicator_id": "FEAR_GREED", "timestamp": now, "value": 55.0},
    ], MARKET_INDICATOR_META)

    service = IndicatorService(repository)
    assert [item.indicator_id for item in service.get_indicators(None, 365)] == ["FEAR_GREED"]
    assert service.get_indicators("Macro", 365) == []
    assert len(repository.get_history_points(list(retired))) == len(retired)

    snapshot = DataHealthRepository(installed_database_runtime).snapshot()
    assert [row["indicatorId"] for row in snapshot["indicators"]] == ["FEAR_GREED"]
    health = DataHealthService._indicator_source(snapshot, now)
    assert health.status == "ready"
    assert health.recordCount == 1


def test_background_collection_only_builds_current_signal_providers():
    assert {type(provider).__name__ for provider in _build_indicator_providers()} == {
        "OnchainProvider", "SentimentProvider", "TechCalculatorProvider",
    }
    # Only the history client's credential remains; retired macro collection
    # settings do not return to the background indicator job.
    assert {name for name in AppSettings.model_fields if name.startswith("FRED_")} == {"FRED_API_KEY"}


def test_local_fred_key_is_verified_before_save_and_visible_to_existing_clients(api_harness, tmp_path, monkeypatch):
    from urllib.error import HTTPError
    from app.infra.market_data.fred_client import FredObservationClient
    from app.services.chart_pine_data import ChartPineData
    from config import fred
    from config.market_data import MarketDataConfig

    path = tmp_path / ".env"
    monkeypatch.setattr(fred, "ENV_PATH", path)
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    path.write_text("# unrelated\nAPI_PORT=9000\nFRED_API_KEY=" + "a" * 32 + "\n", encoding="utf-8")
    config = MarketDataConfig.load()
    pine = ChartPineData()
    calls = []

    def verify(self, series, start, end):
        calls.append((self.api_key, series))
        if self.api_key == "e" * 32:
            raise HTTPError("https://api.stlouisfed.org/", 400, self.api_key, {}, None)
        return {"observations": [{"value": "1.25"}]}, "series_observations_api"

    monkeypatch.setattr(FredObservationClient, "fetch_latest", verify)
    client = api_harness["client"]
    url = "/api/v1/fred-api-config"
    response = client.get(url)
    assert response.json() == {"configured": True, "managedByEnvironment": False}
    assert response.headers["cache-control"] == "no-store"
    assert client.get(url + "/check").status_code == 200
    assert calls == [("a" * 32, "DFII10")]
    assert client.put(url, json={"apiKey": "b" * 32}, headers={"Origin": "https://example.com"}).status_code == 403
    assert client.put(url, json={"apiKey": " "}).status_code == 400
    failed = client.put(url, json={"apiKey": "e" * 32})
    assert failed.status_code == 400 and "e" * 32 not in failed.text
    assert config.current_fred_key() == "a" * 32
    saved = client.put(url, json={"apiKey": "b" * 32})
    assert saved.status_code == 200 and "b" * 32 not in saved.text
    assert config.current_fred_key() == pine.client.fred.api_key == "b" * 32
    assert path.read_text(encoding="utf-8").startswith("# unrelated\nAPI_PORT=9000\n")
    assert client.put(url, json={"apiKey": ""}).json()["configured"] is False
    assert config.current_fred_key() == pine.client.fred.api_key == ""
    monkeypatch.setenv("FRED_API_KEY", "c" * 32)
    assert client.get(url).json() == {"configured": True, "managedByEnvironment": True}
    assert client.put(url, json={"apiKey": ""}).status_code == 409
    assert config.current_fred_key() == "c" * 32
