from datetime import datetime, timedelta, timezone

from app.domain.market.liquidity_definitions import SCORED_DEFINITIONS, SOURCE_DEFINITIONS
from app.domain.market.liquidity_scoring import LiquidityScoreEngine
from app.infra.persistence.market.history.database import MarketHistoryDatabase
from app.infra.persistence.market.history.macro_repository import IndicatorRepository
from app.services.market.liquidity import sync_liquidity_data
from app.services.market.history.liquidity_view import LiquidityView
from config import settings
from config.market_data import MarketDataConfig
import pytest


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
    # Even the H.8 data must predate the latest published banking week.
    rows = [(now - timedelta(days=67 - i), 100.0 + i) for i in range(50)]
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


@pytest.mark.parametrize("at,dollar,bank", [
    ("2026-12-14T21:14:59+00:00", "2026-12-04", "2026-12-02"),
    ("2026-12-14T21:15:00+00:00", "2026-12-11", "2026-12-02"),
    ("2026-12-18T21:15:00+00:00", "2026-12-11", "2026-12-09"),
    ("2026-09-07T21:15:00+00:00", "2026-08-28", "2026-08-26"),  # Labor Day
    ("2026-09-08T20:15:00+00:00", "2026-09-04", "2026-08-26"),
    ("2026-12-24T21:15:00+00:00", "2026-12-18", "2026-12-16"),  # Friday holiday
    ("2026-12-28T21:15:00+00:00", "2026-12-24", "2026-12-16"),
])
def test_observation_cutoffs_follow_new_york_release_times(at, dollar, bank):
    from app.domain.market.liquidity_freshness import release_dates

    assert [d.isoformat() for d in release_dates(datetime.fromisoformat(at))] == [dollar, bank]


def test_latest_release_and_missed_release_agree_across_health_detail_and_score(
    installed_database_runtime, tmp_path, monkeypatch,
):
    from app.services.market.history import liquidity_view
    from app.services.market.liquidity import LiquidityService, liquidity_definitions

    now = datetime(2026, 12, 14, 14, 0, tzinfo=timezone.utc)
    database = MarketHistoryDatabase(tmp_path, engine=installed_database_runtime.engine)
    repo = IndicatorRepository(database)
    repo.upsert_indicator_series(liquidity_definitions())
    bank = ("CASACBW027SBOG", "TLAACBW027SBOG")
    for key, lag in (("DXY", 10), (bank[0], 12), (bank[1], 12), ("DFII10", 5)):
        repo.upsert_indicator_observations(key, [
            {"observation_date": now.date() - timedelta(days=lag + offset), "value": 100.0 - offset}
            for offset in (14, 7, 0)
        ], source="fixture", retrieved_at=now, snapshot_hash="fixture-" + key)
    view = LiquidityView(MarketDataConfig.from_settings(settings), tmp_path, database)
    service = LiquidityService(database)
    for instant, missed in [(now, set()), (now.replace(hour=22), {"DXY"}),
                            (now.replace(day=18, hour=22), {"DXY", *bank})]:
        class Clock:
            @staticmethod
            def now(tz):
                return instant.astimezone(tz)
        monkeypatch.setattr(liquidity_view, "datetime", Clock)
        stale = set(view.health()["stale_sources"])
        assert stale & {"DXY", *bank} == missed
        assert "DFII10" in stale
        overview = service.build(as_of=instant)
        for key, source in (("DXY", "DXY"), ("BANK_CASH_BUFFER", bank[0])):
            detail = service.indicator_history(key, as_of=instant)
            assert detail["is_stale"] == (source in missed)
            assert detail["last_updated"][:10] == ("2026-12-04" if key == "DXY" else "2026-12-02")
            score = next(c for c in overview["components"] if c["indicator_id"] == key)
            assert score["missing_reason"] == ("stale" if source in missed else None)


