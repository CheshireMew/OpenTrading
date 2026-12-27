"""Exercise abandoned reads, exhausted budgets, shared work and real sockets."""

import asyncio
from datetime import date
import json
import socket
from threading import Event
from types import SimpleNamespace

import httpx
import pytest

from app.infra.executor import check_external_cancellation
from app.market_http import MarketReadMiddleware
from app.services.chart_daily_history import ChartDailyHistory
from app.services.chart_index_market import ChartIndexMarket
from app.services.chart_workspace_market import ChartWorkspaceMarket


def scope(path="/api/v1/chart-workspace/bars", method="GET"):
    return {"type": "http", "path": path, "method": method, "headers": [], "query_string": b""}


@pytest.mark.asyncio
async def test_departed_read_is_cancelled_and_request_body_is_replayed_once():
    incoming, started, ended = asyncio.Queue(), asyncio.Event(), asyncio.Event()
    received = []

    async def app(_scope, receive, send):
        received.append(await receive())
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    async def send(_message):
        pytest.fail("A disconnected read must not send a response")

    await incoming.put({"type": "http.request", "body": b"body", "more_body": False})
    task = asyncio.create_task(MarketReadMiddleware(app, 5)(scope(), incoming.get, send))
    await asyncio.wait_for(started.wait(), 1)
    await incoming.put({"type": "http.disconnect"})
    await asyncio.wait_for(task, 1)
    assert ended.is_set() and received == [{"type": "http.request", "body": b"body", "more_body": False}]


@pytest.mark.asyncio
async def test_budget_returns_structured_timeout_and_leaves_no_live_operation():
    incoming, ended, sent = asyncio.Queue(), asyncio.Event(), []
    await incoming.put({"type": "http.request", "body": b"", "more_body": False})

    async def app(*_args):
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    async def send(message):
        sent.append(message)

    await asyncio.wait_for(MarketReadMiddleware(app, 0.04)(scope(), incoming.get, send), 1)
    assert ended.is_set() and sent[0]["status"] == 504
    assert json.loads(sent[1]["body"])["detail"] == "行情查询超时，请重试"
    assert not [t for t in asyncio.all_tasks() if t.get_name().startswith("market-read")]


@pytest.mark.asyncio
async def test_read_budget_does_not_cancel_writes_or_static_responses():
    for current in (scope(method="PUT"), scope(path="/assets/app.js")):

        async def app(_scope, _receive, send):
            await asyncio.sleep(0.02)
            await send({"type": "http.response.start", "status": 200, "headers": []})

        sent = []

        async def send(message):
            sent.append(message)

        await MarketReadMiddleware(app, 0.001)(current, None, send)
        assert sent[0]["status"] == 200


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["daily", "index", "pine"])
async def test_shared_external_read_survives_one_caller_but_stops_when_all_leave(kind):
    started, finished, release = Event(), Event(), Event()

    def load(*_args, **_kwargs):
        started.set()
        try:
            while not release.wait(0.01):
                check_external_cancellation()
            return [] if kind == "index" else "snapshot"
        finally:
            finished.set()

    if kind == "daily":
        service = ChartDailyHistory(SimpleNamespace(prices=SimpleNamespace(daily_snapshot=load)))

        def call():
            return service.snapshot("gold", date(2024, 1, 1), date(2024, 1, 2))

        requests, waiters = service.requests, service.waiters
    elif kind == "index":
        service = ChartIndexMarket(None)
        service._fetch_history = load

        def call():
            return service._history("US_VIX", "1m", 0, 1)

        requests, waiters = service._tasks, service._waiters
    else:
        from app.services.chart_pine_data import ChartPineData

        service = ChartPineData(SimpleNamespace())
        service._load = load

        def call():
            return service.load("financial", "AAPL", "TOTAL_REVENUE", "FQ", 0, 1)

        requests, waiters = service.requests, service.waiters
    first, second = asyncio.create_task(call()), asyncio.create_task(call())
    try:
        async with asyncio.timeout(2):
            while not started.is_set():
                await asyncio.sleep(0.01)
        assert len(requests) == 1 and sum(waiters.values()) == 2
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        assert len(requests) == 1 and not finished.is_set()
        second.cancel()
        await asyncio.gather(second, return_exceptions=True)
        async with asyncio.timeout(2):
            while not finished.is_set():
                await asyncio.sleep(0.01)
        assert not requests and not waiters
        release.set()
        assert await call() == ([] if kind == "index" else "snapshot")
    finally:
        release.set()
        first.cancel()
        second.cancel()
        await asyncio.gather(first, second, return_exceptions=True)
        await service.close()


