import asyncio
from types import SimpleNamespace

import pytest

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.services.chart_workspace_market import ChartWorkspaceMarket


def sample(key, timeframe, stamp, *, closed=True):
    info = ChartSymbol(id=key, symbol="BTCUSDT", name=key, exchange="binance", market="spot",
                       currency="USDT", timezone="Etc/UTC", session="24x7", timeframes=[timeframe])
    return ChartBars(symbol=info, timeframe=timeframe, source="fixture", bars=[
        ChartBar(time=stamp, closeTime=stamp + 60000, open=100, high=104, low=98, close=102, volume=20, closed=closed)])


@pytest.mark.asyncio
async def test_history_reads_share_across_visitors_and_keep_exact_market_and_cutoff(monkeypatch):
    market = ChartWorkspaceMarket(None, None)
    calls = []
    gate = asyncio.Event()

    async def load(key, timeframe, limit, start, end):
        calls.append((key, timeframe, limit, start, end))
        await gate.wait()
        return sample(key, timeframe, end - 60000)

    monkeypatch.setattr(market, "_load_bars", load)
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
    assert not market.bar_requests and not market.bar_cache


@pytest.mark.asyncio
async def test_live_tail_cache_is_short_and_does_not_cross_minute_boundaries(monkeypatch):
    import app.services.chart_workspace_market as module
    clock = SimpleNamespace(now=120001.0, monotonic=lambda: clock.now, time=lambda: clock.now)
    monkeypatch.setattr(module, "time", clock)
    market = ChartWorkspaceMarket(None, None)
    calls = []

    async def load(key, timeframe, limit, start, end):
        calls.append(end)
        return sample(key, timeframe, int(clock.now * 1000) // 60000 * 60000, closed=False)

    monkeypatch.setattr(market, "_load_bars", load)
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

    monkeypatch.setattr(market, "_load_bars", blocked)
    reader = asyncio.create_task(market.bars("binance:spot:BTCUSDT", "1m", end=120000))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    reader.cancel()
    await asyncio.gather(reader, return_exceptions=True)
    await cancelled.wait()
    assert not market.bar_requests and not market.bar_cache
    calls = 0

    async def retry(key, timeframe, *args):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ValueError("source unavailable")
        return sample(key, timeframe, 60000)

    monkeypatch.setattr(market, "_load_bars", retry)
    with pytest.raises(ValueError, match="source unavailable"):
        await market.bars("binance:spot:BTCUSDT", "1m", end=120000)
    await market.bars("binance:spot:BTCUSDT", "1m", end=120000)
    assert calls == 2
    for i in range(80):
        await market.bars("binance:spot:BTCUSDT", "1m", end=180000 + i)
    assert len(market.bar_cache) <= 64
    assert sum(len(result.bars) for _, result in market.bar_cache.values()) <= 32000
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

    monkeypatch.setattr(market, "_pump", pump)
    listeners = [asyncio.Queue() for _ in range(100)]
    for listener in listeners:
        market.subscribe("binance:spot:ETHUSDT", "15m", listener)
    await asyncio.sleep(0)
    assert started == [("binance:spot:ETHUSDT", "15m")]
    assert all(listener.qsize() == 1 for listener in listeners)
    task = market.channels[("binance:spot:ETHUSDT", "15m")][0]
    for listener in listeners[:-1]:
        market.unsubscribe("binance:spot:ETHUSDT", "15m", listener)
    assert not task.done() and len(market.channels) == 1
    market.unsubscribe("binance:spot:ETHUSDT", "15m", listeners[-1])
    await asyncio.gather(task, return_exceptions=True)
    assert task.cancelled() and not market.channels
    await market.close()


def test_stream_capacity_is_reported_and_released_subscriptions_can_be_reused(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import app.routers.chart_workspace as module
    from config import settings

    active = set()

    class Market:
        async def resolve(self, key):
            return SimpleNamespace(timeframes=["1m"])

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
            for i in range(8):
                socket.send_json({"type": "subscribe", "symbol": str(i), "timeframe": "1m", "generation": i})
                assert socket.receive_json()["status"] == "connecting"
            socket.send_json({"type": "subscribe", "symbol": "ninth", "timeframe": "1m", "generation": 10})
            error = socket.receive_json()
            assert error["status"] == "error" and error["generation"] == 10 and "上限" in error["error"]
            assert len(active) == 8
            socket.send_json({"type": "unsubscribe", "symbol": "0", "timeframe": "1m"})
            socket.send_json({"type": "subscribe", "symbol": "ninth", "timeframe": "1m", "generation": 11})
            assert socket.receive_json()["generation"] == 11 and len(active) == 8
        assert not active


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
    task = asyncio.create_task(market._pump(key, "1m", {events}))

    async def until(check):
        while True:
            event = await asyncio.wait_for(events.get(), 2)
            if check(event):
                return event

    try:
        await until(lambda event: event.get("status") == "live")
        assert len(calls) == 1 and not closed.is_set(), "a healthy quiet market must keep its connection"
        assert events.empty(), "connection status must not invent a trade or a fresh price timestamp"
        await incoming.put('{"E":123456,"k":{"t":60000,"T":119999,"o":"100","h":"104","l":"98","c":"103","v":"21","x":false}}')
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
