import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.runtime import AppRuntimeServices, IndicatorRuntimeServices, InfraRuntimeServices
from app.services.chart_workspace_runtime import ChartWorkspaceRuntime


@pytest.mark.asyncio
async def test_workspace_shutdown_drains_every_worker_and_retries_before_unlock():
    workspace = object.__new__(ChartWorkspaceRuntime)
    workspace.closed = False
    workspace.push = SimpleNamespace(close=AsyncMock(side_effect=[RuntimeError("push close"), None]))
    for name in ("technical", "patterns", "runs", "market"):
        setattr(workspace, name, SimpleNamespace(close=AsyncMock()))
    workspace._ownership = SimpleNamespace(__exit__=Mock())

    with pytest.raises(BaseException):
        await workspace.close()
    for name in ("technical", "patterns", "runs"):
        getattr(workspace, name).close.assert_awaited_once()
    workspace._ownership.__exit__.assert_not_called()
    await workspace.close()
    workspace._ownership.__exit__.assert_called_once()
    workspace.market.close.assert_awaited_once()
    for name in ("technical", "patterns", "runs"):
        getattr(workspace, name).close.assert_awaited_once()
    await workspace.close()
    assert workspace.push.close.await_count == 2


@pytest.mark.asyncio
async def test_app_shutdown_failure_does_not_skip_other_owners(monkeypatch, caplog):
    shutdown_executors = Mock()
    monkeypatch.setattr("app.infra.executor.shutdown_blocking_executors", shutdown_executors)
    database = SimpleNamespace(dispose=Mock())
    runtime = AppRuntimeServices(InfraRuntimeServices(database, object()), IndicatorRuntimeServices(object(), object()))
    shared_client = SimpleNamespace(aclose=AsyncMock())
    # These clients are normally shared objects and therefore deduplicated.
    client = Mock(aclose=shared_client.aclose)
    market = SimpleNamespace(
        binance_intel=SimpleNamespace(shutdown=AsyncMock()),
        equity_catalog=SimpleNamespace(aclose=AsyncMock()),
        web3_ranks=SimpleNamespace(client=client),
        web3_tokens=SimpleNamespace(web3_client=client, kline_client=client),
        data=SimpleNamespace(close=Mock()),
    )
    runtime.api = SimpleNamespace(
        strategy_comparison=SimpleNamespace(shutdown=AsyncMock(side_effect=RuntimeError("comparison close"))),
        research_alerts=SimpleNamespace(shutdown=AsyncMock()),
        chart_workspace=SimpleNamespace(close=AsyncMock()),
        market=market, trade_signal_evaluations=SimpleNamespace(shutdown=AsyncMock()),
        system=SimpleNamespace(llm_clients=SimpleNamespace(aclose=AsyncMock())),
    )
    with pytest.raises(BaseException):
        await runtime.shutdown()
    runtime.api.research_alerts.shutdown.assert_awaited_once()
    market.binance_intel.shutdown.assert_awaited_once()
    market.equity_catalog.aclose.assert_awaited_once()
    shared_client.aclose.assert_awaited_once()
    shutdown_executors.assert_called_once()
    database.dispose.assert_called_once()
    assert "comparison" in caplog.text


