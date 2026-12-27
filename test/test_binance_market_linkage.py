import asyncio
import time
from types import SimpleNamespace

import numpy as np
import pytest

from app.domain.market.binance_linkage import BTC, DAY, STEP, WEEK, LinkageMatrix
from app.domain.market.binance_shapes import LENGTH, ShapeMatrix
from app.infra.persistence.market.binance_window_store import BinanceWindowStore
from app.services.market.binance_market_scores import BinanceMarketScores

END = 6_000_000 * STEP
A, B = "usdm:DASHUSDT", "spot:ZENUSDT"


def test_shape_matches_offset_without_turning_common_slopes_into_risk():
    rng = np.random.default_rng(71)
    size = WEEK + 20
    t = np.arange(size)
    path = 15 + np.sin(t / 22) + rng.normal(0, .3, size)
    prices = {BTC: rng.uniform(90, 110, size), A: path, B: np.r_[np.ones(7)*15, path[:-7]] / 1e6,
              "rising": 100 + t + rng.normal(size=size), "slope": 300 + 2*t + rng.normal(size=size),
              "straight": 1 + t, "flat": np.ones(size)}
    def snapshot(d):
        return LinkageMatrix(END + d*STEP, {k: x[d:d+WEEK+1] for k, x in prices.items()})

    old = ShapeMatrix(snapshot(0), [A, B, "rising", "slope", "straight", "flat"])
    assert old.matches[A] == [dict(key=B, correlation=1., detrended=1., offset_minutes=35)]
    assert old.matches[B][0]["offset_minutes"] == -35
    assert not any(old.matches[k] for k in ("rising", "slope", "straight", "flat"))
    assert B not in snapshot(0).select((A, B))[0][0]["links"]
    for d in (1, 9, 9, 11):
        # Add/remove symbols and repair a retained close at the same timestamp.
        if d == 9 and old.as_of == END + d*STEP:
            prices[A][WEEK-45] += 3
        matrix = snapshot(d)
        keys = [B, A, "slope", "rising", BTC]
        roll = ShapeMatrix(matrix, keys, old)
        assert roll.matches == ShapeMatrix(matrix, keys).matches
        for lag, cross in enumerate(roll.cross):
            np.testing.assert_allclose(cross, roll.values[:, :LENGTH-lag] @ roll.values[:, lag:].T, atol=1e-10)
        old = roll


def test_linkage_roll_matches_full_with_additions_corrections_and_removed_keys():
    rng = np.random.default_rng(32)
    btc, noise, extra = rng.normal(0, .002, (3, WEEK + 12))
    def price(r):
        return 100 * np.cumprod(1 + r)
    prices = {BTC: price(btc), A: price(btc * 2 + noise), B: price(btc + noise),
              "flat": np.ones(WEEK + 12), "inverse": price(-btc), "other": price(extra)}
    old = LinkageMatrix(END, {k: v[:WEEK + 1] for k, v in prices.items() if k != B})
    prices[A][50] += .1
    current = {k: v[1:WEEK + 2] for k, v in prices.items() if k != "other"}
    for d in (1, 11):
        data = {k: prices[k][d:d + WEEK + 1] for k in current}
        full = LinkageMatrix(END + d * STEP, data)
        roll = LinkageMatrix(END + d * STEP, data, old)
        for attr in ("corr", "recent", "beta", "residual", "hourly"):
            np.testing.assert_allclose(getattr(roll, attr), getattr(full, attr), atol=1e-10)
        assert roll.up == full.up and roll.down == full.down
        old = roll
    rows, short = roll.select((A, B, "flat", "inverse"))
    assert short == ["flat"]
    dash = rows[0]
    assert dash["beta"] == pytest.approx(2, abs=.08)
    assert dash["peers"][0]["key"] == B
    assert dash["links"][B] > .9 and dash["links"]["inverse"] < -.8
    assert dash["peers"][0]["residual"] > .98
    assert rows[-1]["down"]["followed"] == 0
    assert rows[-1]["peers"][0]["residual"] is None
    assert roll.select((A,))[0][0]["peers"] == []


def test_shocks_separate_events_and_exclude_event_from_prior_hour():
    r = np.zeros(WEEK)
    r[0], r[18], r[19], r[30] = -.01, -.03, -.02, -.04
    p = np.ones(WEEK)
    p[18] = .92
    p[30] = .90
    p[6], p[20] = 1.01, .98
    matrix = LinkageMatrix(END, {BTC: np.cumprod(np.r_[1, 1 + r]), A: np.cumprod(np.r_[1, p])})
    row = matrix.select((A,))[0][0]
    assert row["down"] == dict(events=3, followed=2, average_pct=-6, opposing_trends=1, interrupted=1)
    assert row["up"]["events"] == 0 and row["up"]["average_pct"] is None
    assert row["recent"] is None


