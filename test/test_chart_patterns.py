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
SYMBOL = ChartSymbol(
    id="binance:spot:BTCUSDT",
    symbol="BTCUSDT",
    name="BTC/USDT",
    exchange="binance",
    market="spot",
    currency="USDT",
    timeframes=["5m", "1h", "1d", "1M"],
)


def candles(values, start=START, step=STEP):
    return [
        ChartBar(
            time=start + i * step,
            closeTime=start + (i + 1) * step,
            closed=True,
            open=float(value),
            high=float(value) * 1.001,
            low=float(value) * 0.999,
            close=float(value),
            volume=1,
        )
        for i, value in enumerate(values)
    ]


def structured_candles(values, start=START, body=0.002, upper=0.006, lower=0.0003):
    closes = np.asarray(values)
    opens = closes * np.exp(-np.asarray(body))
    highs = np.maximum(opens, closes) * np.exp(upper)
    lows = np.minimum(opens, closes) * np.exp(-np.asarray(lower))
    return [
        bar.model_copy(update={"open": float(open_price), "high": float(high), "low": float(low)})
        for bar, open_price, high, low in zip(candles(closes, start), opens, highs, lows)
    ]


def shape(size=60):
    x = np.linspace(0, 1, size)
    return np.sin(x * 3 * np.pi) + 0.6 * np.sin(x * 7 * np.pi) + x


def dataset():
    rng = np.random.default_rng(720)
    values = 30_000 * np.exp(np.cumsum(rng.normal(0, 0.005, 2400)))
    for index, price in ((75, 18_000), (985, 41_000), (2300, 65_000)):
        values[index : index + 60] = price * np.exp(0.02 * shape())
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
        return ChartBars(
            symbol=SYMBOL,
            timeframe=timeframe,
            bars=rows[:limit] if start is not None else rows[-limit:],
            source="fixture",
        )

    async def replay_bars(self, symbol, timeframe, limit, start, end):
        return await self.bars(symbol, timeframe, limit, start, end - 1)


async def complete(service, request):
    job = await service.create(request)
    if job.id in service.tasks:
        await service.tasks[job.id]
    result = service.get(job.id)
    assert result.status == "completed", result.error
    return result.result


@pytest.mark.asyncio
async def test_search_finds_price_scaled_patterns_across_pages_and_excludes_query_future_and_duplicates(monkeypatch):
    monkeypatch.setattr("app.services.chart_pattern_search.HISTORY_BATCH", 1000)
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    result = await complete(
        service,
        PatternSearchRequest(
            symbol=SYMBOL.id,
            timeframe="5m",
            start=rows[2300].time,
            end=rows[2360].time,
            search_start=START,
            horizon=20,
            top_k=10,
        ),
    )
    assert len(result.query) == 60
    assert result.examined_bars == 2300
    assert result.examined_windows == 2300 - 60 - 20 + 1
    assert result.matches[0].similarity > 99.9
    starts = [item.start for item in result.matches[:2]]
    assert rows[75].time in starts and rows[985].time in starts, "a match straddling the 1000-bar page must be retained"
    for index, item in enumerate(result.matches):
        assert item.future[-1].closeTime <= result.query[0].time
        assert len(item.future) == 20
        for other in result.matches[index + 1 :]:
            assert item.end <= other.start or other.end <= item.start
    assert all(request[2] <= 1000 for request in market.requests)
    assert not service.tasks
    await service.close()


