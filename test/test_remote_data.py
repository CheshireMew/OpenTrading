from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import pytest

from app.infra.persistence.remote_data_cache import RemoteDataCache
from app.remote_data_http import RemoteDataGateway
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
async def test_periodic_refresh_only_reloads_live_collections_and_the_active_ledger(tmp_path):
    now, calls = [1_800_000_000.0], []

    def server(request):
        calls.append(request)
        return httpx.Response(200, json={"accounts": [], "points": [], "value": len(calls)})

    gateway = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path / "cache.sqlite3"),
                                clock=lambda: now[0], transport=httpx.MockTransport(server))
    try:
        await gateway.start()
        for index in range(5):
            await gateway.read("GET", "/api/v1/strategy-comparison/curve",
                               f"until={1700000000000 + index * 60000}", b"", "get_strategy_comparison_curve")
        await gateway.read("GET", "/api/v1/strategy-comparison/history", "", b"", "get_strategy_comparison_history")
        indicators = ("GET", "/api/v1/indicators", "days=30", b"", "get_market_indicators")
        first = await gateway.read(*indicators)
        now[0] += 10
        assert (await gateway.read(*indicators)).body == first.body
        before = len(calls)
        now[0] += 1800
        await gateway.update()
        refreshed = calls[before:]
        assert len(refreshed) == 4
        assert {request.url.path for request in refreshed} == {
            "/api/v1/strategy-comparison", "/api/v1/strategy-comparison/curve",
            "/api/v1/strategy-comparison/fills", "/api/v1/indicators",
        }
        assert all("until" not in request.url.params for request in refreshed)
    finally:
        await gateway.close()


def test_only_the_tracker_and_server_collectors_use_the_remote_gateway():
    from app.web import remote_data_routes

    assert {(method, path) for path, methods, _ in remote_data_routes() for method in methods} == {
        ("GET", "/api/v1/strategy-comparison"),
        ("GET", "/api/v1/strategy-comparison/curve"),
        ("GET", "/api/v1/strategy-comparison/fills"),
        ("POST", "/api/v1/strategy-comparison/start"),
        ("POST", "/api/v1/strategy-comparison/stop"),
        ("GET", "/api/v1/indicators"),
        ("GET", "/api/v1/binance/market/page"),
        ("GET", "/api/v1/binance/market/snapshot"),
        ("GET", "/api/v1/binance/market/observations"),
    }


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
        if request.url.path == "/api/v1/indicators":
            return httpx.Response(200, json=[])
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
            indicators = "/api/v1/indicators?days=30"
            assert (await client.get(indicators)).headers["x-opentrading-data-source"] == "https://shared.example"
            assert (await client.get(indicators)).json() == []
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
async def test_chart_and_replay_read_local_candles_and_fill_only_gaps_without_the_server(
    remote_app, installed_database_runtime,
):
    from app.contracts.chart_workspace import ChartSymbol
    from app.infra.persistence.market.kline_store import KlineStore
    from app.services.chart_workspace_market import ChartWorkspaceMarket

    step = 300_000
    start = int(time.time() // 300 - 12) * step
    info = ChartSymbol(id="binance:spot:ETHUSDT", symbol="ETHUSDT", name="ETH/USDT",
                       exchange="binance", market="spot", currency="USDT", timeframes=["5m"])
    store = KlineStore(database_runtime=installed_database_runtime)
    storage = ChartWorkspaceMarket.storage_symbol(info)
    store.save(storage, "5m", [[start, 100, 110, 90, 101, 10], [start + 2 * step, 100, 110, 90, 103, 10]])
    exchange_calls = []

    async def exchange(path, *, params, use_cache):
        exchange_calls.append((path, params["startTime"], params["endTime"]))
        return [[start + step, 100, 110, 90, 102, 10]]

    market = ChartWorkspaceMarket(SimpleNamespace(spot=SimpleNamespace(client=SimpleNamespace(get_json=exchange))),
                                  None, kline_store=store)
    market.catalog[info.id] = info
    market.catalog_at = time.time()
    workspace = SimpleNamespace(market=market, closed=False)
    remote_app.state.runtime_services = SimpleNamespace(require_api=lambda: SimpleNamespace(chart_workspace=workspace))
    gateway = remote_app.state.remote_data
    gateway.transport = httpx.MockTransport(lambda request: pytest.fail(f"Unexpected relay: {request.url}"))
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=remote_app), base_url="http://local") as client:
            for route, cutoff in (("bars", start + 3 * step - 1), ("replay/bars", start + 3 * step)):
                response = await client.get(f"/api/v1/chart-workspace/{route}", params={
                    "symbol": info.id, "timeframe": "5m", "end": cutoff, "limit": 3,
                })
                assert response.status_code == 200
                assert "x-opentrading-data-source" not in response.headers
                assert [row["close"] for row in response.json()["bars"]] == [101, 102, 103]
            assert exchange_calls == [("/api/v3/klines", start + step, start + 2 * step - 1)]
            assert [row[4] for row in store.get_range(storage, "5m", start, start + 2 * step)] == [101, 102, 103]
            assert not gateway.requests
    finally:
        await market.close()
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
async def test_failed_bounded_and_pending_market_reads_recover_after_reopen(tmp_path):
    from types import SimpleNamespace
    from app.services.market.research_inputs import research_snapshot
    from app.services.research_alert_runtime import ResearchAlertRuntime

    now = [0]
    def server(request):
        if request.url.path.endswith("/page"):
            return httpx.Response(200, json={"refresh_status": {"monitor_ready": now[0] > 0}})
        if request.url.path.endswith("/snapshot"):
            return httpx.Response(200, json={"spot_ticker": {"items": [{"symbol": "BTCUSDT", "price_change_pct": 3}]}})
        return httpx.Response(503 if not now[0] else 200, json={"points": []})
    requests = [("GET", "/api/v1/strategy-comparison/"+path, query, b"", "curve")
                for path, query in [("history", ""), ("curve", "until=123")]]
    for attempt in range(2):
        gw = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path/"retry.sqlite3"),
                               clock=lambda: now[0], transport=httpx.MockTransport(server))
        try:
            for request in requests:
                result = await gw.read(*request)
                assert result.status_code == (200 if attempt else 503)
            assert (await gw.market_json("page"))["refresh_status"]["monitor_ready"] == bool(attempt)
            market = SimpleNamespace(remote=gw)
            snapshot = await research_snapshot(market, symbols=["BTC/USDT"])
            evaluator = ResearchAlertRuntime(research_repository=None, market_query_service=None, binance_market_service=market)
            assert await evaluator._resolve_value({"symbol":"BTC/USDT","metric":"price_change_24h"},
                                                   snapshot=snapshot, market_page=None) == 3
        finally:
            await gw.close()
        now[0] += 5


