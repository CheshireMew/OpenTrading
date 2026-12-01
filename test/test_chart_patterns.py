import asyncio
import time
from contextlib import asynccontextmanager
from threading import Event
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.contracts.chart_patterns import PatternSearchRequest
from app.domain.chart_patterns import PatternMatcher, PatternSearchCancelled
from app.routers.chart_workspace import router
from app.services.chart_pattern_search import ChartPatternSearch, discontinuities

START = 1_735_689_600_000
STEP = 300_000
SYMBOL = ChartSymbol(id="binance:spot:BTCUSDT", symbol="BTCUSDT", name="BTC/USDT", exchange="binance",
    market="spot", currency="USDT", timeframes=["5m", "1h", "1d", "1M"])


def candles(values, start=START, step=STEP):
    return [ChartBar(time=start + i * step, closeTime=start + (i + 1) * step, closed=True,
        open=float(value), high=float(value) * 1.001, low=float(value) * .999, close=float(value), volume=1)
        for i, value in enumerate(values)]


def structured_candles(values, start=START, body=.002, upper=.006, lower=.0003):
    closes = np.asarray(values)
    opens = closes * np.exp(-np.asarray(body))
    highs = np.maximum(opens, closes) * np.exp(upper)
    lows = np.minimum(opens, closes) * np.exp(-np.asarray(lower))
    return [bar.model_copy(update={"open": float(open_price), "high": float(high), "low": float(low)})
        for bar, open_price, high, low in zip(candles(closes, start), opens, highs, lows)]


def shape(size=60):
    x = np.linspace(0, 1, size)
    return np.sin(x * 3 * np.pi) + .6 * np.sin(x * 7 * np.pi) + x


def dataset():
    rng = np.random.default_rng(720)
    values = 30_000 * np.exp(np.cumsum(rng.normal(0, .005, 2400)))
    for index, price in ((75, 18_000), (985, 41_000), (2300, 65_000)):
        values[index:index + 60] = price * np.exp(.02 * shape())
    return candles(values)


class Market:
    def __init__(self, rows):
        self.rows = rows
        self.requests = []

    async def resolve(self, symbol):
        assert symbol == SYMBOL.id
        return SYMBOL

    async def bars(self, symbol, timeframe, limit=1000, start=None, end=None):
        self.requests.append((symbol, timeframe, limit, start, end))
        rows = [bar for bar in self.rows if (start is None or bar.time >= start) and (end is None or bar.time <= end)]
        return ChartBars(symbol=SYMBOL, timeframe=timeframe, bars=rows[:limit] if start is not None else rows[-limit:], source="fixture")

    async def replay_bars(self, symbol, timeframe, limit, start, end):
        return await self.bars(symbol, timeframe, limit, start, end - 1)


async def complete(service, request):
    job = await service.create(request)
    await service.tasks[job.id]
    result = service.get(job.id)
    assert result.status == "completed", result.error
    return result.result


@pytest.mark.asyncio
async def test_search_finds_price_scaled_patterns_across_pages_and_excludes_query_future_and_duplicates(monkeypatch):
    monkeypatch.setattr('app.services.chart_pattern_search.HISTORY_BATCH', 1000)
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    result = await complete(service, PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", start=rows[2300].time,
        end=rows[2360].time, search_start=START, horizon=20, top_k=10))
    assert len(result.query) == 60
    assert result.examined_bars == 2300
    assert result.examined_windows == 2300 - 60 - 20 + 1
    assert result.matches[0].similarity > 99.9
    starts = [item.start for item in result.matches[:2]]
    assert rows[75].time in starts and rows[985].time in starts, "a match straddling the 1000-bar page must be retained"
    for index, item in enumerate(result.matches):
        assert item.future[-1].closeTime <= result.query[0].time
        assert len(item.future) == 20
        for other in result.matches[index + 1:]:
            assert item.end <= other.start or other.end <= item.start
    assert all(request[2] <= 1000 for request in market.requests)
    assert not service.tasks
    await service.close()


def test_ranking_ignores_future_returns_and_amplitude_option_distinguishes_identical_shapes():
    query = candles(60_000 * np.exp(.01 * shape()))
    past = candles(20_000 * np.exp(.06 * shape()), start=START - 300 * STEP)
    close = candles(40_000 * np.exp(.01 * shape()), start=START - 150 * STEP)
    from app.domain.chart_patterns import Candidate
    future = candles([21_000] * 20, start=past[-1].closeTime)
    future2 = candles([40_000] * 20, start=close[-1].closeTime)
    engine = PatternMatcher(query, 20, False, Event())
    engine.candidates = [Candidate(0, past, future), Candidate(0, close, future2)]
    original = engine.finish(2)
    engine.candidates[0].future = candles([900_000] * 20, start=past[-1].closeTime)
    changed = engine.finish(2)
    assert [(item.start, item.similarity) for item in original] == [(item.start, item.similarity) for item in changed]
    assert original[0].future_change_pct != changed[0].future_change_pct
    engine.match_amplitude = True
    assert engine.finish(2)[0].start == close[0].time
    engine.stop.set()
    with pytest.raises(PatternSearchCancelled):
        engine.finish(2)