@pytest.mark.asyncio
async def test_lifespan_close_failure_still_releases_runtime_and_remote(monkeypatch):
    from app import lifecycle

    runtime = SimpleNamespace(start=AsyncMock(), shutdown=AsyncMock())
    remote = SimpleNamespace(start=AsyncMock(), close=AsyncMock())
    app = SimpleNamespace(state=SimpleNamespace(runtime_role="api", remote_data=remote))
    monkeypatch.setattr(lifecycle, "build_app_runtime_services", lambda _role: runtime)
    monkeypatch.setattr(lifecycle, "_init_db_async", AsyncMock())
    monkeypatch.setattr(lifecycle, "_shutdown_background_services", AsyncMock(side_effect=RuntimeError("background close")))
    with pytest.raises(BaseException):
        async with lifecycle.lifespan(app):
            pass
    runtime.shutdown.assert_awaited_once()
    remote.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_workspace_cancellation_waits_for_release_and_real_lock_can_reopen(tmp_path, monkeypatch):
    from app.infra.research_files import lock

    workspace = ChartWorkspaceRuntime(SimpleNamespace(), None, root=tmp_path / "workspace")
    entered, release = asyncio.Event(), asyncio.Event()
    original = workspace.push.close

    async def slow_close():
        entered.set()
        await release.wait()
        await original()

    monkeypatch.setattr(workspace.push, "close", slow_close)
    closing = asyncio.create_task(workspace.close())
    await entered.wait()
    closing.cancel()
    await asyncio.sleep(0)
    closing.cancel()
    with pytest.raises(OSError):
        with lock(workspace.store.root / "runtime-owner"):
            pass
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await closing
    with lock(workspace.store.root / "runtime-owner"):
        pass
    assert not workspace.runs.tasks
    assert not workspace.patterns.jobs
    await workspace.close()


@pytest.mark.asyncio
async def test_cleanup_retries_failures_and_reruns_shared_finalizers():
    from app.infra.async_cleanup import AsyncCleanup

    action = AsyncMock(side_effect=[RuntimeError("close"), None])
    finalizer = Mock()
    cleanup = AsyncCleanup((("owner", action),), finalizers=(("shared", finalizer),))
    with pytest.raises(ExceptionGroup):
        await cleanup.close()
    await cleanup.close()
    await cleanup.close()
    assert action.await_count == 2
    assert finalizer.call_count == 2


@pytest.mark.asyncio
async def test_market_close_failure_still_drains_http_and_can_retry(monkeypatch):
    from app.services.chart_workspace_market import ChartWorkspaceMarket

    market = ChartWorkspaceMarket(SimpleNamespace(), None)
    original = market.order_books.close
    calls = 0

    async def fail_once():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("order books close")
        await original()

    monkeypatch.setattr(market.order_books, "close", fail_once)
    http = AsyncMock(wraps=market.http.aclose)
    monkeypatch.setattr(market.http, "aclose", http)
    try:
        with pytest.raises(BaseException):
            await market.close()
        http.assert_awaited_once()
    finally:
        await market.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", ["push", "research"])
async def test_alert_shutdown_failure_still_stops_other_monitors(owner):
    from app.services.web_push_runtime import WebPushRuntime
    from app.services.research_alert_runtime import ResearchAlertRuntime

    periodic = SimpleNamespace(shutdown=AsyncMock(side_effect=[RuntimeError("periodic close"), None]))
    technical = SimpleNamespace(shutdown=AsyncMock())
    prices = SimpleNamespace(shutdown=AsyncMock())
    if owner == "push":
        runtime = object.__new__(WebPushRuntime)
        runtime.periodic, runtime.technical, runtime.prices = periodic, technical, prices
        close = runtime.close
    else:
        runtime = object.__new__(ResearchAlertRuntime)
        runtime._periodic, runtime._chart_technical, runtime._chart_prices = periodic, technical, prices
        close = runtime.shutdown
    with pytest.raises(BaseException):
        await close()
    technical.shutdown.assert_awaited_once()
    prices.shutdown.assert_awaited_once()
    await close()
    technical.shutdown.assert_awaited_once()
    prices.shutdown.assert_awaited_once()


@pytest.mark.asyncio
async def test_technical_close_drains_a_request_still_loading_history(monkeypatch):
    from test.test_chart_technical_alerts import Market, condition
    from app.services.chart_technical_alerts import ChartTechnicalAlerts

    market = Market()
    entered, release = asyncio.Event(), asyncio.Event()
    original = market.resolve

    async def resolve(symbol):
        entered.set()
        await release.wait()
        return await original(symbol)

    monkeypatch.setattr(market, "resolve", resolve)
    technical = ChartTechnicalAlerts(market)
    computing = asyncio.create_task(technical.compute(market.info.id, condition()))
    try:
        await entered.wait()
        await technical.close()
        assert computing.done()
        assert not technical.processes
    finally:
        computing.cancel()
        release.set()
        await asyncio.gather(computing, return_exceptions=True)