@pytest.mark.asyncio
async def test_research_reads_qualified_observations_when_older_collector_has_no_snapshot(tmp_path):
    from types import SimpleNamespace
    from app.contracts.dto.binance.page import BinanceMarketSourceSnapshotResponse
    from app.routers.market.binance_page import get_binance_market_snapshot, get_market_observations
    from app.services.market.binance_market_observations import BinanceMarketObservationService, BinanceMarketObservations
    from app.services.market.research_inputs import research_page, research_snapshot

    class Snapshots:
        async def get_market_page_snapshot_data(self):
            return dict(
                spot_ticker=dict(exchange="binance", market="spot", items=[dict(symbol="BTCUSDT", last_price=100)]),
                usdm_ticker=dict(exchange="binance", market="usdm", items=[dict(symbol="BTCUSDT", last_price=103)]),
                usdm_mark=dict(exchange="binance", market="usdm", items=[dict(symbol="BTCUSDT", last_funding_rate=.0001)]),
            )

    snapshots = Snapshots()
    service = SimpleNamespace(snapshot_service=snapshots, observations=BinanceMarketObservationService(snapshots, None))
    payload = await get_binance_market_snapshot(service)
    assert BinanceMarketSourceSnapshotResponse.model_validate(payload).spot_ticker.items[0].last_price == 100

    async def server(request):
        if request.url.path.endswith("/snapshot"):
            return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path.endswith("/page"):
            base = dict(exchange="binance", quote_asset="USDT", updated_at=1)
            return httpx.Response(200, json=dict(**base, monitor=dict(**base, min_rise_pct=.5),
                refresh_status=dict(snapshot_ready=True, monitor_ready=True, boards_ready=True)))
        assert request.url.path.endswith("/observations")
        names = request.url.params["symbols"]
        assert names == "BINANCE:SPOT:BTCUSDT,BINANCE:USDM:BTCUSDT"
        return httpx.Response(200, json=await get_market_observations(symbols=names, service=service))

    gateway = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path/"legacy.sqlite3"),
                                transport=httpx.MockTransport(server))
    try:
        market = SimpleNamespace(remote=gateway)
        snapshot = await research_snapshot(market, symbols=["BTC/USDT", "BTC/USDT:USDT"])
        obs = BinanceMarketObservations(snapshot, await research_page(market))
        assert obs.metrics("BTC/USDT")["price"] == 100
        assert obs.metrics("BTC/USDT:USDT")["price"] == 103
        assert obs.metrics("BTC/USDT:USDT")["funding_rate_pct"] == .01
    finally:
        await gateway.close()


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
        missing = await gateway.read("GET", "/api/v1/indicators", "days=365", b"", "get_market_indicators")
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


@pytest.mark.asyncio
async def test_request_failure_logs_keep_route_but_exclude_query_and_exception_values(tmp_path, caplog):
    import logging
    from fastapi import Request
    from app.exceptions import unhandled_exception_handler

    secret = "private-search-value"
    caplog.set_level(logging.INFO)
    route = SimpleNamespace(name="chart_symbols")
    path = "/api/v1/chart-workspace/symbols/search"
    request = Request({"type": "http", "method": "GET", "path": path, "scheme": "https",
                       "headers": [], "server": ("testserver", 443), "route": route,
                       "query_string": f"query={secret}".encode()})
    try:
        raise RuntimeError(str(request.url))
    except RuntimeError as exc:
        response = await unhandled_exception_handler(request, exc)
        logging.getLogger("uvicorn.error").error("Exception in ASGI application\n", exc_info=exc)
    logging.getLogger("uvicorn.access").info('%s - "%s %s HTTP/%s" %d', "test", "GET", f"{path}?q={secret}", "1.1", 500)
    assert response.status_code == 500

    def upstream(req):
        assert req.url.params["priority"] == secret
        return httpx.Response(503)

    gateway = RemoteDataGateway("https://shared.example", RemoteDataCache(tmp_path / "test.db"),
                                transport=httpx.MockTransport(upstream))
    try:
        result = await gateway.read("GET", "/api/v1/binance/market/scores", f"priority={secret}", b"", "market_scores")
        assert result.status_code == 503
    finally:
        await gateway.close()
    assert "route=chart_symbols error=RuntimeError" in caplog.text
    assert "route=market_scores error=HTTPStatusError" in caplog.text
    assert secret not in caplog.text
    for record in caplog.records:
        assert secret not in logging.Formatter().format(record)