@pytest.mark.parametrize("compact", [False, True])
def test_same_close_trend_prefers_similar_wicks_and_body_direction_at_other_price_levels(compact):
    from app.domain.chart_patterns import Candidate
    values = 60_000 * np.exp(.01 * shape())
    query = structured_candles(values)
    similar = structured_candles(values / 3, START - 450 * STEP)
    opposite_wicks = structured_candles(values / 2, START - 300 * STEP, upper=.0003, lower=.006)
    opposite_bodies = structured_candles(values * 1.2, START - 150 * STEP, body=-.002)
    engine = PatternMatcher(query, 20, False, Event())
    for past in (opposite_wicks, opposite_bodies, similar):
        future = candles([past[-1].close] * 20, past[-1].closeTime)
        rows = np.asarray([[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, False]
            for bar in past]) if compact else past
        engine.candidates.append(Candidate(0, rows, future))
    matches = engine.finish(3)
    assert matches[0].start == similar[0].time and matches[0].similarity > 99.99
    scores = {item.start: item.similarity for item in matches}
    assert scores[similar[0].time] > scores[opposite_wicks[0].time] + 1
    assert scores[similar[0].time] > scores[opposite_bodies[0].time] + 1
    assert min(scores.values()) > 90, "candle details are soft cues, not hard matching requirements"


def test_small_candle_timing_and_size_differences_remain_similar_even_with_flat_candles():
    from app.domain.chart_patterns import Candidate
    values = 60_000 * np.exp(.01 * shape())
    body, upper, lower = np.zeros(60), np.zeros(60), np.zeros(60)
    body[20:25], upper[20:25], lower[20:25] = .001, .004, .0003
    query = structured_candles(values, body=body, upper=upper, lower=lower)
    past = structured_candles(values / 2, START - 150 * STEP,
        body=np.roll(body, 2) * .9, upper=np.roll(upper, 2) * .85, lower=np.roll(lower, 2) * 1.1)
    engine = PatternMatcher(query, 20, False, Event())
    engine.candidates = [Candidate(0, past, candles([past[-1].close] * 20, past[-1].closeTime))]
    assert engine.finish(1)[0].similarity > 96


@pytest.mark.asyncio
async def test_gaps_and_forming_candles_cannot_enter_query_or_candidate_windows():
    rows = dataset()
    rows[1005].closed = False
    service = ChartPatternSearch(Market(rows))
    result = await complete(service, PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time,
        bars=60, search_start=START, horizon=20))
    assert all(not (item.start <= rows[1005].time < item.future[-1].closeTime) for item in result.matches)
    assert result.skipped_gaps == 1 and result.partial
    broken = await service.create(PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", start=rows[985].time,
        end=rows[1045].time, search_start=START, horizon=20))
    await service.tasks[broken.id]
    assert service.get(broken.id).status == "failed"
    assert "缺失" in service.get(broken.id).error
    await service.close()


@pytest.mark.asyncio
async def test_recent_query_uses_requested_number_of_closed_bars_and_replay_cutoff():
    rows = dataset()
    rows[2360].closed = False
    service = ChartPatternSearch(Market(rows))
    result = await complete(service, PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time + STEP // 2,
        bars=60, search_start=START, horizon=20))
    assert len(result.query) == 60
    assert result.query[-1].closeTime == rows[2360].time
    assert all(item.future[-1].closeTime <= result.query[0].time for item in result.matches)
    await service.close()


@pytest.mark.asyncio
async def test_cancel_before_start_and_during_history_read_releases_capacity():
    market = Market(dataset())
    service = ChartPatternSearch(market)
    request = PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=START + 2360 * STEP, search_start=START)
    queued = await service.create(request)
    assert service.cancel(queued.id).status == "cancelled"
    await asyncio.gather(*list(service.tasks.values()), return_exceptions=True)
    await asyncio.sleep(0)
    assert not service.tasks and not service.stops
    blocked = asyncio.Event()
    original = market.bars

    async def wait_history(*args):
        if args[3] is not None:
            blocked.set()
            await asyncio.Event().wait()
        return await original(*args)

    market.bars = wait_history
    active = await service.create(request)
    await asyncio.wait_for(blocked.wait(), 5)
    service.cancel(active.id)
    await asyncio.gather(*list(service.tasks.values()), return_exceptions=True)
    assert service.get(active.id).status == "cancelled"
    await service.close()


def test_month_boundaries_and_exchange_closed_sessions_are_not_missing_data():
    from app.services.chart_pattern_search import advance
    from app.services.chart_index_catalog import index_symbol
    jan = int(__import__('datetime').datetime(2024, 1, 1, tzinfo=__import__('datetime').timezone.utc).timestamp() * 1000)
    assert advance(jan, "1M", 2) == jan + 60 * 86_400_000
    friday = int(__import__('datetime').datetime(2026, 11, 27, tzinfo=__import__('datetime').timezone.utc).timestamp() * 1000)
    monday = friday + 3 * 86_400_000
    bars = candles([100], friday, 86_400_000) + candles([101], monday, 86_400_000)
    assert discontinuities(bars, index_symbol("US_SP500"), "1d") == [False]
    assert discontinuities(bars, SYMBOL, "1d") == [True]


