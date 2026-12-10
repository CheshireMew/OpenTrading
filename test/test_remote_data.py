from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from app.infra.persistence.remote_data_cache import RemoteDataCache
from app.infra.remote_data import RemoteDataGateway
from app.main import create_app
from config import settings
from config.settings import AppSettings


def test_remote_health_does_not_report_an_unused_collector_as_failed(monkeypatch):
    from datetime import datetime,timedelta
    from app.services.data_health_service import DataHealthService
    from app.infra.persistence.runtime_status_repository import MARKET_INDICATORS_COMPONENT
    monkeypatch.setattr(settings, 'REMOTE_DATA_SERVER_URL', 'https://shared.example')
    now=datetime(2026,12,10)
    row=dict(component=MARKET_INDICATORS_COMPONENT,heartbeatAt=now-timedelta(hours=1),status='stopped',
        lastSuccessAt=None,lastFailureAt=None,nextRunAt=None,errorDetail=None,errorCode=None)
    result=DataHealthService._runtime_sources({'runtime':[row]},now)
    assert result[0].status=='empty' and '服务器数据模式' in result[0].detail


@pytest.mark.asyncio
async def test_remote_scheduler_skips_unrequested_indicators_and_keeps_explicit_collectors(monkeypatch):
    from app.services.market_scheduler_runtime import MarketSchedulerRuntime
    monkeypatch.setattr(settings, 'REMOTE_DATA_SERVER_URL', 'https://shared.example')
    monkeypatch.setattr('app.services.market_scheduler_runtime._build_indicator_providers',
        lambda: pytest.fail('Unused remote-mode indicator providers must not be created'))
    started=[]
    async def start(): started.append(True)
    async def stop(): pass
    runtime=MarketSchedulerRuntime(indicator_repository=object(),cleanup_old_data=lambda:None,
        derivatives_collector=SimpleNamespace(start=start,shutdown=stop))
    try:
        await runtime.start()
        assert runtime._bootstrap_task is None and runtime._job is None
        assert runtime.scheduler.get_job('fetch_market_indicators') is None
        assert started == [True]
    finally:
        await runtime.shutdown()


@pytest.mark.asyncio
async def test_periodic_refresh_skips_old_windows_and_post_calculations_and_advances_one_shared_chart_head(tmp_path):
    now, calls = [1_800_000_000.0], []
    def server(request):
        calls.append(request)
        return httpx.Response(200, json={'accounts': [], 'points': [], 'value': len(calls)})
    gateway = RemoteDataGateway('https://shared.example', RemoteDataCache(tmp_path/'cache.sqlite3'),
        clock=lambda: now[0], transport=httpx.MockTransport(server))
    try:
        await gateway.start()
        for index in range(20):
            await gateway.read('GET', '/api/v1/chart-workspace/bars',
                f'symbol=BTCUSDT&timeframe=1m&end={1700000000000 + index*60000}', b'', 'chart_bars')
        calculation = ('POST', '/api/v1/tools/dca/simulate', '', b'{"days":365}', 'dca_simulate')
        await gateway.read(*calculation)
        async def head():
            return await gateway.read('GET', '/api/v1/chart-workspace/bars',
                f'symbol=BTCUSDT&timeframe=1m&end={int(now[0]*1000)}', b'', 'chart_bars')
        first = (await head()).body
        now[0] += 10
        assert (await head()).body == first  # wall-clock URLs share a snapshot
        before = len(calls)
        now[0] += 1800
        await gateway.update()
        refreshed = calls[before:]
        assert len(refreshed) == 4  # three ledger reads and one chart head
        assert all(request.method == 'GET' for request in refreshed)
        bars = [request for request in refreshed if request.url.path.endswith('/bars')]
        assert len(bars) == 1 and int(bars[0].url.params['end']) == int(now[0]*1000)
        await gateway.read(*calculation)  # explicit demand may recompute stale input
        assert len(calls) == before + 5
    finally:
        await gateway.close()


@pytest.fixture
def remote_app(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "REMOTE_DATA_SERVER_URL", "https://shared.example")
    app = create_app("api")
    assert app.state.remote_data.refresh_seconds == 1800
    return app


