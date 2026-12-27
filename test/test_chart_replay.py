import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.routers.chart_workspace import chart_replay_bars
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.public_site import public_route
from app.services.market.history_range_coordinator import HistoryRangeCoordinator
from app.domain.market.candles import candle_end_ms, current_candle_open_ms


@pytest.mark.asyncio
async def test_paper_funding_reads_actual_settlement_marks_and_pages_without_inventing_missing_data():
    calls = []
    payload = [{"fundingTime": time, "fundingRate": "-0.0001", "markPrice": "101.25"} for time in range(1000)]

    class Client:
        async def get_json(self, path, **kwargs):
            calls.append((path, kwargs))
            return payload

    market = ChartWorkspaceMarket(SimpleNamespace(usdm=SimpleNamespace(client=Client())), None)
    info = ChartSymbol(
        id="binance:usdm:BTCUSDT",
        symbol="BTCUSDT",
        name="BTC",
        exchange="binance",
        market="usdm",
        currency="USDT",
        timeframes=["1m"],
    )

    async def resolve(key):
        return info

    market.resolve = resolve
    try:
        result = await market.funding(info.id, 0, 2000)
        assert len(result.items) == 1000 and result.next_start == 1000
        assert result.items[0].rate == -0.0001 and result.items[0].markPrice == 101.25
        assert calls[0][0] == "/fapi/v1/fundingRate" and calls[0][1]["params"]["startTime"] == 0
        payload[:] = [{"fundingTime": 1000, "fundingRate": "0.1"}]
        with pytest.raises(ValueError, match="结算价格"):
            await market.funding(info.id, 1000, 2000)
        info.market = "spot"
        with pytest.raises(ValueError, match="U 本位"):
            await market.funding(info.id, 0, 2000)
        assert public_route(SimpleNamespace(name="chart_funding"))
    finally:
        await market.close()


@pytest.mark.parametrize("missing", [False, True])
def test_index_replay_coverage_allows_lunch_but_detects_a_missing_trading_minute(missing):
    from datetime import datetime, timezone
    from app.services.chart_index_catalog import index_symbol
    from app.services.chart_replay_coverage import index_replay_coverage

    def stamp(hour, minute):
        return int(datetime(2026, 11, 23, hour, minute, tzinfo=timezone.utc).timestamp() * 1000)

    times = [stamp(3, 29), stamp(5, 0)] + ([] if missing else [stamp(5, 1)])
    bars = [
        ChartBar(time=value, closeTime=value + 60000, open=100, high=101, low=99, close=100, closed=True)
        for value in times
    ]
    coverage = index_replay_coverage(index_symbol("CN_CSI300"), stamp(3, 29), stamp(5, 2), bars, 200)
    assert coverage.complete is not missing
    assert [(item.start, item.end) for item in coverage.non_trading_ranges] == [(stamp(3, 30), stamp(5, 0))]
    assert [(item.start, item.end) for item in coverage.missing_ranges] == (
        [(stamp(5, 1), stamp(5, 2))] if missing else []
    )


def test_index_replay_skips_a_verified_holiday_and_uses_the_next_early_close():
    from datetime import datetime, timezone
    from app.services.chart_index_catalog import index_symbol
    from app.services.chart_replay_coverage import index_replay_coverage

    start = int(datetime(2026, 11, 26, tzinfo=timezone.utc).timestamp() * 1000)
    coverage = index_replay_coverage(index_symbol("US_SP500"), start, start + 86400000, [], 200)
    assert coverage.complete and not coverage.missing_ranges
    assert coverage.next_start == int(datetime(2026, 11, 27, 14, 30, tzinfo=timezone.utc).timestamp() * 1000)
    from app.infra.market_calendar import session_windows

    windows = session_windows("US", datetime(2026, 11, 27).date(), datetime(2026, 11, 27).date())
    assert windows == ((coverage.next_start, int(datetime(2026, 11, 27, 18, tzinfo=timezone.utc).timestamp() * 1000)),)


@pytest.mark.parametrize("missing", [False, True])
def test_daily_replay_checks_real_sessions_and_allows_weekends(missing):
    from datetime import datetime, timezone
    from app.services.chart_index_catalog import index_symbol
    from app.services.chart_replay_coverage import daily_replay_coverage

    def stamp(day):
        return int(datetime(2024, 1, day, tzinfo=timezone.utc).timestamp() * 1000)

    days = [5, 8] if missing else [5, 8, 9]
    bars = [
        ChartBar(time=stamp(day), closeTime=stamp(day + 1), open=100, high=101, low=99, close=100, closed=True)
        for day in days
    ]
    coverage = daily_replay_coverage(index_symbol("US_SP500"), "1d", stamp(5), stamp(10), bars, 1000)
    assert coverage.complete is not missing
    assert [(row.start, row.end) for row in coverage.non_trading_ranges] == [(stamp(6), stamp(8))]
    assert [(row.start, row.end) for row in coverage.missing_ranges] == ([(stamp(9), stamp(10))] if missing else [])