def test_refresh_prefers_api_falls_back_per_series_and_reports_sources(installed_database_runtime, tmp_path, monkeypatch, caplog):
    from urllib.error import HTTPError
    from app.infra.market_data import http
    from app.services.market import liquidity
    from config.settings import AppSettings

    key = "b" * 32
    config = MarketDataConfig.from_settings(AppSettings(
        _env_file=None, FRED_API_KEY=key, MARKET_DATA_DIR=tmp_path, MARKET_DATA_MIN_FREE_BYTES=1,
    ))
    database = MarketHistoryDatabase(tmp_path, engine=installed_database_runtime.engine)
    selected = {"SOFR", "DFII10", "IORB"}
    monkeypatch.setattr(liquidity, "SOURCE_DEFINITIONS",
                        tuple(item for item in liquidity.SOURCE_DEFINITIONS if item.indicator_id in selected))
    monkeypatch.setattr("app.infra.market_data.fred_client.shutil.which", lambda _: None)
    calls = []

    def api(self, url, params, headers):
        assert params["api_key"] == key
        if params["series_id"] != "DFII10":
            raise HTTPError(url, 403, key, {}, None)
        return {"observations": [{"date": "2026-12-10", "value": "2.25"}]}

    def csv(self, url, params, headers):
        assert "api_key" not in params
        calls.append(params["id"])
        if params["id"] == "IORB":
            raise TimeoutError(key)
        return b"observation_date,SOFR\n2026-12-10,3.5\n"

    monkeypatch.setattr(http.UrllibJsonTransport, "get_json", api)
    monkeypatch.setattr(http.UrllibJsonTransport, "get_bytes", csv)
    result = sync_liquidity_data(database, config)
    assert sorted(calls) == ["IORB", "SOFR"]
    assert result["sources"] == {"fred-api": 1, "fred-public": 1}
    assert result["fred_api_failures"] == {"SOFR": "HTTP 403", "IORB": "HTTP 403"}
    assert result["status"] == "warning" and result["errors"][0]["indicator_id"] == "IORB"
    assert caplog.text.count("美元流动性刷新") == 1
    assert key not in caplog.text and key not in str(result)


def test_fred_public_feed_uses_working_stdlib_transport_and_keeps_injection(monkeypatch):
    from app.infra.market_data import fred_client
    from app.services.market.liquidity import PublicLiquidityClient
    from app.infra.market_data.http import UrllibJsonTransport

    monkeypatch.setattr(fred_client.shutil, "which", lambda name: None)
    assert type(PublicLiquidityClient()._fred.transport) is UrllibJsonTransport
    transport = object()
    client = PublicLiquidityClient(transport)
    assert client.transport is client._fred.transport is transport


def test_fred_csv_curl_discards_failed_download_and_bounds_stream(monkeypatch):
    from io import BytesIO
    from unittest.mock import MagicMock
    from app.infra.market_data import fred_client
    from app.infra.structured_data import StructuredDataError
    from app.services.market.liquidity import PublicLiquidityClient

    command = MagicMock()
    process = command.return_value.__enter__.return_value
    monkeypatch.setattr(fred_client.subprocess, "Popen", command)
    monkeypatch.setattr(fred_client.sys, "platform", "linux")
    monkeypatch.setattr(fred_client.shutil, "which", lambda name: "/usr/bin/curl")
    fallback = MagicMock(return_value=b"observation_date,DFII10\n2026-12-10,3.5\n")
    monkeypatch.setattr(fred_client.UrllibJsonTransport, "get_bytes", fallback)
    client = PublicLiquidityClient()
    end = datetime(2026, 12, 14).date()
    process.stdout = BytesIO(b"observation_date,DFII10\n2026-12-10,2.5\n")
    process.wait.return_value = 0
    assert client.fetch_fred("DFII10", end - timedelta(days=7), end)[0]["value"] == 2.5
    args = command.call_args.args[0]
    assert args[:2] == ["/usr/bin/curl", "-q"] and "--max-time" in args
    assert args[-1] == "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFII10&cosd=2026-12-07&coed=2026-12-14"
    fallback.assert_not_called()
    process.wait.return_value = 28
    process.stdout = BytesIO(b"observation_date,DFII10\n2026-12-10,1")
    assert client.fetch_fred("DFII10", end - timedelta(days=7), end)[0]["value"] == 3.5
    fallback.assert_called_once()
    process.stdout = BytesIO(b"too long")
    with pytest.raises(StructuredDataError):
        client._fred.transport.get_bytes(client._fred.csv_url, max_response_bytes=3)
    fallback.assert_called_once()