@pytest.mark.asyncio
async def test_shared_routes_cache_server_results_and_leave_private_routes_local(remote_app):
    calls = []

    def server(request):
        calls.append(request)
        assert "authorization" not in request.headers and "cookie" not in request.headers
        if request.url.path == "/api/v1/strategy-comparison":
            return httpx.Response(200, json={"status": "running", "updated_at": 1000, "can_start": True,
                                           "can_stop": True, "last_error": None, "accounts": []})
        if request.url.path.endswith("/bars"):
            return httpx.Response(200, json={"bars": [{"time": 1, "close": 123}]})
        return httpx.Response(200, json={"items": []})

    gateway = remote_app.state.remote_data
    gateway.transport = httpx.MockTransport(server)
    remote_app.add_api_route("/local-records", lambda: {"local": True})
    remote_app.router.routes.insert(0, remote_app.router.routes.pop())
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=remote_app), base_url="http://local") as client:
            first = await client.get("/api/v1/strategy-comparison", headers={"Authorization": "local-secret", "Cookie": "local=secret"})
            assert first.status_code == 200
            assert first.json()["refresh_interval_seconds"] == 1800
            assert first.json()["can_start"] is False and first.json()["can_stop"] is False
            assert first.headers["x-opentrading-data-source"] == "https://shared.example"
            assert (await client.get("/api/v1/strategy-comparison")).content == first.content
            assert len(calls) == 1
            bars = "/api/v1/chart-workspace/bars?symbol=binance%3Aspot%3ABTCUSDT&timeframe=4h&limit=20"
            assert (await client.get(bars)).json()["bars"][0]["close"] == 123
            assert (await client.get(bars)).status_code == 200
            assert len(calls) == 2
            for action in ("start", "stop"):
                blocked = await client.post("/api/v1/strategy-comparison/" + action, json={})
                assert blocked.status_code == 409 and "服务器" in blocked.json()["detail"]
            assert (await client.get("/local-records")).json() == {"local": True}
            assert (await client.get("/api/v1/tools/contract")).status_code == 200
            assert len(calls) == 2
    finally:
        await gateway.close()


@pytest.mark.asyncio
async def test_startup_refreshes_saved_ledger_once_and_periodic_update_is_the_only_later_refresh(tmp_path):
    now, version, calls = [0.0], [1], []
    tick, waiting, updated = asyncio.Event(), asyncio.Event(), asyncio.Event()
    intervals = []

    async def sleep(seconds):
        intervals.append(seconds)
        waiting.set()
        await tick.wait()
        tick.clear()

    def server(request):
        calls.append(str(request.url))
        if len(calls) == 7:
            updated.set()
        return httpx.Response(200, json={"version": version[0], "accounts": []})

    cache = RemoteDataCache(tmp_path / "cache.sqlite3")
    gateway = RemoteDataGateway("https://shared.example", cache, clock=lambda: now[0], transport=httpx.MockTransport(server))
    request = ("GET", "/api/v1/strategy-comparison", "", b"", "get_strategy_comparison")
    await gateway.read(*request)
    assert len(calls) == 1
    await gateway.close()
    version[0] = 2
    restarted = RemoteDataGateway("https://shared.example", cache, clock=lambda: now[0],
                                  transport=httpx.MockTransport(server), sleep=sleep)
    try:
        await restarted.start()
        assert len(calls) == 4  # status, curve and fills are pulled at each launch.
        await asyncio.wait_for(waiting.wait(), timeout=3)
        assert intervals == [1800]
        assert json.loads((await restarted.read(*request)).body)["version"] == 2
        now[0] = 1799
        version[0] = 3
        await restarted.read(*request)
        assert len(calls) == 4
        now[0] = 1800
        tick.set()
        await asyncio.wait_for(updated.wait(), timeout=3)
        # Observe the completed cache commit, rather than only the mock response.
        await asyncio.gather(*list(restarted.inflight.values()))
        assert len(calls) == 7
        assert json.loads((await restarted.read(*request)).body)["version"] == 3
        assert restarted.periodic is not None and not restarted.periodic.done()
    finally:
        await restarted.close()
    assert restarted.periodic is None and not restarted.inflight


