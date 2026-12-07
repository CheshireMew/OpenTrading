from datetime import datetime, timedelta, timezone

from app.domain.market.liquidity_definitions import SCORED_DEFINITIONS, SOURCE_DEFINITIONS
from app.domain.market.liquidity_scoring import LiquidityScoreEngine
from app.infra.persistence.market.history.database import MarketHistoryDatabase
from app.infra.persistence.market.history.macro_repository import IndicatorRepository
from app.services.market.liquidity import sync_liquidity_data
from app.services.market.history.liquidity_view import LiquidityView
from config import settings
from config.market_data import MarketDataConfig


def test_refresh_commits_available_sources_and_job_reports_partial_failures(installed_database_runtime, tmp_path, monkeypatch):
    import app.services.market.liquidity as module
    import app.services.market.history_jobs as jobs

    database = MarketHistoryDatabase(tmp_path, engine=installed_database_runtime.engine)
    config = MarketDataConfig.from_settings(settings)
    now = datetime(2026, 12, 7, tzinfo=timezone.utc)
    calls = []

    class Client:
        def fetch_fred(self, series, start, end):
            calls.append(series)
            if series == "WALCL":
                raise TimeoutError("controlled FRED timeout")
            return [{"observation_date": now.date(), "value": 4.0}]

        def fetch_tga(self, start, end):
            calls.append("TGA")
            return [{"observation_date": now.date(), "value": 900.0}]

    result = sync_liquidity_data(database, config, Client(), end=now.date(), retrieved_at=now)
    assert len(calls) == len(SOURCE_DEFINITIONS)
    assert result["status"] == "warning" and result["series_count"] == len(SOURCE_DEFINITIONS) - 1
    assert result["errors"] == [{"indicator_id": "FED_BALANCE", "error_type": "TimeoutError", "message": "FED_BALANCE: TimeoutError"}]
    saved = IndicatorRepository(database).indicator_history(["TGA", "ONRRP", "FED_BALANCE"])
    assert saved["TGA"][-1]["value"] == 900 and saved["ONRRP"][-1]["value"] == 4
    assert not saved["FED_BALANCE"]
    monkeypatch.setattr(jobs, "sync_liquidity_data", lambda *args: result)
    job = jobs.JobScheduler(config, database)
    job.ensure_preset(jobs.LIQUIDITY_REFRESH_JOB)
    completed = job.run(jobs.LIQUIDITY_REFRESH_JOB.job_id)
    assert completed.status == "warning" and "FED_BALANCE" in completed.summary
    assert completed.details["errors"][0]["indicator_id"] == "FED_BALANCE"
    monkeypatch.setattr(module, "SOURCE_DEFINITIONS", SOURCE_DEFINITIONS[:1])
    failed = sync_liquidity_data(database, config, Client(), end=now.date(), retrieved_at=now)
    assert failed["status"] == "error" and failed["series_count"] == 0


def test_stale_inputs_do_not_contribute_to_current_score_but_keep_dated_history():
    now = datetime(2026, 12, 7, tzinfo=timezone.utc)
    rows = [(now - timedelta(days=60 - i), 100.0 + i) for i in range(50)]
    points = {item.indicator_id: rows for item in SCORED_DEFINITIONS}
    engine = LiquidityScoreEngine()
    current, history = engine.composite_snapshot_and_history(points, as_of=now, history_start=now - timedelta(days=60), change_days=30)
    assert current["score"] is None and current["coverage"] == 0
    assert all(item["missing_reason"] == "stale" and item["effective_weight"] == 0 for item in current["components"])
    assert history and all(item["date"] <= now for item in history)
    points["VIX"] = [*rows, (now, 180.0)]
    current = engine.composite_at(now, points, change_days=30)
    assert current["score"] is not None and 0 < current["coverage"] < 100
    assert [item["indicator_id"] for item in current["components"] if item["effective_weight"]] == ["VIX"]


def test_liquidity_health_reports_stale_sources_without_generating_scores(installed_database_runtime, tmp_path):
    database = MarketHistoryDatabase(tmp_path, engine=installed_database_runtime.engine)
    view = LiquidityView(MarketDataConfig.from_settings(settings), tmp_path, database)
    health = view.health()
    assert health["status"] == "degraded" and "FED_BALANCE" in health["stale_sources"]


def test_fred_public_feed_uses_working_stdlib_transport_and_keeps_injection():
    from app.services.market.liquidity import PublicLiquidityClient
    from app.infra.market_data.http import UrllibJsonTransport

    assert type(PublicLiquidityClient()._fred.transport) is UrllibJsonTransport
    transport = object()
    client = PublicLiquidityClient(transport)
    assert client.transport is client._fred.transport is transport