def test_ranking_ignores_future_returns_and_amplitude_option_distinguishes_identical_shapes():
    query = candles(60_000 * np.exp(0.01 * shape()))
    past = candles(20_000 * np.exp(0.06 * shape()), start=START - 300 * STEP)
    close = candles(40_000 * np.exp(0.01 * shape()), start=START - 150 * STEP)
    from app.domain.chart_patterns import Candidate

    future = candles([21_000] * 20, start=past[-1].closeTime)
    future2 = candles([40_000] * 20, start=close[-1].closeTime)
    engine = PatternMatcher(query, 20, False, Event())
    engine.candidates = [Candidate(0, past, future), Candidate(0, close, future2)]
    original = engine.finish(2)
    engine.candidates[0].future = candles([900_000] * 20, start=past[-1].closeTime)
    changed = engine.finish(2)
    assert [(item.start, item.similarity) for item in original] == [(item.start, item.similarity) for item in changed]
    original_past = next(item for item in original if item.start == past[0].time)
    changed_past = next(item for item in changed if item.start == past[0].time)
    assert original_past.future_change_pct != changed_past.future_change_pct
    engine.match_amplitude = True
    assert engine.finish(2)[0].start == close[0].time
    engine.stop.set()
    with pytest.raises(PatternSearchCancelled):
        engine.finish(2)


@pytest.mark.parametrize("compact", [False, True])
def test_same_close_trend_prefers_similar_wicks_and_body_direction_at_other_price_levels(compact):
    from app.domain.chart_patterns import Candidate

    values = 60_000 * np.exp(0.01 * shape())
    query = structured_candles(values)
    similar = structured_candles(values / 3, START - 450 * STEP)
    opposite_wicks = structured_candles(values / 2, START - 300 * STEP, upper=0.0003, lower=0.006)
    opposite_bodies = structured_candles(values * 1.2, START - 150 * STEP, body=-0.002)
    engine = PatternMatcher(query, 20, False, Event())
    for past in (opposite_wicks, opposite_bodies, similar):
        future = candles([past[-1].close] * 20, past[-1].closeTime)
        rows = (
            np.asarray(
                [[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, False] for bar in past]
            )
            if compact
            else past
        )
        engine.candidates.append(Candidate(0, rows, future))
    matches = engine.finish(3)
    assert matches[0].start == similar[0].time and matches[0].similarity > 99.99
    scores = {item.start: item.similarity for item in matches}
    assert scores[similar[0].time] > scores[opposite_wicks[0].time] + 1
    assert scores[similar[0].time] > scores[opposite_bodies[0].time] + 1
    assert min(scores.values()) > 90, "candle details are soft cues, not hard matching requirements"


def test_small_candle_timing_and_size_differences_remain_similar_even_with_flat_candles():
    from app.domain.chart_patterns import Candidate

    values = 60_000 * np.exp(0.01 * shape())
    body, upper, lower = np.zeros(60), np.zeros(60), np.zeros(60)
    body[20:25], upper[20:25], lower[20:25] = 0.001, 0.004, 0.0003
    query = structured_candles(values, body=body, upper=upper, lower=lower)
    past = structured_candles(
        values / 2,
        START - 150 * STEP,
        body=np.roll(body, 2) * 0.9,
        upper=np.roll(upper, 2) * 0.85,
        lower=np.roll(lower, 2) * 1.1,
    )
    engine = PatternMatcher(query, 20, False, Event())
    engine.candidates = [Candidate(0, past, candles([past[-1].close] * 20, past[-1].closeTime))]
    assert engine.finish(1)[0].similarity > 96


def pulse_candles(values, start=START, wick_scale=1.0):
    """A mostly quiet leg with concentrated, alternating violent sweeps."""
    logs = np.log(values)
    opens = np.r_[logs[0], logs[:-1]]
    upper = np.full(len(values), 0.0002)
    lower = np.full(len(values), 0.0002)
    upper[30:42:2] = 0.008
    lower[31:43:2] = 0.008
    return [
        bar.model_copy(
            update={
                "open": float(np.exp(open_price)),
                "high": float(np.exp(max(open_price, close) + wick_scale * up)),
                "low": float(np.exp(min(open_price, close) - wick_scale * down)),
            }
        )
        for bar, open_price, close, up, down in zip(candles(values, start), opens, logs, upper, lower)
    ]