@pytest.mark.asyncio
async def test_failure_keeps_snapshot_throttles_retries_and_recovers(tmp_path):
    now, failing, calls = [100.0], [False], []

    def server(request):
        calls.append(request)
        if failing[0]:
            raise httpx.ConnectError("offline", request=request)
        return httpx.Response(200, json={"status": "running", "last_error": None, "accounts": []})

    gateway = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path / "cache.sqlite3"),
                                clock=lambda: now[0], transport=httpx.MockTransport(server))
    request = ("GET", "/api/v1/strategy-comparison", "", b"", "get_strategy_comparison")
    try:
        await gateway.read(*request)
        failing[0] = True
        now[0] += 1800
        stale = await gateway.read(*request)
        assert stale.status_code == 200 and stale.headers["x-opentrading-data-stale"] == "true"
        assert "更新失败" in json.loads(stale.body)["last_error"]
        assert (await gateway.read(*request)).body == stale.body
        assert len(calls) == 2
        missing = await gateway.read("GET", "/api/v1/chart-workspace/quotes", "symbols=BTCUSDT", b"", "chart_quotes")
        assert missing.status_code == 503
        now[0] += 1800
        failing[0] = False
        recovered = await gateway.read(*request)
        assert recovered.headers["x-opentrading-data-stale"] == "false"
        assert json.loads(recovered.body)["last_error"] is None
    finally:
        await gateway.close()


@pytest.mark.asyncio
async def test_concurrent_reads_share_one_fetch_and_observer_cancellation_keeps_the_update(tmp_path):
    started, finish, calls = asyncio.Event(), asyncio.Event(), []

    async def server(request):
        calls.append(request)
        started.set()
        await finish.wait()
        return httpx.Response(200, json={"points": [1]})

    gateway = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path / "cache.sqlite3"),
                                transport=httpx.MockTransport(server))
    request = ("GET", "/api/v1/strategy-comparison/curve", "", b"", "get_strategy_comparison_curve")
    first = asyncio.create_task(gateway.read(*request))
    try:
        await started.wait()
        second = asyncio.create_task(gateway.read(*request))
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        finish.set()
        assert json.loads((await second).body) == {"points": [1]}
        assert len(calls) == 1
        assert json.loads((await gateway.read(*request)).body) == {"points": [1]}
    finally:
        finish.set()
        await gateway.close()


@pytest.mark.asyncio
async def test_remote_mode_never_starts_a_local_tracker(monkeypatch):
    from app.runtime import AppRuntimeServices, InfraRuntimeServices, IndicatorRuntimeServices

    monkeypatch.setattr(settings, "REMOTE_DATA_SERVER_URL", "https://shared.example")

    async def noop():
        pass

    monkeypatch.setattr("app.services.chart_workspace_runtime.ChartWorkspaceRuntime", lambda *args, **kwargs:
                        SimpleNamespace(market=object(), push=SimpleNamespace(start=noop)))
    monkeypatch.setattr("app.services.strategy_comparison_runtime.StrategyComparisonRuntime",
                        lambda *args, **kwargs: pytest.fail("Remote mode must never create a local tracker"))
    services = AppRuntimeServices(InfraRuntimeServices(object(), object()), IndicatorRuntimeServices(object(), object()))
    async def unused_market():
        pytest.fail('Remote display must not start local full-market streams')
    services.api = SimpleNamespace(market=SimpleNamespace(binance_intel=SimpleNamespace(start=unused_market),
                        indexes=None, kline_store=object()), research_alerts=None, trade_signal_evaluations=None)
    await services.start()
    assert services.api.strategy_comparison is None


def test_cache_is_bounded_and_survives_reopening(tmp_path):
    path = tmp_path / "cache.sqlite3"
    cache = RemoteDataCache(path, max_bytes=60)
    for index in range(20):
        cache.save(str(index), str(index).encode(), {"content-type": "application/json"}, float(index))
    assert RemoteDataCache(path).get("19").content == b"19"
    assert cache.get("0") is None


def test_remote_server_origin_and_interval_configuration():
    assert AppSettings(_env_file=None).REMOTE_DATA_REFRESH_SECONDS == 1800
    assert AppSettings(_env_file=None, REMOTE_DATA_SERVER_URL=" https://shared.example/ ").REMOTE_DATA_SERVER_URL == "https://shared.example"
    for url in ("file:///local", "https://shared.example/api/v1", "https://name:secret@shared.example"):
        with pytest.raises(ValueError):
            AppSettings(_env_file=None, REMOTE_DATA_SERVER_URL=url)
    assert not AppSettings(_env_file=None, PUBLIC_SITE=True, REMOTE_DATA_SERVER_URL="https://shared.example").uses_remote_data
