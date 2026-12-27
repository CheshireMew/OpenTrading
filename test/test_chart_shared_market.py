import asyncio
from types import SimpleNamespace

import pytest

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.services.chart_workspace_market import ChartWorkspaceMarket


def sample(key, timeframe, stamp, *, closed=True):
    info = ChartSymbol(
        id=key,
        symbol="BTCUSDT",
        name=key,
        exchange="binance",
        market="spot",
        currency="USDT",
        timezone="Etc/UTC",
        session="24x7",
        timeframes=[timeframe],
    )
    return ChartBars(
        symbol=info,
        timeframe=timeframe,
        source="fixture",
        bars=[
            ChartBar(
                time=stamp, closeTime=stamp + 60000, open=100, high=104, low=98, close=102, volume=20, closed=closed
            )
        ],
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("market_kind,storage", [("spot", "BTC/USDT"), ("usdm", "binance:usdm:BTCUSDT")])
async def test_pattern_history_reads_confirmed_columns_off_loop_without_exchange_gap_requests(market_kind, storage):
    import threading
    import numpy as np

    calls = []
    loop_thread = threading.get_ident()
    rows = [[stamp, 100, 105, 95, 102, 20] for stamp in (0, 60000, 180000, 240000)]
    rows[2][2] = float("nan")

    def cached(*args):
        calls.append((args, threading.get_ident()))
        return rows

    market = ChartWorkspaceMarket(None, None, kline_store=SimpleNamespace(get_range=cached))
    info = sample("binance:" + market_kind + ":BTCUSDT", "1m", 0).symbol.model_copy(update={"market": market_kind})
    columns = await market.pattern_history(info, "1m", 0, 270000)
    assert calls[0][0] == (storage, "1m", 0, 269999) and calls[0][1] != loop_thread
    np.testing.assert_array_equal(columns[:, 0], [0, 60000])
    np.testing.assert_array_equal(columns[:, 1:6], np.asarray(rows)[:2, 1:6])
    np.testing.assert_array_equal(columns[:, 6], [60000, 120000])
    assert not market.history.reads.tasks and not market.history.bar_cache
    await market.close()


@pytest.mark.asyncio
async def test_pattern_history_respects_calendar_month_closes():
    from datetime import datetime, timezone

    def stamp(month):
        return int(datetime(2024, month, 1, tzinfo=timezone.utc).timestamp() * 1000)

    rows = [[stamp(month), 100, 105, 95, 102, 20] for month in (1, 2, 3)]
    market = ChartWorkspaceMarket(None, None, kline_store=SimpleNamespace(get_range=lambda *args: rows))
    columns = await market.pattern_history(sample("binance:spot:BTCUSDT", "1M", 0).symbol, "1M", stamp(1), stamp(3))
    assert columns[:, 6].tolist() == [stamp(2), stamp(3)]
    await market.close()


@pytest.mark.asyncio
async def test_history_reads_share_across_visitors_and_keep_exact_market_and_cutoff(monkeypatch):
    market = ChartWorkspaceMarket(None, None)
    calls = []
    gate = asyncio.Event()

    async def load(key, timeframe, limit, start, end):
        calls.append((key, timeframe, limit, start, end))
        await gate.wait()
        return sample(key, timeframe, end - 60000)

    monkeypatch.setattr(market.history, "_load_bars", load)
    requests = [asyncio.create_task(market.bars("binance:spot:BTCUSDT", "1m", 1000, end=120000)) for _ in range(100)]
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert len(calls) == 1
    requests[0].cancel()
    gate.set()
    results = await asyncio.gather(*requests, return_exceptions=True)
    assert isinstance(results[0], asyncio.CancelledError)
    assert all(result == results[1] for result in results[1:])
    assert await market.bars("binance:spot:BTCUSDT", "1m", 1000, end=120000) == results[1]
    assert len(calls) == 1
    await market.bars("binance:usdm:BTCUSDT", "1m", 1000, end=120000)
    await market.bars("binance:spot:BTCUSDT", "5m", 1000, end=120000)
    await market.bars("binance:spot:BTCUSDT", "1m", 1000, end=119999)
    assert len(calls) == 4
    await market.close()
    assert not market.history.reads.tasks and not market.history.bar_cache


@pytest.mark.asyncio
async def test_live_tail_cache_is_short_and_does_not_cross_minute_boundaries(monkeypatch):
    import app.services.chart_bar_service as module

    clock = SimpleNamespace(now=120001.0, monotonic=lambda: clock.now, time=lambda: clock.now)
    monkeypatch.setattr(module, "time", clock)
    market = ChartWorkspaceMarket(None, None)
    calls = []

    async def load(key, timeframe, limit, start, end):
        calls.append(end)
        return sample(key, timeframe, int(clock.now * 1000) // 60000 * 60000, closed=False)

    monkeypatch.setattr(market.history, "_load_bars", load)
    key = "binance:spot:BTCUSDT"
    await market.bars(key, "1m")
    clock.now += 1
    await market.bars(key, "1m")
    assert len(calls) == 1
    clock.now += 1.1
    await market.bars(key, "1m")
    assert len(calls) == 2
    clock.now = 120059.5
    await market.bars(key, "1m")
    clock.now = 120060.1
    result = await market.bars(key, "1m")
    assert len(calls) == 4 and result.bars[0].time == 120060000
    await market.close()


@pytest.mark.asyncio
async def test_shared_history_cancels_only_when_last_reader_leaves_and_failures_retry(monkeypatch):
    market = ChartWorkspaceMarket(None, None)
    cancelled = asyncio.Event()

    async def blocked(*args):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    monkeypatch.setattr(market.history, "_load_bars", blocked)
    reader = asyncio.create_task(market.bars("binance:spot:BTCUSDT", "1m", end=120000))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    reader.cancel()
    await asyncio.gather(reader, return_exceptions=True)
    await cancelled.wait()
    assert not market.history.reads.tasks and not market.history.bar_cache
    calls = 0

    async def retry(key, timeframe, *args):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ValueError("source unavailable")
        return sample(key, timeframe, 60000)

    monkeypatch.setattr(market.history, "_load_bars", retry)
    with pytest.raises(ValueError, match="source unavailable"):
        await market.bars("binance:spot:BTCUSDT", "1m", end=120000)
    await market.bars("binance:spot:BTCUSDT", "1m", end=120000)
    assert calls == 2
    for i in range(80):
        await market.bars("binance:spot:BTCUSDT", "1m", end=180000 + i)
    assert len(market.history.bar_cache) <= 64
    assert sum(len(result.bars) for _, result in market.history.bar_cache.values()) <= 32000
    await market.close()


@pytest.mark.asyncio
async def test_one_upstream_task_serves_many_subscribers_and_stops_after_last_release(monkeypatch):
    market = ChartWorkspaceMarket(None, None)
    started = []

    async def pump(key, timeframe, listeners):
        started.append((key, timeframe))
        for listener in listeners:
            listener.put_nowait({"symbol": key, "timeframe": timeframe, "type": "bar"})
        await asyncio.Event().wait()

    monkeypatch.setattr(market.streams, "_pump", pump)
    listeners = [asyncio.Queue() for _ in range(100)]
    for listener in listeners:
        market.subscribe("binance:spot:ETHUSDT", "15m", listener)
    await asyncio.sleep(0)
    assert started == [("binance:spot:ETHUSDT", "15m")]
    assert all(listener.qsize() == 1 for listener in listeners)
    task = market.streams.channels[("binance:spot:ETHUSDT", "15m")][0]
    for listener in listeners[:-1]:
        market.unsubscribe("binance:spot:ETHUSDT", "15m", listener)
    assert not task.done() and len(market.streams.channels) == 1
    market.unsubscribe("binance:spot:ETHUSDT", "15m", listeners[-1])
    await asyncio.gather(task, return_exceptions=True)
    assert task.cancelled() and not market.streams.channels
    await market.close()


def test_stream_capacity_is_reported_and_released_subscriptions_can_be_reused(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import app.routers.chart_workspace as module
    from config import settings

    active = set()

    class Market:
        async def resolve(self, key):
            return SimpleNamespace(timeframes=["1m"], market="spot", exchange="binance")

        def subscribe(self, key, timeframe, listener):
            active.add((key, timeframe, listener))
            listener.put_nowait({"type": "status", "symbol": key, "timeframe": timeframe, "status": "connecting"})

        def unsubscribe(self, key, timeframe, listener):
            active.discard((key, timeframe, listener))

    async def service(_):
        return SimpleNamespace(market=Market())

    monkeypatch.setattr(module, "services", service)
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    app = FastAPI()
    app.include_router(module.router)
    with TestClient(app) as client:
        with client.websocket_connect("/chart-workspace/stream") as socket:
            for i in range(32):
                socket.send_json({"type": "subscribe", "symbol": str(i), "timeframe": "1m", "generation": i})
                assert socket.receive_json()["status"] == "connecting"
            socket.send_json({"type": "subscribe", "symbol": "overflow", "timeframe": "1m", "generation": 10})
            error = socket.receive_json()
            assert error["status"] == "error" and error["generation"] == 10 and "上限" in error["error"]
            assert error["retryable"] is False and error["code"] == "subscription_limit"
            assert len(active) == 32
            socket.send_json({"type": "unsubscribe", "symbol": "0", "timeframe": "1m"})
            socket.send_json({"type": "subscribe", "symbol": "overflow", "timeframe": "1m", "generation": 11})
            assert socket.receive_json()["generation"] == 11 and len(active) == 32
        assert not active


@pytest.mark.asyncio
async def test_stream_level_cancellation_releases_subscriptions_before_async_teardown(monkeypatch):
    import anyio
    import app.routers.chart_workspace as module

    active, scopes = set(), []
    subscribed = asyncio.Event()
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "subscribe", "symbol": "BTC", "timeframe": "1m", "generation": 1})

    class Market:
        async def resolve(self, key):
            return SimpleNamespace(timeframes=["1m"], market="spot", exchange="binance")

        def subscribe(self, key, timeframe, listener):
            active.add((key, timeframe, listener))
            subscribed.set()

        def unsubscribe(self, key, timeframe, listener):
            active.discard((key, timeframe, listener))

    class Socket:
        async def accept(self):
            pass

        async def receive_json(self):
            return await incoming.get()

    async def service(_):
        return SimpleNamespace(market=Market())

    async def serve():
        with anyio.CancelScope() as scope:
            scopes.append(scope)
            await module.chart_stream(Socket())

    monkeypatch.setattr(module, "services", service)
    task = asyncio.create_task(serve())
    try:
        await asyncio.wait_for(subscribed.wait(), 2)
        # ASGI hosts can keep cancelling at each await during shutdown.
        scopes[0].cancel()
        await asyncio.wait_for(task, 2)
        assert not active
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_quiet_binance_connection_is_live_before_a_trade_and_transport_failure_recovers(monkeypatch):
    market = ChartWorkspaceMarket(None, None)
    key = "binance:spot:QQQBUSDT"
    seed = sample(key, "1m", 60000, closed=False)
    events, incoming, calls = asyncio.Queue(), asyncio.Queue(), []
    closed = asyncio.Event()

    async def resolve(_):
        return seed.symbol

    async def bars(*args, **kwargs):
        calls.append((args, kwargs))
        return seed

    class Wire:
        async def recv(self):
            value = await incoming.get()
            if isinstance(value, Exception):
                raise value
            return value

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            closed.set()

    monkeypatch.setattr(market, "resolve", resolve)
    monkeypatch.setattr(market, "bars", bars)
    monkeypatch.setattr(market.http, "websocket", lambda _: Wire())
    task = asyncio.create_task(market.streams._pump(key, "1m", {events}))

    async def until(check):
        while True:
            event = await asyncio.wait_for(events.get(), 2)
            if check(event):
                return event

    try:
        await until(lambda event: event.get("status") == "live")
        assert len(calls) == 1 and not closed.is_set(), "a healthy quiet market must keep its connection"
        assert events.empty(), "connection status must not invent a trade or a fresh price timestamp"
        await incoming.put(
            '{"E":123456,"k":{"t":60000,"T":119999,"o":"100","h":"104","l":"98","c":"103","v":"21","x":false}}'
        )
        trade = await until(lambda event: event.get("live") is True)
        assert trade["observed_at"] == 123456 and trade["bar"]["close"] == 103
        await incoming.put(ConnectionError("heartbeat failed"))
        failure = await until(lambda event: event.get("status") == "polling")
        assert "heartbeat failed" in failure["error"] and closed.is_set()
        fallback = await until(lambda event: event.get("type") == "bar")
        assert not fallback.get("live") and len(calls) == 2
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await market.close()


@pytest.mark.asyncio
async def test_historical_tail_gap_reloads_then_caches_complete_and_limited_pages(monkeypatch):
    import app.services.chart_bar_service as module
    clock = SimpleNamespace(now=120001.0, monotonic=lambda: clock.now, time=lambda: clock.now)
    monkeypatch.setattr(module, "time", clock)
    market = ChartWorkspaceMarket(None, None)
    calls = []
    async def load(key, timeframe, limit, start, end):
        calls.append(limit)
        result = sample(key, timeframe, 60000)
        if limit == 2 and len(calls) > 1:
            result.bars.extend(sample(key, timeframe, 120000).bars)
        return result
    monkeypatch.setattr(market.history, "_load_bars", load)
    async def read(limit):
        return await market.bars("binance:spot:BTCUSDT", "1m", limit, start=60000, end=179999)
    assert len((await read(2)).bars) == 1
    clock.now += 3
    assert len((await read(2)).bars) == 2
    await read(1)
    clock.now += 10
    assert len((await read(2)).bars) == 2
    assert len((await read(1)).bars) == 1
    assert calls == [2, 2, 1]
    await market.bars("binance:spot:BTCUSDT", "1m", 1, end=179999)
    clock.now += 3
    await market.bars("binance:spot:BTCUSDT", "1m", 1, end=179999)
    assert calls == [2, 2, 1, 1, 1]
    await market.close()