@pytest.mark.asyncio
async def test_linkage_waits_for_scoring_fetches_missing_only_and_restarts_from_disk(
        monkeypatch, tmp_path, installed_database_runtime):
    end = END
    monkeypatch.setattr(time, "time", lambda: end / 1000 + 1)
    calls = []

    def bars(stop, count):
        return [[ts, 0, 0, 0, 100 + (ts // STEP % 31) * .01] for ts in range(stop - count * STEP, stop, STEP)]

    async def get_json(path, *, params, **kwargs):
        symbol, limit, stop = params["symbol"], params["limit"], params["endTime"] + 1
        assert stop <= end and params["interval"] == "5m" and limit <= 1000
        calls.append((symbol, limit))
        if symbol == "NEWUSDT":
            return [r for r in bars(stop, limit) if r[0] >= end - DAY * STEP]
        if symbol == "FAILUSDT":
            raise TimeoutError
        return bars(stop, limit)

    store = BinanceWindowStore(tmp_path / "windows.sqlite3")
    client = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(client, client, store=store)
    engine = scores.linkage
    scores.queue.pending.add(A)
    # A wild forming close must never enter the matrix.
    engine.seed(A, bars(end, 959) + [[end, 0, 0, 0, 9999]])
    keys = [A, A, "spot:NEWUSDT", "usdm:FAILUSDT"]
    initial = await engine.snapshot(keys, 0)
    await asyncio.sleep(.02)
    assert initial.pending and not calls
    scores.queue.pending.clear()
    await asyncio.wait_for(engine.task, timeout=5)
    result = await engine.snapshot(keys, 0)
    assert result.pending == 0 and result.items[0].price < 101
    assert result.insufficient == ["spot:NEWUSDT"] and result.failed == ["usdm:FAILUSDT"]
    assert [n for sym, n in calls if sym == "DASHUSDT"] == [1000, 58]
    assert (await engine.snapshot(keys, result.revision)).items is None
    assert not engine.task or engine.task.done()
    for restart in (False, True):
        if restart:
            await scores.shutdown()
            scores = BinanceMarketScores(client, client, store=store)
            engine = scores.linkage
        calls.clear()
        end += STEP
        engine.seed(A, bars(end + STEP, 3))
        assert (await engine.snapshot([A], 0)).pending
        await asyncio.wait_for(engine.task, timeout=5)
        refreshed = await engine.snapshot([A], 0)
        assert refreshed.as_of == end and refreshed.items[0].price == bars(end, 1)[0][4]
        assert calls == [("BTCUSDT", 1)]
    await scores.shutdown()


@pytest.mark.asyncio
async def test_local_chart_store_can_supply_all_missing_history(tmp_path, installed_database_runtime):
    from config import settings
    end = int(time.time() * 1000) // STEP * STEP
    reads = []

    def history(symbol, timeframe, left, right):
        reads.append((symbol, timeframe, left, right))
        return [[ts, 1, 1, 1, 10 + (ts // STEP % 5)] for ts in range(left, right + 1, STEP)]

    store = BinanceWindowStore(tmp_path / "chart.sqlite3", read_history=history)
    scores = BinanceMarketScores(None, None, store=store)
    scores.linkage.seed(B, [[end - STEP, 1, 1, 1, 17], [end, 0, 0, 0, 1000]])
    await scores.linkage.snapshot([B], 0)
    await asyncio.wait_for(scores.linkage.task, timeout=5)
    result = await scores.linkage.snapshot([B], 0)
    assert result.items[0].price == 17 and not result.failed and not result.pending
    prefix = "" if settings.EXCHANGE_ID == "binance" else "binance:"
    start = end - (WEEK + 1) * STEP
    assert sorted(reads) == sorted([("binance:usdm:BTCUSDT", "5m", start, end - 1),
                                    (prefix + "ZEN/USDT", "5m", start, end - STEP - 1)])
    # Shape analysis projects cached closes without another history request.
    engine = scores.linkage
    base = await engine.snapshot([B, BTC], 0)
    focus = await engine.snapshot([B, BTC], 0, shapes=True)
    assert engine.shapes and not base.items[0].shapes
    assert focus.items[0].links == base.items[0].links and focus.items[0].peers == base.items[0].peers
    assert (await engine.snapshot([B, BTC], focus.revision, shapes=True)).items is None
    assert len(reads) == 2 and engine.task.done()
    await scores.shutdown()