def test_http_contract_create_poll_cancel_and_invalid_request():
    market = Market(dataset())
    service = ChartPatternSearch(market)

    @asynccontextmanager
    async def lifespan(_):
        yield
        await service.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(router, prefix="/api/v1")
    app.state.runtime_services = SimpleNamespace(require_api=lambda: SimpleNamespace(
        chart_workspace=SimpleNamespace(patterns=service, market=market, closed=False)))
    base = "/api/v1/chart-workspace/pattern-searches"
    with TestClient(app) as client:
        invalid = client.post(base, json={"symbol": SYMBOL.id, "timeframe": "5m", "end": START, "bars": 2})
        assert invalid.status_code == 422
        created = client.post(base, json={"symbol": SYMBOL.id, "timeframe": "5m", "end": START + 2360 * STEP, "search_start": START, "bars": 60})
        assert created.status_code == 200
        key = created.json()["id"]
        deadline = time.monotonic() + 30
        while True:
            response = client.get(base + "/" + key)
            assert response.status_code == 200
            payload = response.json()
            if payload["status"] not in {"queued", "running"} or time.monotonic() > deadline:
                break
            time.sleep(.02)
        assert payload["status"] == "completed", payload["error"]
        assert len(payload["result"]["query"]) == 60
        assert payload["result"]["matches"][0]["similarity"] > 99
        assert client.post(base + "/" + key + "/cancel").status_code == 200
        assert client.get(base + "/missing").status_code == 404
        before = len(market.requests)
        async def resolve_eth(_):
            return SYMBOL.model_copy(update={"id":"binance:spot:ETHUSDT", "symbol":"ETHUSDT"})
        market.resolve = resolve_eth
        rejected = client.post(base, json={"symbol":"binance:spot:ETHUSDT", "timeframe":"5m", "end":START+2360*STEP})
        assert rejected.status_code == 422 and "BTC" in rejected.json()["detail"]
        assert len(market.requests) == before


@pytest.mark.asyncio
async def test_full_history_locates_listing_before_scanning_minute_candles():
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    result = await complete(service, PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time,
        search_start=0, bars=60, horizon=20))
    assert result.search_start == START
    assert len(market.requests) == 3, "query + monthly overview + one batched history read"
    assert market.requests[1][1] == "1M"
    assert result.matches[0].similarity > 99
    await service.close()


@pytest.mark.asyncio
async def test_history_cache_reuses_columns_and_fetches_only_new_tail():
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    request = PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time,
        search_start=START, bars=60, horizon=20)
    first = await complete(service, request)
    before = len(market.requests)
    second = await complete(service, request)
    assert len(market.requests) == before + 2, "only query and overview reload; historical columns are reused"
    assert [(item.start,item.similarity) for item in first.matches] == [(item.start,item.similarity) for item in second.matches]
    before = len(market.requests)
    await complete(service, request.model_copy(update={'end':rows[2361].time}))
    new_history = [item for item in market.requests[before:] if item[1]=='5m' and item[3] is not None]
    assert len(new_history) == 1 and new_history[0][3] == rows[2300].time
    assert service.history_bytes < 1_000_000
    await service.close()


@pytest.mark.asyncio
async def test_only_btc_can_search_and_other_assets_never_read_or_hydrate_history():
    market = Market(dataset())
    async def resolve(_):
        return SYMBOL.model_copy(update={"id":"binance:spot:ETHUSDT", "symbol":"ETHUSDT", "name":"ETH/USDT"})
    market.resolve = resolve
    service = ChartPatternSearch(market)
    with pytest.raises(ValueError, match="仅对 BTC"):
        await service.create(PatternSearchRequest(symbol="binance:spot:ETHUSDT", timeframe="5m", end=START+2360*STEP))
    assert not market.requests and not service.tasks and not service.history
    await service.close()


@pytest.mark.asyncio
async def test_cached_history_cannot_reveal_a_candle_closing_after_an_earlier_cutoff():
    rows = dataset()
    service = ChartPatternSearch(Market(rows))
    await service._history_page(SYMBOL, "5m", START, rows[2000].time)
    cutoff = rows[1000].time + STEP // 2
    page = await service._history_page(SYMBOL, "5m", START, cutoff)
    assert page.rows[-1, 6] <= cutoff
    assert len(page.rows) == 1000
    await service.close()


def test_vectorized_distance_matches_normalized_euclidean_distance():
    from app.domain.chart_patterns import mass_distances
    rng = np.random.default_rng(92)
    for size in (64, 160):
        series = np.cumsum(rng.normal(size=700))
        query = series[240:240+size]
        actual = mass_distances(query, series)
        expected = [np.linalg.norm((query-query.mean())/query.std()-(window-window.mean())/window.std())
            for window in np.lib.stride_tricks.sliding_window_view(series,size)]
        np.testing.assert_allclose(actual, expected, atol=2e-5)
    assert np.isinf(mass_distances(np.arange(12.),np.ones(40))).all()
