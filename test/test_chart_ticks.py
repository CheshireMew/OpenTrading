import asyncio
from decimal import Decimal
from types import SimpleNamespace
import pytest
import httpx
from fastapi import FastAPI
from app.contracts.chart_workspace import ChartSymbol
from app.domain.market.ticks import TickDataError, individual
from app.services.chart_tick_market import ChartTickMarket

DAY_START = 1735689600000


def trade(identifier, *, at=None, price=100, quantity=None, maker=False):
    price, quantity = (
        Decimal(str(price)),
        Decimal(str(quantity if quantity is not None else (identifier % 7 + 1) / 100)),
    )
    return {
        "id": identifier,
        "time": DAY_START + 1000 if at is None else at,
        "price": str(price),
        "qty": str(quantity),
        "quoteQty": str(price * quantity),
        "isBuyerMaker": maker,
    }


class Venue:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []
        self.pause = None
        self.cancelled = False
        self.hint = None
        self.started = asyncio.Event()

    def groups(self):
        groups = []
        for row in self.rows:
            if groups and (groups[-1]["T"], groups[-1]["p"], groups[-1]["m"]) == (
                row["time"],
                row["price"],
                row["isBuyerMaker"],
            ):
                groups[-1]["l"] = row["id"]
                groups[-1]["q"] = str(Decimal(groups[-1]["q"]) + Decimal(row["qty"]))
            else:
                groups.append(
                    {
                        "a": len(groups),
                        "f": row["id"],
                        "l": row["id"],
                        "T": row["time"],
                        "p": row["price"],
                        "q": row["qty"],
                        "m": row["isBuyerMaker"],
                    }
                )
        return groups

    async def get_json(self, path, *, params, use_cache):
        self.calls.append((path, dict(params), use_cache))
        self.started.set()
        if self.pause:
            try:
                await self.pause.wait()
            except asyncio.CancelledError:
                self.cancelled = True
                raise
        rows = self.rows
        if path.endswith("aggTrades"):
            rows = self.groups()
            if self.hint is not None and "startTime" in params:
                rows = rows[self.hint :]
            rows = [
                row for row in rows if row["a"] >= params.get("fromId", 0) and row["T"] >= params.get("startTime", 0)
            ]
            return rows[: params["limit"]]
        if "fromId" not in params:
            return rows[-params["limit"] :]
        return [row for row in rows if row["id"] >= params["fromId"]][: params["limit"]]


def market(rows, monkeypatch, *, now=None):
    import app.services.chart_tick_market as module

    monkeypatch.setattr(module.time, "time", lambda: (now if now is not None else DAY_START + 5000) / 1000)
    info = ChartSymbol(
        id="binance:spot:TESTUSDT",
        symbol="TESTUSDT",
        name="TEST",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1s", "1m"],
    )
    venue = Venue(rows)

    async def resolve(_):
        return info

    service = ChartTickMarket(resolve, venue)
    service.history._weight_per_second = 1000000000
    return info, venue, service