def _liquidity_points(*, reserve_slope=1000.0, fed_slope=2000.0, onrrp=300.0, spread=-5.0):
    now = datetime(2026, 12, 10, tzinfo=timezone.utc)
    rows = range(150)
    points = {
        "FED_BALANCE": [(now - timedelta(days=149-i), 6_000_000.0 + i*fed_slope) for i in rows],
        "RESERVES": [(now - timedelta(days=149-i), 3_000_000.0 + i*reserve_slope) for i in rows],
    }
    for key, value in {"TGA": 500_000.0, "ONRRP": onrrp, "SOFR_IORB": spread,
                       "IORB": 3.9, "SRF_USAGE": 0.005, "VIX": 20, "HY_SPREAD": 3.5, "US10Y_REAL": 2.5}.items():
        points[key] = [(now - timedelta(days=149-i), value) for i in rows]
    return now, points


@pytest.mark.parametrize("new_rate", [3.65, 4.15])
def test_spread_cannot_mix_old_sofr_with_new_policy_rate(new_rate):
    from app.services.market.liquidity import LiquiditySeriesBuilder
    now = datetime(2026, 12, 10, tzinfo=timezone.utc)
    def row(at, value):
        return {"timestamp": at, "value": value}
    common = now - timedelta(days=2)
    result = LiquiditySeriesBuilder().with_derived_indicators({
        "SOFR": [row(common, 3.91)],
        "IORB": [row(common, 3.90), row(now, new_rate)],
    })["SOFR_IORB"]
    assert len(result) == 1
    assert result[0]["timestamp"] == common
    assert result[0]["value"] == pytest.approx(1.0)
    assert result[0]["source_dates"] == {"SOFR": "2026-12-08", "IORB": "2026-12-08"}


def test_net_proxy_retains_source_dates_and_stops_carrying_expired_sources():
    from app.services.market.liquidity import LiquiditySeriesBuilder, LiquidityService
    from app.domain.market.liquidity_definitions import DEFINITION_BY_ID
    now = datetime(2026, 12, 10, tzinfo=timezone.utc)
    def row(at, value):
        return {"timestamp": at, "value": value}
    history = LiquiditySeriesBuilder().with_derived_indicators({
        "FED_BALANCE": [row(now-timedelta(days=8), 6_000_000)],
        "TGA": [row(now, 800_000), row(now+timedelta(days=8), 850_000)],
        "ONRRP": [row(now, 0.281), row(now+timedelta(days=8), 0.282)],
    })["NET_LIQUIDITY"]
    assert len(history) == 1
    assert history[0]["value"] == pytest.approx(5_199_719)
    assert history[0]["source_dates"]["FED_BALANCE"] == "2026-12-02"
    payload = LiquidityService._indicator_payload(DEFINITION_BY_ID["NET_LIQUIDITY"], history, now+timedelta(days=3))
    assert payload["is_stale"]  # Derived timestamp must not hide an expired Fed input.


def test_onrrp_balance_cannot_generate_a_persistent_easing_score():
    from app.domain.market.liquidity_definitions import DEFINITION_BY_ID, SCORED_IDS
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    assert "ONRRP" not in SCORED_IDS
    assert not DEFINITION_BY_ID["ONRRP"].is_scored
    now, points = _liquidity_points(reserve_slope=0, fed_slope=0, onrrp=0.281)
    assessment = LiquidityAssessment(points, now).build(change_days=30)
    assert assessment["state_code"] == "thin_buffer"
    assert assessment["metrics"]["onrrp"]["delta"] == 0
    assert assessment["buffer_ratio_pct"] < 1
    base = LiquidityScoreEngine().composite_at(now, points, change_days=30)
    points["ONRRP"] = [(at, 1000.0) for at, _ in points["ONRRP"]]
    assert LiquidityScoreEngine().composite_at(now, points, change_days=30)["score"] == base["score"]


@pytest.mark.parametrize("rank", [0, 10, 19, 50, 99])
def test_historical_rank_never_claims_a_liquidity_regime(rank):
    label, _ = LiquidityScoreEngine.state(rank)
    assert "历史压力" in label
    assert "宽松" not in label and "收紧" not in label


@pytest.mark.parametrize("spread,expected", [(-5, "improving"), (1, "mixed"), (12, "funding_pressure"), (30, "funding_pressure")])
def test_environment_needs_agreeing_supply_and_funding_evidence(spread, expected):
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points(spread=spread)
    assert LiquidityAssessment(points, now).build(change_days=30)["state_code"] == expected