def test_sharp_reversals_and_wick_sweeps_prefer_an_active_match_over_a_smoothed_outline():
    from app.domain.chart_patterns import Candidate

    x = np.arange(64)
    path = np.interp(
        x,
        [0, 20, 29, 33, 34, 35, 36, 37, 38, 43, 49, 58, 63],
        [1.0, 0.8, -0.7, -1.0, -0.2, -1.2, 1.0, 0.4, -0.7, 0.5, 0.7, -0.3, 0.0],
    )
    query = pulse_candles(60_000 * np.exp(0.01 * path))
    smoothed = np.convolve(np.pad(path, (3, 3), mode="edge"), np.ones(7) / 7, mode="valid")
    quiet = pulse_candles(30_000 * np.exp(0.01 * smoothed), START - 400 * STEP, wick_scale=0.03)
    active = pulse_candles(40_000 * np.exp(0.01 * (path + 0.08 * np.sin(x))), START - 200 * STEP, wick_scale=0.9)
    engine = PatternMatcher(query, 20, False, Event())
    for past in (quiet, active):
        logs = np.log([bar.close for bar in past])
        distance = float(np.linalg.norm(engine.normalized - (logs - logs.mean()) / logs.std()))
        engine.candidates.append(Candidate(distance, past, candles([past[-1].close] * 20, past[-1].closeTime)))
    matches = engine.finish(2)
    assert matches[0].start == active[0].time
    assert matches[0].similarity > matches[1].similarity + 8


def test_activity_is_used_before_the_candidate_pool_discards_a_wick_match():
    query = pulse_candles(60_000 * np.exp(0.01 * shape(64)))
    quiet = pulse_candles(30_000 * np.exp(0.01 * shape(64)), wick_scale=0.01)
    active = pulse_candles(40_000 * np.exp(0.01 * (shape(64) + 0.03 * np.sin(np.arange(64)))), wick_scale=0.95)
    segment = quiet + candles([quiet[-1].close] * 36)

    def columns(bars):
        return np.asarray(
            [
                [i * STEP, bar.open, bar.high, bar.low, bar.close, bar.volume, (i + 1) * STEP, False]
                for i, bar in enumerate(bars)
            ],
            dtype=np.float64,
        )

    rows = np.concatenate((np.tile(columns(segment), (450, 1)), columns(active + candles([active[-1].close] * 36))))
    rows[:, 0] = START + np.arange(len(rows)) * STEP
    rows[:, 6] = rows[:, 0] + STEP
    engine = PatternMatcher(query, 20, False, Event())
    engine.scan_rows(rows, np.zeros(len(rows) - 1, dtype=bool), 0)
    target = START + 450 * 100 * STEP
    assert any(candidate.start == target for candidate in engine.candidates), (
        "OHLC activity must participate in screening, not just reranking"
    )
    assert engine.finish(1)[0].start == target
    assert len(engine.candidates) <= 768


def test_activity_profiles_are_price_and_amplitude_invariant_and_never_read_the_future():
    from app.domain.chart_patterns import activity_profiles, window_maximum

    rng = np.random.default_rng(92)
    logs = np.cumsum(rng.normal(0, 0.002, 140)) + 10
    ranges = rng.uniform(0.0001, 0.006, 140)
    actual = activity_profiles(logs, ranges, 64)
    expected = np.asarray([activity_profiles(logs[i : i + 64], ranges[i : i + 64], 64)[0] for i in range(77)])
    np.testing.assert_allclose(actual, expected, rtol=1e-9, atol=1e-10)
    np.testing.assert_allclose(actual, activity_profiles(logs * 3 + 17, ranges * 3, 64), rtol=1e-9, atol=1e-10)
    future_logs = logs.copy()
    future_logs[64:] += rng.normal(0, 10, 76)
    future_ranges = ranges.copy()
    future_ranges[64:] *= 100
    np.testing.assert_allclose(actual[0], activity_profiles(future_logs, future_ranges, 64)[0], rtol=1e-8)
    for width in (2, 12, 64, 139):
        np.testing.assert_array_equal(
            window_maximum(ranges, width), np.lib.stride_tricks.sliding_window_view(ranges, width).max(axis=1)
        )