@pytest.mark.asyncio
async def test_individual_and_count_cursors_preserve_every_trade_at_the_same_millisecond(monkeypatch):
    rows = [trade(i) for i in range(31)]
    info, venue, service = market(rows, monkeypatch)
    try:
        latest = await service.trades(info.id, limit=10)
        older = await service.trades(info.id, limit=10, before=latest.next_before)
        forward = await service.trades(info.id, limit=10, after=older.next_after)
        assert [row.id for row in latest.trades] == [str(i) for i in range(21, 31)]
        assert [row.id for row in older.trades] == [str(i) for i in range(11, 21)]
        assert forward.trades == latest.trades
        assert len({row.time for row in latest.trades + older.trades}) == 1
        first = await service.bars(info.id, "10T", limit=2)
        previous = await service.bars(info.id, "10T", limit=2, before=first.next_before)
        assert [(bar.firstTradeId, bar.lastTradeId, bar.tradeCount, bar.closed) for bar in first.bars] == [
            ("20", "29", 10, True),
            ("30", "30", 1, False),
        ]
        assert [(bar.firstTradeId, bar.lastTradeId) for bar in previous.bars] == [("0", "9"), ("10", "19")]
        assert previous.history_exhausted and len({bar.key for bar in previous.bars + first.bars}) == 4
        assert all(bar.closeTime == bar.time == DAY_START + 1000 for bar in previous.bars + first.bars)
        assert first.bars[0].volume == float(sum(Decimal(row["qty"]) for row in rows[20:30]))
        singles = await service.bars(info.id, "1T", limit=31)
        assert len(singles.bars) == 31 and all(bar.closed for bar in singles.bars)
        assert all(use_cache is False for _, _, use_cache in venue.calls)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_pine_tick_boundaries_preserve_asof_values_and_explicit_lookahead_groups(monkeypatch):
    rows = [trade(i, at=DAY_START + 1000 + i // 10, price=100 + i, quantity=1) for i in range(31)]
    info, venue, service = market(rows, monkeypatch)
    try:
        past = await service.bars(info.id, "10T", limit=3, through="14", boundary="asof")
        assert [(bar.firstTradeId, bar.lastTradeId, bar.close, bar.closed) for bar in past.bars] == [
            ("0", "9", 109, True),
            ("10", "14", 114, False),
        ]
        assert past.bars[-1].volume == 5 and past.bars[-1].closeTime == DAY_START + 1001
        future = await service.bars(info.id, "10T", limit=3, through="14", boundary="containing")
        assert future.bars[-1].lastTradeId == "19" and future.bars[-1].closed and future.bars[-1].close == 119
        same_time = await service.bars(info.id, "10T", limit=3, end=DAY_START + 1002, boundary="containing")
        assert same_time.bars[-1].lastTradeId == "19"
        ordinary = await service.bars(info.id, "10T", limit=3, before="15")
        assert [bar.lastTradeId for bar in ordinary.bars] == ["9"]
        with pytest.raises(ValueError):
            await service.bars(info.id, "10T", through="14", end=DAY_START + 1002)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_asof_tick_cut_does_not_learn_a_later_session_reset(monkeypatch):
    rows = [trade(i, at=DAY_START - 1 if i < 6 else DAY_START + 1, quantity=1) for i in range(16)]
    info, venue, service = market(rows, monkeypatch)
    try:
        past = await service.bars(info.id, "10T", through="5", boundary="asof")
        assert len(past.bars) == 1 and past.bars[0].closed is False
        confirmed = await service.bars(info.id, "10T", end=DAY_START, boundary="asof")
        assert confirmed.bars[0].closed is True
        containing = await service.bars(info.id, "10T", through="3", boundary="containing")
        assert len(containing.bars) == 1 and containing.bars[0].lastTradeId == "5" and containing.bars[0].closed
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_tick_session_boundary_closes_the_actual_short_tail_and_restarts_the_count(monkeypatch):
    rows = [trade(i, at=DAY_START - 2 if i < 6 else DAY_START + 2, maker=i % 2 == 0) for i in range(15)]
    info, venue, service = market(rows, monkeypatch)
    try:
        page = await service.bars(info.id, "10T", limit=3)
        assert [(bar.firstTradeId, bar.lastTradeId, bar.tradeCount, bar.closed) for bar in page.bars] == [
            ("0", "5", 6, True),
            ("6", "14", 9, False),
        ]
        previous = await service.bars(info.id, "10T", limit=3, before="6")
        assert previous.bars == page.bars[:1]
        assert page.bars[0].sessionEnd == page.bars[1].sessionStart == DAY_START
        for bar in page.bars:
            included = rows[int(bar.firstTradeId) : int(bar.lastTradeId) + 1]
            assert bar.buyVolume == float(
                sum((Decimal(row["qty"]) for row in included if not row["isBuyerMaker"]), Decimal(0))
            )
            assert bar.sellVolume == float(
                sum((Decimal(row["qty"]) for row in included if row["isBuyerMaker"]), Decimal(0))
            )
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_thousand_tick_groups_use_whole_quantities_and_read_real_split_boundaries(monkeypatch):
    rows = [
        trade(
            i,
            at=DAY_START + (1 if i < 999 else 2 if i < 1003 else 3 if i < 2000 else 4),
            price=100 if i < 999 else 105 if i < 1003 else 102 if i < 2000 else 98,
            quantity=(i % 13 + 1) / 100,
            maker=i >= 2000,
        )
        for i in range(2014)
    ]
    info, venue, service = market(rows, monkeypatch)
    try:
        result = await service.bars(info.id, "1000T", limit=3)
        assert [(bar.firstTradeId, bar.lastTradeId, bar.tradeCount, bar.closed) for bar in result.bars] == [
            ("0", "999", 1000, True),
            ("1000", "1999", 1000, True),
            ("2000", "2013", 14, False),
        ]
        for bar in result.bars:
            source = rows[int(bar.firstTradeId) : int(bar.lastTradeId) + 1]
            assert (bar.time, bar.closeTime) == (source[0]["time"], source[-1]["time"])
            assert bar.volume == float(sum(Decimal(row["qty"]) for row in source))
            assert (bar.open, bar.high, bar.low, bar.close) == tuple(
                float(value)
                for value in [
                    source[0]["price"],
                    max(Decimal(row["price"]) for row in source),
                    min(Decimal(row["price"]) for row in source),
                    source[-1]["price"],
                ]
            )
        assert sum(params["limit"] for path, params, _ in venue.calls if path.endswith("historicalTrades")) < 50
        assert any(params.get("fromId") == 999 for path, params, _ in venue.calls if path.endswith("historicalTrades"))
        bounded = await service.bars(info.id, "1000T", limit=3, end=DAY_START + 3)
        assert bounded.bars == result.bars[:1]
        assert not (await service.bars(info.id, "1T", end=DAY_START + 1)).bars
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_session_hint_is_verified_against_individual_timestamps_before_use(monkeypatch):
    rows = [trade(i, at=DAY_START + i, price=100 + i) for i in range(20)]
    info, venue, service = market(rows, monkeypatch)
    venue.hint = 12
    try:
        found = await service.history.first_at(info.symbol, DAY_START + 7, await service.history.latest(info.symbol))
        assert found == 7
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_tick_history_shares_requests_and_cancels_only_after_its_last_reader_leaves(monkeypatch):
    info, venue, service = market([trade(i) for i in range(31)], monkeypatch)
    venue.pause = asyncio.Event()
    a = asyncio.create_task(service.bars(info.id, "10T", limit=2))
    b = asyncio.create_task(service.bars(info.id, "10T", limit=2))
    try:
        await asyncio.wait_for(venue.started.wait(), 2)
        assert len(venue.calls) == 1
        a.cancel()
        with pytest.raises(asyncio.CancelledError):
            await a
        assert not venue.cancelled
        venue.pause.set()
        result = await b
        assert result.bars
        assert (await service.bars(info.id, "10T", limit=2)) is result
        service._cache.clear()
        venue.pause = asyncio.Event()
        venue.cancelled = False
        venue.started.clear()
        pending = asyncio.create_task(service.trades(info.id, after="2"))
        await asyncio.wait_for(venue.started.wait(), 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        for _ in range(5):
            await asyncio.sleep(0)
        assert venue.cancelled
    finally:
        a.cancel()
        b.cancel()
        await asyncio.gather(a, b, return_exceptions=True)
        await service.close()


@pytest.mark.parametrize(
    "change",
    [
        lambda rows: rows.pop(2),
        lambda rows: rows.insert(2, dict(rows[1])),
        lambda rows: rows[2].update(price="nan"),
        lambda rows: rows[2].update(qty="0"),
        lambda rows: rows[2].update(time=DAY_START - 1),
    ],
)
def test_invalid_or_missing_raw_trades_never_turn_into_complete_tick_candles(change):
    rows = [trade(i) for i in range(6)]
    change(rows)
    with pytest.raises(TickDataError):
        individual(rows)


@pytest.mark.asyncio
async def test_tick_routes_validate_cursor_identity_and_are_available_to_the_public_site(monkeypatch):
    from app.routers.chart_workspace import router, services
    from app.public_site import public_route

    info, venue, service = market([trade(i) for i in range(12)], monkeypatch)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(ticks=service))
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            page = await client.get(
                "/api/v1/chart-workspace/tick-bars", params={"symbol": info.id, "timeframe": "1T", "limit": 12}
            )
            assert page.status_code == 200 and len(page.json()["bars"]) == 12
            assert (
                len({bar["key"] for bar in page.json()["bars"]}) == 12 and page.headers["cache-control"] == "no-store"
            )
            for query in [
                {"timeframe": "2T"},
                {"before": "1.5"},
                {"before": "4", "end": DAY_START},
                {"limit": 1001},
                {"through": "1.5"},
                {"boundary": "invented"},
                {"through": "2", "before": "4"},
            ]:
                response = await client.get("/api/v1/chart-workspace/tick-bars", params={"symbol": info.id, **query})
                assert response.status_code == 422
            assert (
                await client.get(
                    "/api/v1/chart-workspace/trades", params={"symbol": info.id, "before": "2", "after": "1"}
                )
            ).status_code == 422
            asof = await client.get(
                "/api/v1/chart-workspace/tick-bars",
                params={"symbol": info.id, "timeframe": "10T", "through": "4", "boundary": "asof"},
            )
            assert (
                asof.status_code == 200
                and asof.json()["bars"][-1]["lastTradeId"] == "4"
                and not asof.json()["bars"][-1]["closed"]
            )
        assert public_route(SimpleNamespace(name="chart_trades")) and public_route(
            SimpleNamespace(name="chart_tick_bars")
        )

        async def resolve(_):
            return info.model_copy(update={"market": "usdm"})

        service.resolve = resolve
        with pytest.raises(ValueError, match="现货"):
            await service.bars(info.id, "1T")
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_native_trade_stream_is_shared_repairs_ids_and_never_relabels_old_prices_as_fresh(monkeypatch):
    info, venue, service = market([trade(i) for i in range(6)], monkeypatch)
    incoming = asyncio.Queue()
    connections = []
    closed = []
    messages = {"1T": [], "10T": []}

    class Socket:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            closed.append(True)

        async def recv(self):
            value = await incoming.get()
            if isinstance(value, BaseException):
                raise value
            return value

    def connect(url):
        connections.append(url)
        return Socket()

    service.websocket = connect
    tasks = [
        asyncio.create_task(
            service.pump(info.id, tf, lambda kind, tf=tf, **value: messages[tf].append({"type": kind, **value}))
        )
        for tf in messages
    ]

    async def wait(check):
        async with asyncio.timeout(3):
            while not check():
                for task in tasks:
                    if task.done():
                        await task
                await asyncio.sleep(0.005)

    async def event(identifier):
        import json

        row = venue.rows[identifier]
        await incoming.put(
            json.dumps(
                {
                    "e": "trade",
                    "E": DAY_START + 2000 + identifier,
                    "t": identifier,
                    "T": row["time"],
                    "p": row["price"],
                    "q": row["qty"],
                    "m": row["isBuyerMaker"],
                }
            )
        )

    try:
        await wait(lambda: all(any(m["type"] == "bar" for m in rows) for rows in messages.values()))
        assert connections == ["wss://stream.binance.com:9443/ws/testusdt@trade"]
        venue.rows.extend(trade(i, at=DAY_START + 1001 + i) for i in range(6, 10))
        for identifier in range(6, 10):
            await event(identifier)
        await event(9)
        await wait(
            lambda: any(
                m["type"] == "bar" and m["bar"]["lastTradeId"] == "9" and m["bar"]["closed"] for m in messages["10T"]
            )
        )
        calls = len(venue.calls)
        streamed = await service.bars(info.id, "1T", limit=4, through="9", boundary="asof")
        assert [bar.lastTradeId for bar in streamed.bars] == ["6", "7", "8", "9"]
        assert len(venue.calls) == calls, "already observed native trades should not reread REST history"
        # The native stream has no quoteQty. The trades endpoint must still
        # obtain the exchange's reported quote quantity instead of estimating it.
        venue.rows[6]["quoteQty"] = "1.2345"
        quoted = await service.trades(info.id, limit=4, after="5")
        assert quoted.trades[0].quoteQuantity == 1.2345
        assert any(params.get("fromId") == 6 for _, params, _ in venue.calls[calls:])
        # A worker can know an ID before this server's stream receives it.
        venue.rows.extend(trade(i, at=DAY_START + 1001 + i) for i in range(10, 12))
        ahead = await service.bars(info.id, "1T", limit=2, through="11", boundary="asof")
        assert [bar.lastTradeId for bar in ahead.bars] == ["10", "11"]
        await incoming.put(OSError("transport disconnected"))
        await wait(lambda: len(connections) == 2)
        venue.rows.append(trade(12, at=DAY_START + 1013))
        await event(12)
        await wait(lambda: any(m["type"] == "bar" and m["bar"]["lastTradeId"] == "12" for m in messages["10T"]))
        full = next(
            m for m in messages["10T"] if m["type"] == "bar" and m["bar"]["lastTradeId"] == "9" and m["bar"]["closed"]
        )
        assert full["bar"]["volume"] == float(sum(Decimal(row["qty"]) for row in venue.rows[:10]))
        for identifier in ("10", "11"):
            record = next(m for m in messages["1T"] if m["type"] == "bar" and m["bar"]["lastTradeId"] == identifier)
            assert record["live"] is False and record["observed_at"] == venue.rows[int(identifier)]["time"]
        latest = next(m for m in messages["1T"] if m["type"] == "bar" and m["bar"]["lastTradeId"] == "12")
        assert latest["live"] is True and latest["observed_at"] == DAY_START + 2012
        assert (
            len([m for m in messages["1T"] if m["type"] == "bar" and m.get("live") and m["bar"]["lastTradeId"] == "9"])
            == 1
        )
        tasks[0].cancel()
        await asyncio.gather(tasks[0], return_exceptions=True)
        assert info.symbol in service._streams and len(closed) == 1
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await service.close()
    assert len(closed) == 2 and not service._streams


@pytest.mark.asyncio
async def test_rest_only_tick_recovery_never_emits_a_live_trade(monkeypatch):
    info, venue, service = market([trade(i) for i in range(6)], monkeypatch)
    incoming = asyncio.Queue()
    messages = []

    class Socket:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def recv(self):
            return await incoming.get()

    service.websocket = lambda _: Socket()
    task = asyncio.create_task(
        service.pump(info.id, "1T", lambda kind, **value: messages.append({"type": kind, **value}))
    )

    async def wait(check):
        async with asyncio.timeout(4):
            while not check():
                if task.done():
                    await task
                await asyncio.sleep(0.005)

    try:
        await wait(lambda: any(m["type"] == "bar" for m in messages))
        venue.rows.append(trade(6, at=DAY_START + 1006))
        await wait(lambda: any(m["type"] == "bar" and m["bar"]["lastTradeId"] == "6" for m in messages))
        recovered = next(m for m in messages if m["type"] == "bar" and m["bar"]["lastTradeId"] == "6")
        assert recovered["live"] is False and recovered["observed_at"] == DAY_START + 1006
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await service.close()


@pytest.mark.asyncio
async def test_websocket_route_accepts_verified_custom_seconds_and_tick_counts(monkeypatch):
    from app.routers.chart_workspace import chart_stream
    import app.routers.chart_workspace as module
    from fastapi import WebSocketDisconnect

    info, venue, service = market([trade(i) for i in range(6)], monkeypatch)
    info = info.model_copy(update={"metadata": {"custom_timeframes": {"s": 299}}})
    subscribed = []
    sent = []

    async def resolve(_):
        return info

    async def services(_):
        return SimpleNamespace(
            market=SimpleNamespace(
                resolve=resolve, subscribe=lambda *args: subscribed.append(args[:2]), unsubscribe=lambda *args: None
            )
        )

    commands = iter([{"type": "subscribe", "symbol": info.id, "timeframe": tf} for tf in ["7s", "10T", "2T"]])

    class Socket:
        async def accept(self):
            pass

        async def receive_json(self):
            try:
                return next(commands)
            except StopIteration:
                raise WebSocketDisconnect()

        async def send_json(self, value):
            sent.append(value)

    monkeypatch.setattr(module, "services", services)
    try:
        await chart_stream(Socket())
        assert subscribed == [(info.id, "7s"), (info.id, "10T")]
        assert len(sent) == 1 and sent[0]["timeframe"] == "2T" and sent[0]["status"] == "error"
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_tick_deep_backtests_fail_before_a_run_or_engine_snapshot_is_created():
    from app.services.chart_workspace_runs import ChartPineRuns

    # Validation must precede every service/store access, including the queue.
    for timeframe in ("1T", "10T", "100T", "1000T"):
        with pytest.raises(ValueError, match="逐笔周期不支持深度回测"):
            await ChartPineRuns.create(SimpleNamespace(), SimpleNamespace(timeframe=timeframe), "fixture")


@pytest.mark.asyncio
async def test_frozen_node_engine_repeats_a_minute_strategy_using_ordered_tick_requests(tmp_path_factory, monkeypatch):
    import json
    import subprocess
    from app.services.chart_workspace_engine import freeze_engine, engine_worker
    from app.infra.node_runtime import resolve_node

    info, venue, service = market([trade(i, price=100 + i, quantity=1) for i in range(20)], monkeypatch)
    try:
        source = await service.bars(info.id, "10T")
    finally:
        await service.close()
    folder = tmp_path_factory.mktemp("e")
    identity = freeze_engine(folder)
    payload = {
        "source": '//@version=6\nstrategy("Tick snapshot",initial_capital=10000)\n[closes,volumes]=request.security_lower_tf(syminfo.tickerid,"10T",[close,volume])\nif bar_index==0 and array.size(closes)==2 and array.last(closes)==119 and array.sum(volumes)==20\n    strategy.entry("L",strategy.long,qty=1)',
        "request": {
            "symbol": info.id,
            "timeframe": "1m",
            "start": DAY_START,
            "end": DAY_START + 120000,
            "inputs": {},
            "props": {},
        },
        "symbol": info.model_dump(mode="json"),
        "frozen": True,
        "engine_snapshot": identity,
        "api": "http://127.0.0.1:1",
        "bars": [
            {
                "time": DAY_START + i * 60000,
                "closeTime": DAY_START + (i + 1) * 60000,
                "open": 100 + i * 10,
                "high": 101 + i * 10,
                "low": 99 + i * 10,
                "close": 100 + i * 10,
                "volume": 100,
                "closed": True,
            }
            for i in range(2)
        ],
        "series": {
            info.id + "|10T": {
                "symbol": info.model_dump(mode="json"),
                "bars": [bar.model_dump(mode="json") for bar in source.bars],
            }
        },
    }
    (folder / "input.json").write_text(json.dumps(payload), encoding="utf-8")
    previous = None
    for _ in range(2):
        process = subprocess.run(
            [resolve_node(), str(engine_worker(folder, identity)), str(folder)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert process.returncode == 0, (
            process.stderr,
            (folder / "error.json").read_text() if (folder / "error.json").exists() else "",
        )
        result = json.loads((folder / "result.json").read_text())
        assert (
            result["provenance"]["adapter"] == "opentrading-27" and result["provenance"]["engine_snapshot"] == identity
        )
        assert len(result["open_trades"]) == 1 and result["open_trades"][0]["entry_price"] == 110
        if previous is not None:
            assert result == previous
        previous = result


def test_frozen_node_footprint_engine_uses_saved_finer_rows_without_network(tmp_path_factory):
    import json
    import subprocess
    from app.contracts.chart_workspace import ChartSymbol
    from app.services.chart_workspace_engine import freeze_engine, engine_worker
    from app.infra.node_runtime import resolve_node

    info = ChartSymbol(
        id="binance:spot:TESTUSDT",
        symbol="TESTUSDT",
        name="Test",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1m", "5m"],
        metadata={"mintick": 0.01, "pointvalue": 1},
    )
    rows = [
        {
            "time": DAY_START + i * 60000,
            "closeTime": DAY_START + (i + 1) * 60000,
            "open": 10 if i % 2 == 0 else 12,
            "high": 12,
            "low": 10,
            "close": 12 if i % 2 == 0 else 10,
            "volume": 10,
            "closed": True,
        }
        for i in range(10)
    ]
    bars = [
        {
            "time": DAY_START + i * 300000,
            "closeTime": DAY_START + (i + 1) * 300000,
            "open": 10 if i == 0 else 12,
            "high": 12,
            "low": 10,
            "close": 12 if i == 0 else 10,
            "volume": 50,
            "closed": True,
        }
        for i in range(2)
    ]
    folder = tmp_path_factory.mktemp("e")
    identity = freeze_engine(folder)
    payload = {
        "source": '//@version=6\nstrategy("Footprint snapshot",initial_capital=10000)\nread(int n)=>\n    request.footprint(n)\nfootprint fp=read(100)\nif bar_index==0 and footprint.delta(fp)==10 and fp.rows().size()==3\n    strategy.entry("L",strategy.long,qty=1)',
        "request": {
            "symbol": info.id,
            "timeframe": "5m",
            "start": DAY_START,
            "end": DAY_START + 600000,
            "inputs": {},
            "props": {},
        },
        "symbol": info.model_dump(mode="json"),
        "frozen": True,
        "engine_snapshot": identity,
        "api": "http://127.0.0.1:1",
        "bars": bars,
        "series": {
            "@footprint:" + info.id + "|5m": {
                "kind": "footprint-source",
                "symbol": info.model_dump(mode="json"),
                "timeframe": "5m",
                "sources": [{"timeframe": "1m", "bars": rows}, {"timeframe": "5m", "bars": bars}],
            }
        },
    }
    (folder / "input.json").write_text(json.dumps(payload), encoding="utf-8")
    previous = None
    for _ in range(2):
        process = subprocess.run(
            [resolve_node(), str(engine_worker(folder, identity)), str(folder)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert process.returncode == 0, (
            process.stderr,
            (folder / "error.json").read_text() if (folder / "error.json").exists() else "",
        )
        result = json.loads((folder / "result.json").read_text())
        assert result["provenance"]["adapter"] == "opentrading-27" and len(result["open_trades"]) == 1
        assert result["open_trades"][0]["entry_price"] == 12
        if previous is not None:
            assert result == previous
        previous = result