def test_short_term_improvement_does_not_erase_longer_term_contraction():
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points()
    for key in ("RESERVES", "FED_BALANCE"):
        points[key] = [(at, value+500_000 if at < now-timedelta(days=40) else value) for at, value in points[key]]
    result = LiquidityAssessment(points, now).build(change_days=30)
    assert result["metrics"]["reserves"]["delta"] > 0
    assert result["metrics"]["reserves90"]["delta"] < 0
    assert result["state_code"] == "mixed"


def test_missing_baselines_or_expired_core_data_block_complete_assessment():
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points()
    points["RESERVES"] = points["RESERVES"][-2:]
    result = LiquidityAssessment(points, now).build(change_days=30)
    assert result["state_code"] == "insufficient"
    assert result["metrics"]["reserves"]["delta"] is None
    points["RESERVES"] = [(now-timedelta(days=15), 3_000_000)]
    assert LiquidityAssessment(points, now).build(change_days=30)["quality"] == "partial"


@pytest.mark.parametrize("new_rate", [3.65, 4.15])
def test_policy_change_requires_a_new_matching_funding_observation(new_rate):
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points()
    points["SOFR_IORB"] = points["SOFR_IORB"][:-2]
    points["IORB"][-1] = (now, new_rate)
    result = LiquidityAssessment(points, now).build(change_days=30)
    assert result["policy_transition"]
    assert result["quality"] == "policy_transition"
    assert result["state_code"] != "improving"
    assert result["metrics"]["spread"]["date"] == "2026-12-08"
    assert result["metrics"]["spread"]["change_pct"] is None


def test_onrrp_flow_enters_the_net_proxy_once_and_does_not_prove_general_easing():
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points(reserve_slope=0, fed_slope=0)
    points["ONRRP"] = [(at, 500.0-i) for i, (at, _) in enumerate(points["ONRRP"])]
    result = LiquidityAssessment(points, now).build(change_days=30)
    assert result["metrics"]["onrrp"]["delta"] == -30.0  # billions
    assert result["metrics"]["net"]["delta"] == 30_000.0  # millions
    assert result["metrics"]["reserves"]["delta"] == 0
    assert result["state_code"] == "mixed"


def test_future_observations_cannot_change_current_assessment_or_indicator_score():
    from app.domain.market.liquidity_assessment import LiquidityAssessment
    now, points = _liquidity_points()
    before = LiquidityAssessment(points, now).build(change_days=30)
    definition = next(item for item in SCORED_DEFINITIONS if item.indicator_id == "FED_BALANCE")
    engine = LiquidityScoreEngine()
    score = engine._indicator_score(definition, points["FED_BALANCE"], now, change_days=30)
    for rows in points.values():
        rows.append((now+timedelta(days=1), 99_999_999))
    assert LiquidityAssessment(points, now).build(change_days=30) == before
    assert engine._indicator_score(definition, points["FED_BALANCE"], now, change_days=30) == score


def test_overview_contract_carries_assessment_and_same_date_spread(installed_database_runtime, tmp_path):
    from app.contracts.dto.market_data import SignalLabLiquidityResponse
    from app.services.market.liquidity import LiquidityService, liquidity_definitions
    now, points = _liquidity_points()
    points["SOFR"] = [(at, 3.85) for at, _ in points["IORB"]]
    points["RPONTSYD"] = points["SRF_USAGE"]
    database = MarketHistoryDatabase(tmp_path, engine=installed_database_runtime.engine)
    repository = IndicatorRepository(database)
    repository.upsert_indicator_series(liquidity_definitions())
    for definition in SOURCE_DEFINITIONS:
        repository.upsert_indicator_observations(definition.indicator_id, [
            {"observation_date": at.date(), "value": value} for at, value in points.get(definition.indicator_id, [])
        ], source="fixture", retrieved_at=now, snapshot_hash="fixture")
    raw = LiquidityService(database).build(as_of=now)
    response = SignalLabLiquidityResponse.model_validate(raw).model_dump()
    assert response["assessment"]["state_code"] == "improving"
    assert response["state"] == "供给改善，融资平稳"
    assert not any(c["indicator_id"] == "ONRRP" for c in response["components"])
    assert next(i for i in response["indicators"] if i["indicator_id"] == "SOFR_IORB")["source_dates"] == {"SOFR": "2026-12-10", "IORB": "2026-12-10"}