@pytest.mark.asyncio
async def test_gaps_and_forming_candles_cannot_enter_query_or_candidate_windows():
    rows = dataset()
    rows[1005].closed = False
    service = ChartPatternSearch(Market(rows))
    result = await complete(
        service,
        PatternSearchRequest(
            symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time, bars=60, search_start=START, horizon=20
        ),
    )
    assert all(not (item.start <= rows[1005].time < item.future[-1].closeTime) for item in result.matches)
    assert result.skipped_gaps == 1 and result.partial
    broken = await service.create(
        PatternSearchRequest(
            symbol=SYMBOL.id, timeframe="5m", start=rows[985].time, end=rows[1045].time, search_start=START, horizon=20
        )
    )
    await service.tasks[broken.id]
    assert service.get(broken.id).status == "failed"
    assert "缺失" in service.get(broken.id).error
    await service.close()


@pytest.mark.asyncio
async def test_recent_query_uses_requested_number_of_closed_bars_and_replay_cutoff():
    rows = dataset()
    rows[2360].closed = False
    service = ChartPatternSearch(Market(rows))
    result = await complete(
        service,
        PatternSearchRequest(
            symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time + STEP // 2, bars=60, search_start=START, horizon=20
        ),
    )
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

    jan = int(
        __import__("datetime").datetime(2024, 1, 1, tzinfo=__import__("datetime").timezone.utc).timestamp() * 1000
    )
    assert advance(jan, "1M", 2) == jan + 60 * 86_400_000
    friday = int(
        __import__("datetime").datetime(2026, 11, 27, tzinfo=__import__("datetime").timezone.utc).timestamp() * 1000
    )
    monday = friday + 3 * 86_400_000
    bars = candles([100], friday, 86_400_000) + candles([101], monday, 86_400_000)
    assert discontinuities(bars, index_symbol("US_SP500"), "1d") == [False]
    assert discontinuities(bars, SYMBOL, "1d") == [True]


@pytest.mark.asyncio
async def test_custom_pattern_search_accepts_midnight_short_candles_as_continuous():
    from app.domain.market.chart_intervals import interval_bounds

    info = SYMBOL.model_copy(
        update={"timeframes": [*SYMBOL.timeframes, "1m"], "metadata": {"custom_timeframes": {"m": 1440}}}
    )
    time = START + 23 * 3600000 + 55 * 60000
    rows = []
    for index in range(120):
        closing = interval_bounds(time, "7m")[1]
        price = 100 + float(shape(12)[index % 12])
        rows.append(
            ChartBar(
                time=time,
                closeTime=closing,
                open=price,
                high=price + 1,
                low=price - 1,
                close=price,
                volume=1,
                closed=True,
            )
        )
        time = closing
    market = Market(rows)

    async def resolve(_):
        return info

    market.resolve = resolve
    service = ChartPatternSearch(market)
    try:
        result = await complete(
            service,
            PatternSearchRequest(
                symbol=info.id,
                timeframe="7m",
                start=rows[90].time,
                end=rows[102].time,
                search_start=rows[0].time,
                horizon=5,
                top_k=5,
            ),
        )
        assert result.examined_bars == 90 and result.skipped_gaps == 0 and len(result.query) == 12
        assert result.matches
    finally:
        await service.close()