def test_daily_replay_on_windows_accepts_pre_epoch_dates():
    from datetime import datetime, timezone
    from app.services.chart_index_catalog import index_symbol
    from app.services.chart_replay_coverage import daily_replay_coverage

    def stamp(day):
        return int(datetime(1968, 7, day, tzinfo=timezone.utc).timestamp() * 1000)

    bars = [
        ChartBar(time=stamp(day), closeTime=stamp(day + 1), open=100, high=101, low=99, close=100, closed=True)
        for day in [5, 8]
    ]
    coverage = daily_replay_coverage(index_symbol("US_SP500"), "1d", stamp(5), stamp(9), bars, 1000)
    assert coverage.complete


@pytest.mark.asyncio
async def test_replay_history_shares_concurrent_requests_and_excludes_future_and_forming_bars():
    market = ChartWorkspaceMarket(None, None)
    symbol = ChartSymbol(
        id="binance:spot:BTCUSDT",
        symbol="BTCUSDT",
        name="BTC",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1m"],
    )
    calls = []
    release = asyncio.Event()

    async def bars(*args):
        calls.append(args)
        await release.wait()
        return ChartBars(
            symbol=symbol,
            timeframe="1m",
            source="fixture",
            bars=[
                ChartBar(time=0, open=100, high=105, low=95, close=102, closeTime=60000, closed=True),
                ChartBar(time=60000, open=102, high=108, low=101, close=107, closeTime=120000, closed=True),
                ChartBar(time=120000, open=107, high=108, low=100, close=105, closeTime=180000, closed=False),
            ],
        )

    market.bars = bars
    first = asyncio.create_task(market.replay_bars(symbol.id, "1m", 1000, 0, 60000))
    second = asyncio.create_task(market.replay_bars(symbol.id, "1m", 1000, 0, 60000))
    await asyncio.sleep(0)
    release.set()
    try:
        a, b = await asyncio.gather(first, second)
        assert len(calls) == 1
        assert calls[0][-1] == 59999
        assert [bar.time for bar in a.bars] == [0]
        assert a == b
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_replay_route_validates_ranges_and_public_history_cache():
    class Market:
        async def replay_bars(self, *args):
            return SimpleNamespace(bars=[1])

    service = SimpleNamespace(market=Market())
    response = Response()
    await chart_replay_bars(response, "asset", "1m", 120000, 0, 1000, service)
    assert response.headers["cache-control"] == "public, max-age=86400"
    with pytest.raises(HTTPException) as error:
        await chart_replay_bars(Response(), "asset", "1m", 60000, 60000, 1000, service)
    assert error.value.status_code == 422
    assert public_route(SimpleNamespace(name="chart_replay_bars"))


def test_replay_http_route_accepts_real_pre1970_index_history():
    from datetime import datetime, timezone
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.routers.chart_workspace import router, services
    from app.services.chart_index_catalog import index_symbol

    first = int(datetime(1957, 3, 4, tzinfo=timezone.utc).timestamp() * 1000)
    calls = []

    class Market:
        async def replay_bars(self, *args):
            calls.append(args)
            return ChartBars(
                symbol=index_symbol("US_SP500"),
                timeframe="1d",
                source="cache",
                bars=[
                    ChartBar(
                        time=first,
                        open=44.06,
                        high=44.21,
                        low=43.85,
                        close=44.06,
                        closeTime=first + 86400000,
                        closed=True,
                    )
                ],
            )

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=Market())
    with TestClient(app) as client:
        result = client.get(
            "/chart-workspace/replay/bars",
            params={
                "symbol": "index:index:US_SP500",
                "timeframe": "1d",
                "start": first,
                "end": first + 86400000,
                "limit": 1,
            },
        )
    assert result.status_code == 200 and result.json()["bars"][0]["time"] == first
    assert calls == [("index:index:US_SP500", "1d", 1, first, first + 86400000)]


@pytest.mark.asyncio
@pytest.mark.parametrize("cached_count", [0, 2])
async def test_replay_downloads_only_missing_minutes_near_the_start_and_reuses_them(cached_count):
    start, step = 1577836800000, 60000
    source = [[start + i * step, 100, 102, 99, 101, 2] for i in range(5)]

    class Store:
        def __init__(self):
            self.rows = {int(row[0]): row for row in source[:cached_count]}

        def get_range(self, symbol, timeframe, since, until):
            return [row for time, row in sorted(self.rows.items()) if since <= time <= until]

        def save(self, symbol, timeframe, rows):
            self.rows.update({int(row[0]): row for row in rows})

    store, requests = Store(), []
    market = ChartWorkspaceMarket(None, None)
    market.history.crypto.history_ranges = HistoryRangeCoordinator(store)
    symbol = ChartSymbol(
        id="binance:spot:BTCUSDT",
        symbol="BTCUSDT",
        name="BTC",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1m"],
    )

    async def resolve(key):
        return symbol

    async def fetch(info, timeframe, limit, since, until):
        requests.append((since, until))
        return [row for row in source if since <= row[0] <= until][:limit]

    market.resolve, market.history.crypto.fetch_rows = resolve, fetch
    try:
        first = await market.replay_bars(symbol.id, "1m", 5, start, start + 5 * step)
        second = await market.replay_bars(symbol.id, "1m", 5, start, start + 5 * step)
        assert [bar.time for bar in first.bars] == [row[0] for row in source]
        assert second == first
        assert requests == [(start + cached_count * step, start + 5 * step - 1)]
        for cutoff in (start + 5 * step, start + 5 * step + 15000):
            latest = await market.replay_bars(symbol.id, "1m", 1, None, cutoff)
            assert [b.time for b in latest.bars] == [start + 4 * step]
            assert latest.bars[0].closed
    finally:
        await market.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("timeframe", ["1s", "1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"])