@pytest.mark.asyncio
async def test_replay_callers_release_the_last_shared_history_read():
    market = ChartWorkspaceMarket(None, None)
    started, finished = asyncio.Event(), asyncio.Event()

    async def bars(*_args):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            finished.set()

    async def resolve(_key):
        return SimpleNamespace(market="spot")

    market.resolve = resolve
    market.bars = bars
    first = asyncio.create_task(market.replay_bars("BTC", "1m", 1, None, 100))
    second = asyncio.create_task(market.replay_bars("BTC", "1m", 1, None, 100))
    try:
        await asyncio.wait_for(started.wait(), 1)
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        assert len(market.replay.reads.tasks) == 1 and not finished.is_set()
        second.cancel()
        await asyncio.gather(second, return_exceptions=True)
        await asyncio.wait_for(finished.wait(), 1)
        assert not market.replay.reads.tasks and not market.replay.reads.waiters
    finally:
        first.cancel()
        second.cancel()
        await asyncio.gather(first, second, return_exceptions=True)
        await market.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["cross", "equity"])
@pytest.mark.parametrize("ending", ["cancel", "deadline", "close"])
async def test_yahoo_reads_release_workers_when_consumers_leave_or_service_stops(kind, ending, monkeypatch):
    from config import settings
    from app.services.chart_cross_asset_market import ChartCrossAssetMarket
    from app.services.chart_equity_market import ChartEquityMarket
    from app.services.chart_daily_history import daily_chart_symbols

    started, finished, release = Event(), Event(), Event()
    info = next(s for s in daily_chart_symbols() if s.metadata["provider_symbol"] == "GC=F")
    result = {
        "meta": {
            "symbol": "GC=F",
            "instrumentType": "FUTURE",
            "currency": "USD",
            "exchangeTimezoneName": "America/New_York",
            "exchangeName": "CMX",
        }
    }

    def load(*_args):
        started.set()
        try:
            while not release.wait(0.01):
                check_external_cancellation()
            return result
        finally:
            finished.set()

    class Client:
        chart = staticmethod(load)

        def close(self):
            pass

    service = ChartCrossAssetMarket(client=Client()) if kind == "cross" else ChartEquityMarket(Client())
    call = (
        (lambda: service._read(info, "1m", 0, 1))
        if kind == "cross"
        else (lambda: service._read(("bars", "AAPL"), load))
    )
    if ending == "deadline":
        monkeypatch.setattr(settings, "MARKET_REQUEST_TIMEOUT_SECONDS", 0.1)
    tasks = [asyncio.create_task(call()) for _ in range(2)]
    try:
        async with asyncio.timeout(2):
            while not started.is_set():
                await asyncio.sleep(0.005)
        if ending == "cancel":
            tasks[0].cancel()
            await asyncio.gather(tasks[0], return_exceptions=True)
            assert len(service.requests) == 1 and not finished.is_set()
            tasks[1].cancel()
        elif ending == "close":
            await asyncio.wait_for(service.close(), 1)
        outcomes = await asyncio.gather(*tasks, return_exceptions=True)
        assert all(
            isinstance(value, TimeoutError if ending == "deadline" else asyncio.CancelledError) for value in outcomes
        )
        async with asyncio.timeout(2):
            while not finished.is_set():
                await asyncio.sleep(0.005)
        assert not service.requests and not service.waiters
        if ending != "close":
            release.set()
            assert await call() == result
    finally:
        release.set()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await service.close()