def test_http_contract_create_poll_cancel_and_invalid_request():
    market = Market(dataset())
    service = ChartPatternSearch(market)

    @asynccontextmanager
    async def lifespan(_):
        yield
        await service.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(router, prefix="/api/v1")
    app.state.runtime_services = SimpleNamespace(
        require_api=lambda: SimpleNamespace(
            chart_workspace=SimpleNamespace(patterns=service, market=market, closed=False)
        )
    )
    base = "/api/v1/chart-workspace/pattern-searches"
    with TestClient(app) as client:
        invalid = client.post(base, json={"symbol": SYMBOL.id, "timeframe": "5m", "end": START, "bars": 2})
        assert invalid.status_code == 422
        created = client.post(
            base,
            json={
                "symbol": SYMBOL.id,
                "timeframe": "5m",
                "end": START + 2360 * STEP,
                "search_start": START,
                "bars": 60,
            },
        )
        assert created.status_code == 200
        key = created.json()["id"]
        deadline = time.monotonic() + 30
        while True:
            response = client.get(base + "/" + key)
            assert response.status_code == 200
            assert response.headers["cache-control"] == "no-store", "polling must not reuse a proxy's old running state"
            payload = response.json()
            if payload["status"] not in {"queued", "running"} or time.monotonic() > deadline:
                break
            time.sleep(0.02)
        assert payload["status"] == "completed", payload["error"]
        assert len(payload["result"]["query"]) == 60
        assert payload["result"]["matches"][0]["similarity"] > 99
        assert client.post(base + "/" + key + "/cancel").status_code == 200
        assert client.get(base + "/missing").status_code == 404
        before = len(market.requests)

        async def resolve_eth(_):
            return SYMBOL.model_copy(update={"id": "binance:spot:ETHUSDT", "symbol": "ETHUSDT"})

        market.resolve = resolve_eth
        rejected = client.post(
            base, json={"symbol": "binance:spot:ETHUSDT", "timeframe": "5m", "end": START + 2360 * STEP}
        )
        assert rejected.status_code == 422 and "BTC" in rejected.json()["detail"]
        assert len(market.requests) == before


@pytest.mark.asyncio
async def test_full_history_locates_listing_before_scanning_minute_candles():
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    result = await complete(
        service,
        PatternSearchRequest(
            symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time, search_start=0, bars=60, horizon=20
        ),
    )
    assert result.search_start == START
    assert len(market.requests) == 3, "query + monthly overview + one batched history read"
    assert market.requests[1][1] == "1M"
    assert market.requests[1][3] == 1_501_545_600_000, "the overview starts in the listing month, not 1970"
    assert result.matches[0].similarity > 99
    await service.close()


@pytest.mark.asyncio
async def test_history_cache_reuses_columns_and_fetches_only_new_tail():
    rows = dataset()
    market = Market(rows)
    service = ChartPatternSearch(market)
    request = PatternSearchRequest(
        symbol=SYMBOL.id, timeframe="5m", end=rows[2360].time, search_start=START, bars=60, horizon=20
    )
    first = await complete(service, request)
    before = len(market.requests)
    second = await complete(service, request)
    assert len(market.requests) == before, "an identical recent result needs no history reads"
    assert [(item.start, item.similarity) for item in first.matches] == [
        (item.start, item.similarity) for item in second.matches
    ]
    before = len(market.requests)
    await complete(service, request.model_copy(update={"end": rows[2361].time}))
    new_history = [item for item in market.requests[before:] if item[1] == "5m" and item[3] is not None]
    assert len(new_history) == 1 and new_history[0][3] == rows[2300].time
    assert service.history_bytes < 1_000_000
    await service.close()


@pytest.mark.asyncio
async def test_recent_result_reuse_is_bounded_and_does_not_extend_its_expiry():
    market = Market(dataset())
    service = ChartPatternSearch(market)
    request = PatternSearchRequest(symbol=SYMBOL.id, timeframe="5m", end=START + 2360 * STEP, search_start=START)
    first = await service.create(request)
    await service.tasks[first.id]
    deadline = service.reuse_until[first.id]
    before = len(market.requests)
    reused = await service.create(request)
    assert reused.status == "completed" and reused.id != first.id
    assert reused.id not in service.tasks and len(market.requests) == before
    assert service.reuse_until[reused.id] == deadline
    reused.result.query[0].close = 1
    assert service.get(first.id).result.query[0].close != 1, "returned results cannot mutate the shared cache"
    service.reuse_until = {key: 0 for key in service.reuse_until}
    fresh = await service.create(request)
    assert fresh.id in service.tasks
    await service.tasks[fresh.id]
    assert len(market.requests) == before + 2, "expired results still reuse compact history columns"
    for _ in range(12):
        await service.create(request)
    assert len(service.jobs) <= 8 and len(service.reuse_until) <= 8
    await service.close()