@pytest.fixture
def background_controller(tmp_path, monkeypatch):
    from app.background_runtime import BackgroundRuntimeController, _ProcessFileLock
    from config import settings

    path = tmp_path / "worker.lock"
    monkeypatch.setattr(settings, "BACKGROUND_RUNTIME_LOCK_PATH", path)
    scheduler = SimpleNamespace(start=AsyncMock(), shutdown=AsyncMock())
    background = SimpleNamespace(market_scheduler=scheduler)
    runtime = SimpleNamespace(
        infra=SimpleNamespace(runtime_status=Mock(), market_data=Mock()),
        background=background, require_background=lambda: background,
    )
    return BackgroundRuntimeController(runtime, role="background"), _ProcessFileLock(path)


@pytest.mark.asyncio
async def test_cancelled_claim_waits_for_thread_and_releases_lock(background_controller, monkeypatch):
    from threading import Event

    controller, contender = background_controller
    entered, resume = Event(), Event()
    acquire = controller._lock.acquire

    def delayed():
        entered.set()
        assert resume.wait(5)
        return acquire()

    monkeypatch.setattr(controller._lock, "acquire", delayed)
    task = asyncio.create_task(controller.start())
    assert await asyncio.to_thread(entered.wait, 5)
    task.cancel()
    await asyncio.sleep(0)
    task.cancel()
    resume.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not controller.state.owner and contender.acquire()
    try:
        await controller.start()
        assert not controller.state.owner
        await controller.shutdown()
    finally:
        contender.release()
    await controller.start()
    await controller.wait_until_started()
    await controller.start()
    assert controller.state.owner and not contender.acquire()
    await controller.shutdown()
    assert contender.acquire()
    contender.release()


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["mark_starting", "start", "shutdown"])
async def test_background_releases_real_lock_after_failures(background_controller, fault):
    from app.background_runtime import BackgroundRuntimeStatus

    controller, contender = background_controller
    infra = controller.runtime_services.infra
    scheduler = controller.runtime_services.background.market_scheduler
    if fault == "mark_starting":
        infra.runtime_status.mark_starting.side_effect = RuntimeError("status")
        with pytest.raises(RuntimeError, match="status"):
            await controller.start()
    elif fault == "start":
        scheduler.start.side_effect = RuntimeError("start")
        await controller.start()
        await controller.wait_until_started()
        infra.runtime_status.mark_failed.assert_called_once()
        scheduler.shutdown.assert_awaited_once()
    else:
        await controller.start()
        await controller.wait_until_started()
        infra.market_data.shutdown.side_effect = RuntimeError("market")
        scheduler.shutdown.side_effect = RuntimeError("scheduler")
        infra.runtime_status.mark_stopped.side_effect = RuntimeError("status")
        with pytest.raises(ExceptionGroup) as errors:
            await controller.shutdown()
        assert len(errors.value.exceptions) == 3
        scheduler.shutdown.assert_awaited_once()
        infra.runtime_status.mark_stopped.assert_called_once()
    if fault != "shutdown":
        assert controller.state.status == BackgroundRuntimeStatus.FAILED
    assert not controller.state.owner and contender.acquire()
    contender.release()


@pytest.mark.asyncio
async def test_background_shutdown_cancellation_drains_before_unlock(background_controller):
    controller, contender = background_controller
    entered, resume = asyncio.Event(), asyncio.Event()

    async def stop():
        entered.set()
        await resume.wait()

    controller.runtime_services.background.market_scheduler.shutdown.side_effect = stop
    await controller.start()
    await controller.wait_until_started()
    task = asyncio.create_task(controller.shutdown())
    await asyncio.wait_for(entered.wait(), timeout=5)
    task.cancel()
    await asyncio.sleep(0)
    assert not contender.acquire()
    resume.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert contender.acquire()
    contender.release()