@pytest.mark.asyncio
async def test_cancelled_yahoo_stream_closes_response_without_fallback_host():
    from app.infra.executor import run_external_io
    from app.infra.market_data.equity_chart import EquityChartClient

    entered, release, finished, closed = Event(), Event(), Event(), Event()
    calls = []

    class Body(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"chart":'
            entered.set()
            release.wait(2)
            yield b"{}"
            pytest.fail("Abandoned response kept consuming bytes")

        def close(self):
            closed.set()

    def response(request):
        calls.append(request.url.host)
        return httpx.Response(200, stream=Body())

    client = EquityChartClient(httpx.MockTransport(response))

    def load():
        try:
            return client.chart("GC=F")
        finally:
            finished.set()

    task = asyncio.create_task(run_external_io(load))
    try:
        async with asyncio.timeout(2):
            while not entered.is_set():
                await asyncio.sleep(0.005)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        release.set()
        async with asyncio.timeout(2):
            while not finished.is_set():
                await asyncio.sleep(0.005)
        assert closed.is_set() and calls == ["query1.finance.yahoo.com"]
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        client.close()


def test_yahoo_drip_response_obeys_total_budget_and_closes_connection():
    import time
    from app.infra.market_data.equity_chart import EquityChartClient
    from app.infra.market_data.exchange import MarketDataError

    calls, closed = [], []

    class Body(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(100):
                time.sleep(0.01)
                yield b" "

        def close(self):
            closed.append(True)

    def response(request):
        calls.append(request.url.host)
        return httpx.Response(200, stream=Body())

    client = EquityChartClient(httpx.MockTransport(response))
    client.timeout = 0.03
    try:
        started = time.monotonic()
        with pytest.raises(MarketDataError):
            client.chart("GC=F")
        assert time.monotonic() - started < 0.5
        assert closed == [True] and calls == ["query1.finance.yahoo.com"]
    finally:
        client.close()


@pytest.mark.asyncio
async def test_public_stream_capacity_reserves_http_and_is_returned_on_disconnect():
    from app.public_site import PublicRequestMiddleware
    from config import settings

    started, release, sent = asyncio.Queue(), asyncio.Event(), []

    async def app(current, _receive, send):
        if current["type"] == "websocket":
            started.put_nowait(True)
            await release.wait()
        else:
            await send({"type": "http.response.start", "status": 200, "headers": []})

    async def send(message):
        sent.append(message)

    current = {
        "type": "websocket",
        "path": "/api/v1/chart-workspace/stream",
        "headers": [(b"origin", f"https://{settings.PUBLIC_HOST}".encode())],
    }
    middleware = PublicRequestMiddleware(app)
    connections = [asyncio.create_task(middleware(current, None, send)) for _ in range(32)]
    try:
        for _ in connections:
            await asyncio.wait_for(started.get(), 1)
        await middleware(current, None, send)
        assert sent == [{"type": "websocket.close", "code": 1013}]
        incoming = asyncio.Queue()
        await incoming.put({"type": "http.request", "body": b"", "more_body": False})
        await middleware(scope(), incoming.get, send)
        assert sent[-1]["status"] == 200
        release.set()
        await asyncio.gather(*connections)
        sent.clear()
        await middleware(current, None, send)
        assert sent == [] and not middleware.streams.locked()
    finally:
        release.set()
        await asyncio.gather(*connections, return_exceptions=True)


@pytest.mark.asyncio
async def test_cached_index_history_remains_readable_when_the_upstream_fails():
    from datetime import datetime, timezone
    from app.infra.market_data.exchange import MarketDataError

    stamp = int(datetime(2026, 11, 25, 15, tzinfo=timezone.utc).timestamp() * 1000)
    rows = [[stamp, 20, 24, 18, 22, 0]]

    class Client:
        def history(self, *_args):
            raise MarketDataError("temporarily unavailable")

    store = SimpleNamespace(get_before=lambda *_args: rows)
    service = ChartIndexMarket(None, store=store, client=Client())
    try:
        result = await service.bars("US_VIX", "1m", 1, None, stamp + 86_400_000)
        assert result.source == "cache"
        assert len(result.bars) == 1 and result.bars[0].time == stamp and result.bars[0].close == 22
        assert result.bars[0].closed
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_cancelled_native_http_body_stops_consumption_and_frees_its_thread():
    from app.infra.executor import run_external_io
    from app.infra.market_data.http import HttpxJsonTransport, HttpPolicy

    entered, release, finished, excess = Event(), Event(), Event(), Event()

    class Body(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"ok":'
            entered.set()
            release.wait(2)
            yield b"true}"
            excess.set()
            yield b" "

    transport = HttpxJsonTransport(
        HttpPolicy(attempts=1), transport=httpx.MockTransport(lambda _request: httpx.Response(200, stream=Body()))
    )

    def read():
        try:
            return transport.get_json("https://fixture.invalid/slow", {}, {})
        finally:
            finished.set()

    task = asyncio.create_task(run_external_io(read))
    try:
        async with asyncio.timeout(2):
            while not entered.is_set():
                await asyncio.sleep(0.01)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        release.set()
        async with asyncio.timeout(2):
            while not finished.is_set():
                await asyncio.sleep(0.01)
        assert not excess.is_set()
        assert await run_external_io(lambda: "ready") == "ready"
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_cancelled_index_pagination_stops_before_downloading_another_page(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app.infra.executor import run_external_io
    from app.infra.market_data.index_history_tencent import TencentIndexHistoryProvider
    from app.infra.market_data.index_source_catalog import get_index_source_binding
    from app.domain.market.index_catalog import INDEX_CATALOG

    entered, release, finished, calls = Event(), Event(), Event(), []
    first = datetime(2021, 1, 1, tzinfo=timezone.utc)
    rows = [[(first + timedelta(days=day)).date().isoformat(), "100", "103", "105", "99", "0"] for day in range(640)]

    def response(request):
        calls.append(request.url)
        entered.set()
        release.wait(2)
        return httpx.Response(
            200, json={"code": 0, "data": {"sh000300": {"qt": {"sh000300": ["1", "CSI300", "000300"]}, "day": rows}}}
        )

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kwargs: original(**kwargs, transport=httpx.MockTransport(response)))

    def read():
        try:
            return TencentIndexHistoryProvider().fetch_history(
                INDEX_CATALOG["CN_CSI300"],
                get_index_source_binding("CN_CSI300"),
                first - timedelta(days=365),
                first + timedelta(days=1000),
            )
        finally:
            finished.set()

    task = asyncio.create_task(run_external_io(read))
    try:
        async with asyncio.timeout(2):
            while not entered.is_set():
                await asyncio.sleep(0.01)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        release.set()
        async with asyncio.timeout(2):
            while not finished.is_set():
                await asyncio.sleep(0.01)
        assert len(calls) == 1
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_real_http_disconnects_beyond_the_production_limit_leave_api_capacity_free(monkeypatch):
    import uvicorn
    from app.main import create_app
    from app.routers.chart_workspace import services
    from config import settings

    market, entered, left = ChartWorkspaceMarket(None, None), asyncio.Queue(), asyncio.Queue()

    async def slow(*_args):
        entered.put_nowait(True)
        try:
            await asyncio.Event().wait()
        finally:
            left.put_nowait(True)

    market.history._load_bars = slow
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    # Let a loaded CI event loop enter the endpoint before testing disconnects.
    # The short expiry is exercised separately after those callers have left.
    monkeypatch.setattr(settings, "MARKET_REQUEST_TIMEOUT_SECONDS", 3)
    monkeypatch.setattr("app.web.build_health_payload", lambda _app: ({"status": "ok"}, 200))
    app = create_app("api")
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=market)

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    config = uvicorn.Config(app, lifespan="off", log_level="error", access_log=False, limit_concurrency=48)
    server = uvicorn.Server(config)
    running = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(3):
            while not server.started:
                await asyncio.sleep(0.01)
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{port}", timeout=2, limits=httpx.Limits(max_connections=8)
        ) as client:
            for index in range(96):
                _reader, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.write(
                    b"GET /api/v1/chart-workspace/bars?symbol=BTC&timeframe=1m&limit=1 HTTP/1.1\r\nHost: localhost\r\n\r\n"
                )
                await writer.drain()
                await asyncio.wait_for(entered.get(), 2)
                writer.close()
                await writer.wait_closed()
                await asyncio.wait_for(left.get(), 2)
                if index % 12 == 0:
                    assert (await client.get("/health")).status_code == 200
            assert not market.history.reads.tasks and not market.history.reads.waiters
            current = app.middleware_stack
            while not isinstance(current, MarketReadMiddleware):
                current = current.app
            current.timeout_seconds = 0.15
            monkeypatch.setattr(settings, "MARKET_REQUEST_TIMEOUT_SECONDS", 0.15)
            for _ in range(8):
                responses = await asyncio.gather(
                    *[client.get("/api/v1/chart-workspace/bars?symbol=BTC&timeframe=1m&limit=1") for _ in range(8)]
                )
                assert all(response.status_code == 504 for response in responses)
                assert (await client.get("/health")).status_code == 200
            assert not market.history.reads.tasks and not market.history.reads.waiters
            assert (await client.get("/health")).json() == {"status": "ok"}
            await asyncio.sleep(0.02)
            assert len(server.server_state.tasks) == 0
    finally:
        server.should_exit = True
        await asyncio.wait_for(running, 5)
        listener.close()
        await market.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["disconnect", "send"])