@pytest.mark.asyncio
async def test_search_scans_saved_history_without_network_gap_repair_and_keeps_the_same_matches():
    rows = dataset()
    del rows[1005]
    request = PatternSearchRequest(
        symbol=SYMBOL.id, timeframe="5m", end=START + 2360 * STEP, search_start=START, bars=60, horizon=20
    )
    original = ChartPatternSearch(Market(rows))
    expected = await complete(original, request)
    market = Market(rows)
    reads = []

    async def saved(info, timeframe, start, end):
        reads.append((start, end))
        return np.asarray(
            [
                [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, bar.closeOnly]
                for bar in rows
                if start <= bar.time and bar.closeTime <= end
            ],
            dtype=np.float64,
        ).reshape(-1, 8)

    market.pattern_history = saved
    service = ChartPatternSearch(market)
    actual = await complete(service, request)
    assert reads and len(market.requests) == 2, "only the query and listing overview use the chart loader"
    assert actual.model_dump(exclude={"sources"}) == expected.model_dump(exclude={"sources"})
    assert actual.sources == [SYMBOL.exchange]
    assert actual.partial and actual.skipped_gaps == 1
    assert all(not (match.start <= START + 1005 * STEP < match.future[-1].closeTime) for match in actual.matches)
    await original.close()
    await service.close()


@pytest.mark.asyncio
async def test_empty_saved_history_uses_normal_acquisition_instead_of_silently_skipping_the_range():
    market = Market(dataset())

    async def saved(*args):
        return np.empty((0, 8), dtype=np.float64)

    market.pattern_history = saved
    service = ChartPatternSearch(market)
    result = await complete(
        service,
        PatternSearchRequest(
            symbol=SYMBOL.id, timeframe="5m", end=START + 2360 * STEP, search_start=START, bars=60, horizon=20
        ),
    )
    assert len(market.requests) == 3 and result.examined_bars == 2300
    assert result.matches[0].similarity > 99
    await service.close()


@pytest.mark.asyncio
async def test_only_btc_can_search_and_other_assets_never_read_or_hydrate_history():
    market = Market(dataset())

    async def resolve(_):
        return SYMBOL.model_copy(update={"id": "binance:spot:ETHUSDT", "symbol": "ETHUSDT", "name": "ETH/USDT"})

    market.resolve = resolve
    service = ChartPatternSearch(market)
    with pytest.raises(ValueError, match="仅对 BTC"):
        await service.create(
            PatternSearchRequest(symbol="binance:spot:ETHUSDT", timeframe="5m", end=START + 2360 * STEP)
        )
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
        query = series[240 : 240 + size]
        actual = mass_distances(query, series)
        expected = [
            np.linalg.norm((query - query.mean()) / query.std() - (window - window.mean()) / window.std())
            for window in np.lib.stride_tricks.sliding_window_view(series, size)
        ]
        np.testing.assert_allclose(actual, expected, atol=2e-5)
    assert np.isinf(mass_distances(np.arange(12.0), np.ones(40))).all()


