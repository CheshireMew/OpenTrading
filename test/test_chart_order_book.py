import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.services.chart_order_book import ChartOrderBookMarket, book_snapshot


def payload(sequence=1):
    return {'lastUpdateId': sequence, 'bids': [['99.99', '2.5'], ['99.98', '1']], 'asks': [['100.01', '1.5'], ['100.02', '3']]}


def test_book_snapshot_keeps_real_decimal_quantities_and_rejects_corrupt_or_crossed_books():
    result = book_snapshot(payload(12345678901234567890), 'test', 10)
    assert result['sequence'] == '12345678901234567890'
    assert result['bids'][0] == ['99.99', '2.5']
    assert result['asks'][0] == ['100.01', '1.5']
    for invalid in [None, {**payload(), 'lastUpdateId': True}, {**payload(), 'bids': [['101', '1']]},
                    {**payload(), 'asks': []}, {**payload(), 'asks': [['100', '-1']]},
                    {**payload(), 'bids': [['NaN', '1']]}, {**payload(), 'bids': [['1e-99999', '1']]},
                    {**payload(), 'asks': [['100', '1'], ['100.0', '2']]}]:
        with pytest.raises(ValueError):
            book_snapshot(invalid, 'test', 10)
    future = {'s': 'BTCUSDT', 'u': 4, 'b': payload()['bids'], 'a': payload()['asks'], 'E': 1000}
    assert book_snapshot(future, 'test', 10)['venue_time'] == 1000


class Upstream:
    def __init__(self):
        self.frames = asyncio.Queue()
        self.urls = []
        self.closed = 0

    @asynccontextmanager
    async def connect(self, url):
        self.urls.append(url)
        try:
            async def recv():
                frame = await self.frames.get()
                if isinstance(frame, Exception):
                    raise frame
                import json
                return json.dumps(frame)
            yield SimpleNamespace(recv=recv)
        finally:
            self.closed += 1


@pytest.mark.asyncio
async def test_shared_book_replaces_snapshots_filters_old_sequences_and_releases_upstream_on_last_viewer():
    upstream = Upstream()
    async def resolve(key):
        return SimpleNamespace(id=key, exchange='binance', market='spot', symbol='BTCUSDT')
    service = ChartOrderBookMarket(resolve, upstream.connect)
    async with service.subscribe('binance:spot:BTCUSDT') as first:
        assert (await first.get())['status'] == 'connecting'
        await upstream.frames.put(payload(10))
        assert (await first.get())['sequence'] == '10'
        # An unchanged, fresh snapshot still confirms the book is current.
        await upstream.frames.put(payload(10))
        assert (await first.get())['sequence'] == '10'
        async with service.subscribe('binance:spot:BTCUSDT') as second:
            assert (await second.get())['sequence'] == '10'
            assert len(upstream.urls) == 1
            await upstream.frames.put(payload(9))
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(first.get(), .02)
            await upstream.frames.put(payload(12))
            assert (await first.get())['sequence'] == '12'
            assert (await second.get())['sequence'] == '12'
        assert not upstream.closed
        await upstream.frames.put(ConnectionError('offline'))
        assert (await first.get())['status'] == 'reconnecting'
        async with service.subscribe('binance:spot:BTCUSDT') as second:
            assert (await second.get())['status'] == 'reconnecting'
    assert not service.channels
    assert upstream.closed == 1
    await service.close()


@pytest.mark.asyncio
async def test_future_source_checks_symbol_and_never_reuses_last_good_levels_after_a_bad_frame():
    upstream = Upstream()
    async def resolve(key):
        return SimpleNamespace(id=key, exchange='binance', market='usdm', symbol='BTCUSDT')
    service = ChartOrderBookMarket(resolve, upstream.connect)
    async with service.subscribe('binance:usdm:BTCUSDT') as queue:
        await queue.get()
        await upstream.frames.put({'s': 'ETHUSDT', 'u': 1, 'b': payload()['bids'], 'a': payload()['asks']})
        assert (await queue.get())['status'] == 'reconnecting'
        assert 'fstream.binance.com/ws/btcusdt@depth20@100ms' in upstream.urls[0]
    await service.close()


def test_websocket_route_sends_snapshot_and_closes_unsupported_symbols_without_leaking_subscriptions():
    from app.routers.chart_workspace import router
    from app.public_site import public_route
    closed = []
    class Books:
        @asynccontextmanager
        async def subscribe(self, symbol):
            if symbol == 'unsupported':
                raise ValueError('Unsupported')
            queue = asyncio.Queue(maxsize=1)
            queue.put_nowait(book_snapshot(payload(), symbol, 100))
            try:
                yield queue
            finally:
                closed.append(symbol)
    app = FastAPI()
    app.include_router(router)
    service = SimpleNamespace(closed=False, market=SimpleNamespace(order_books=Books()))
    app.state.runtime_services = SimpleNamespace(require_api=lambda: SimpleNamespace(chart_workspace=service))
    assert public_route(next(route for route in router.routes if getattr(route, 'name', None) == 'chart_order_book_stream'))
    with TestClient(app) as client:
        with client.websocket_connect('/chart-workspace/order-book/stream?symbol=book') as websocket:
            assert websocket.receive_json()['bids'][0] == ['99.99', '2.5']
        with client.websocket_connect('/chart-workspace/order-book/stream?symbol=unsupported') as websocket:
            assert websocket.receive_json()['status'] == 'unavailable'
            with pytest.raises(WebSocketDisconnect):
                websocket.receive_json()
    assert closed == ['book']


@pytest.mark.asyncio
async def test_asgi_host_cancellation_finishes_order_book_tasks_and_upstream_cleanup(monkeypatch):
    import json
    import anyio
    import app.routers.chart_workspace as module

    sent, reader_closed, upstream_closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    scopes = []

    class Wire:
        first = True

        async def recv(self):
            if self.first:
                self.first = False
                return json.dumps(payload())
            await asyncio.Event().wait()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            await asyncio.sleep(0)
            upstream_closed.set()

    class Socket:
        async def accept(self):
            pass

        async def send_json(self, message):
            if 'bids' in message:
                sent.set()

        async def receive_text(self):
            try:
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0)
                reader_closed.set()

    async def resolve(key):
        return SimpleNamespace(id=key, exchange='binance', market='spot', symbol='BTCUSDT')

    books = ChartOrderBookMarket(resolve, lambda _: Wire())

    async def services(_):
        return SimpleNamespace(market=SimpleNamespace(order_books=books))

    async def serve():
        with anyio.CancelScope() as scope:
            scopes.append(scope)
            await module.chart_order_book_stream(Socket(), 'binance:spot:BTCUSDT')

    monkeypatch.setattr(module, 'services', services)
    task = asyncio.create_task(serve())
    try:
        await asyncio.wait_for(sent.wait(), 2)
        scopes[0].cancel()
        await asyncio.wait_for(task, 2)
        assert not books.channels
        assert reader_closed.is_set()
        assert upstream_closed.is_set()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await books.close()