async def test_stream_cleans_up_when_metadata_waits_or_sending_fails(monkeypatch, failure):
    from app.routers import chart_workspace as module
    from starlette.websockets import WebSocketDisconnect

    accepted, resolving, stopped = asyncio.Event(), asyncio.Event(), asyncio.Event()
    incoming, released, listeners = asyncio.Queue(), [], []

    async def resolve(_key):
        resolving.set()
        if failure == "disconnect":
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
        return SimpleNamespace(timeframes=["1m"], market="spot", exchange="binance")

    def subscribe(key, timeframe, listener):
        listeners.append(listener)
        listener.put_nowait({"type": "status", "symbol": key, "timeframe": timeframe, "status": "live"})

    market = SimpleNamespace(resolve=resolve, subscribe=subscribe, unsubscribe=lambda *args: released.append(args))

    async def services(_socket):
        return SimpleNamespace(market=market)

    monkeypatch.setattr(module, "services", services)

    class Socket:
        async def accept(self):
            accepted.set()

        async def receive_json(self):
            message = await incoming.get()
            if message is None:
                raise WebSocketDisconnect()
            return message

        async def send_json(self, _message):
            raise OSError("closed transport")

    task = asyncio.create_task(module.chart_stream(Socket()))
    try:
        await accepted.wait()
        await incoming.put({"type": "subscribe", "symbol": "BTC", "timeframe": "1m"})
        await resolving.wait()
        if failure == "disconnect":
            await incoming.put(None)
        await asyncio.wait_for(task, 1)
        if failure == "disconnect":
            assert stopped.is_set()
        else:
            assert len(listeners) == 1 and len(released) == 1
        assert not [t for t in asyncio.all_tasks() if t.get_name().startswith("chart-stream-")]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