@pytest.mark.parametrize("size", [12, 64, 500])
def test_batched_ranking_preserves_v3_candle_and_activity_features(size):
    from app.domain.chart_patterns import (
        Candidate,
        _candidate_features,
        activity_profiles,
        candle_ranges,
        candle_series,
        log_candles,
        normalized,
    )

    rng = np.random.default_rng(size)
    candidates = []
    for index in range(7):
        values = (20_000 + index * 12_000) * np.exp(np.cumsum(rng.normal(0, 0.002, size)))
        bars = structured_candles(
            values, body=rng.normal(0, 0.003, size), upper=rng.uniform(0, 0.01, size), lower=rng.uniform(0, 0.01, size)
        )
        # Both candle representations and rounded OHLC outside the body envelope
        # must retain their existing V3 meaning.
        bars[2] = bars[2].model_copy(
            update={"high": min(bars[2].open, bars[2].close), "low": max(bars[2].open, bars[2].close)}
        )
        rows = (
            np.asarray([[b.time, b.open, b.high, b.low, b.close, b.volume, b.closeTime, False] for b in bars])
            if index % 2
            else bars
        )
        candidates.append(Candidate(0.0, rows, []))
    actual, deviations, activity = _candidate_features(candidates)
    for index, candidate in enumerate(candidates):
        ohlc = log_candles(candidate.bars)
        logs = ohlc[:, 3]
        expected = candle_series(candidate.bars, normalized(logs))
        np.testing.assert_allclose(actual[index], expected, rtol=1e-12, atol=1e-12)
        np.testing.assert_allclose(deviations[index], logs.std(), rtol=1e-12, atol=1e-12)
        np.testing.assert_allclose(
            activity[index], activity_profiles(logs, candle_ranges(ohlc), size)[0], rtol=1e-12, atol=1e-12
        )
        assert actual[index].flags.c_contiguous


def test_partial_screening_preserves_stable_selection_with_ties_and_a_full_pool():
    from app.domain.chart_patterns import _screening_order

    rng = np.random.default_rng(812)
    scores = rng.integers(0, 100, 4096).astype(float) / 100
    scores[::13] = np.inf
    scores[::19] = np.nan

    def selected(ordered, separation, limit, ceiling):
        result = []
        for index in ordered:
            if not scores[index] < ceiling:
                continue
            if all(abs(index - previous) > separation for previous in result):
                result.append(int(index))
                if len(result) == limit:
                    break
        return result

    complete = sorted(range(len(scores)), key=lambda i: (scores[i] if np.isfinite(scores[i]) else np.inf, i))
    for separation, limit, ceiling in ((1, 25, np.inf), (3, 96, 0.4), (16, 96, np.inf), (125, 96, 0.02), (3, 25, 0.0)):
        actual = selected(_screening_order(scores, separation, limit, ceiling), separation, limit, ceiling)
        assert actual == selected(complete, separation, limit, ceiling)


def test_screening_reuses_identical_window_deviations_without_mutating_profiles():
    from app.domain.chart_patterns import _mass_profile, activity_distance, activity_profiles

    rng = np.random.default_rng(123)
    logs = np.cumsum(rng.normal(0, 0.003, 1300)) + np.log(60_000)
    ranges = rng.uniform(0, 0.01, len(logs))
    for size in (12, 64, 160, 500):
        _, deviations = _mass_profile(logs[100 : 100 + size], logs)
        expected = activity_profiles(logs, ranges, size)
        shared = activity_profiles(logs, ranges, size, deviations=deviations)
        np.testing.assert_array_equal(shared, expected)
        original = shared.copy()
        query = expected[100].copy()
        before_query = query.copy()
        actual = activity_distance(query, shared)
        ratios = np.log((expected + 0.02) / (query + 0.02))
        previous = np.sqrt(np.sum(np.minimum(abs(ratios), 3.0) ** 2 * [0.15, 0.1, 0.3, 0.15, 0.2, 0.1], axis=-1))
        np.testing.assert_array_equal(actual, previous)
        np.testing.assert_array_equal(shared, original)
        np.testing.assert_array_equal(query, before_query)
    for dtype in (np.float32, np.float64):
        profiles = expected.astype(dtype)
        query = profiles[100].copy()
        ratios = np.log((profiles + 0.02) / (query + 0.02))
        previous = np.sqrt(np.sum(np.minimum(abs(ratios), 3.0) ** 2 * [0.15, 0.1, 0.3, 0.15, 0.2, 0.1], axis=-1))
        np.testing.assert_array_equal(activity_distance(query, profiles), previous)