async def test_chart_pages_reuse_partial_cache_at_calendar_boundaries_without_persisting_forming_bars(
    timeframe, monkeypatch
):
    import app.services.chart_bar_service as module

    first = current_candle_open_ms(1709164800000, timeframe)  # February 29, 2024.
    times = [first]
    for _ in range(5):
        times.append(candle_end_ms(times[-1], timeframe))
    source = [[stamp, 100, 103, 99, 102, 10] for stamp in times]
    now = times[-1] + (candle_end_ms(times[-1], timeframe) - times[-1]) // 2
    monkeypatch.setattr(module.time, "time", lambda: now / 1000)

    class Store:
        def __init__(self):
            self.rows = {int(row[0]): row for row in (source[2], source[4])}

        def get_range(self, symbol, period, since, until):
            return [row for stamp, row in sorted(self.rows.items()) if since <= stamp <= until]

        def save(self, symbol, period, rows):
            self.rows.update({int(row[0]): row for row in rows})

    store, requests = Store(), []
    market = ChartWorkspaceMarket(None, None)
    market.history.crypto.history_ranges = HistoryRangeCoordinator(store)
    symbol = ChartSymbol(
        id="binance:spot:BTCUSDT",
        symbol="BTCUSDT",
        name="BTC",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=[timeframe],
    )

    async def resolve(_):
        return symbol

    async def fetch(info, period, limit, start, end):
        requests.append((start, end))
        return [row for row in source if start <= row[0] <= end][:limit]

    market.resolve, market.history.crypto.fetch_rows = resolve, fetch
    try:
        latest = await market.bars(symbol.id, timeframe, 4, end=now)
        assert [bar.time for bar in latest.bars] == times[2:]
        assert [bar.closed for bar in latest.bars] == [True, True, True, False]
        assert times[-1] not in store.rows
        assert requests == [(times[3], times[4] - 1), (times[5], now)]
        requests.clear()
        closed = await market.bars(symbol.id, timeframe, 3, end=times[5] - 1)
        assert [bar.time for bar in closed.bars] == times[2:5]
        assert requests == []
        older = await market.bars(symbol.id, timeframe, 3, end=times[2] - 1)
        assert [bar.time for bar in older.bars] == times[:2]
        assert not ({bar.time for bar in older.bars} & {bar.time for bar in closed.bars})
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_cold_chart_page_fetches_confirmed_and_forming_candles_together_then_reuses_history(monkeypatch):
    import app.services.chart_bar_service as module

    start, step = 1577836800000, 60000
    source = [[start + i * step, 100, 102, 99, 101, 2] for i in range(200)]
    now = source[-1][0] + 30000
    monkeypatch.setattr(module.time, "time", lambda: now / 1000)

    class Store:
        def __init__(self):
            self.rows = {}

        def get_range(self, symbol, timeframe, since, until):
            return [row for stamp, row in sorted(self.rows.items()) if since <= stamp <= until]

        def save(self, symbol, timeframe, rows):
            self.rows.update({int(row[0]): row for row in rows})

    store, requests = Store(), []
    market = ChartWorkspaceMarket(None, None)
    market.history.crypto.history_ranges = HistoryRangeCoordinator(store)
    symbol = ChartSymbol(
        id="binance:spot:BTCUSDT",
        symbol="BTCUSDT",
        name="BTC",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1m"],
    )

    async def resolve(_):
        return symbol

    async def fetch(info, timeframe, limit, since, until):
        requests.append((limit, since, until))
        return [row for row in source if since <= row[0] <= until][:limit]

    market.resolve, market.history.crypto.fetch_rows = resolve, fetch
    try:
        first = await market.bars(symbol.id, "1m", 200, end=now)
        assert len(first.bars) == 200
        assert requests == [(200, start, now)]
        assert len(store.rows) == 199 and source[-1][0] not in store.rows
        requests.clear()
        warm = await market.bars(symbol.id, "1m", 200, end=now)
        assert warm == first
        assert requests == []
        from types import SimpleNamespace

        clock = module.time.monotonic
        monkeypatch.setattr(module, "time", SimpleNamespace(time=lambda: now / 1000, monotonic=lambda: clock() + 3))
        await market.bars(symbol.id, "1m", 200, end=now)
        assert requests == [(1, source[-1][0], now)]
    finally:
        await market.close()
