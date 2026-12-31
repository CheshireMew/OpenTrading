import json
from types import SimpleNamespace

import pytest
from sqlalchemy import select, func

from app.contracts.strategy_comparison import ComparisonStatus, ComparisonCurve, ComparisonFills
from app.domain.comparison_seven import (
    SevenComparison, M, DAY, VERSION, FIXED_VERSION, FIXED_PROFILES, PATTERN, size_fraction,
)
from app.domain.selected_comparison import restore_comparison
from app.domain.strategy_comparison import ForwardComparison, FEE, INITIAL, empty_account
from app.infra.persistence.strategy_comparison_repository import (
    StrategyComparisonRepository, StrategyComparisonRun, StrategyComparisonPoint, ComparisonConflict,
)
from app.services.strategy_comparison_runtime import StrategyComparisonRuntime

START = 19_000 * DAY * M
PRICE = 50000.


def candle(t):
    return [t, PRICE, PRICE+1, PRICE-1, PRICE, 2.]


@pytest.fixture(scope="module")
def seed():
    rows = [candle(t) for t in range(START-92*DAY*M, START, M)]
    return SevenComparison.seed(START, PRICE, rows)


def test_open_fills_precede_range_stops_even_across_a_checkpoint(seed):
    base = SevenComparison(seed.state)
    base._enter("momentum", 1, PRICE, START, 1000.)
    base.state["accounts"]["ema20_5m"]["pending"] = dict(kind="entry", side=-1, distance=None)
    base.state["clocks"]["channel"]["entry"] = START // M
    row = [START, PRICE, PRICE+1, PRICE-1200, PRICE, 1.]
    whole, partial = SevenComparison(base.state), SevenComparison(base.state)
    whole.process_minute(row, [PRICE]*3)
    partial.process_minute(candle(START), None, closed=False, observed_at=START+1)
    resumed = restore_comparison(json.loads(json.dumps(partial.state)))
    resumed.process_minute(row, [PRICE]*3, observed_at=START+M)
    assert [(x["sequence"], x["time"], x["sleeve"], x["reason"], x["price"]) for x in whole.fills] == [
        (3, START, "ema20_5m", "entry", PRICE),
        (4, START+M-1, "momentum", "stop", PRICE-1000),
    ]
    assert whole.fills == partial.fills + resumed.fills
    assert resumed.state == whole.state
    expected = {a["id"]: a["equity"] for a in whole.snapshot()}
    assert StrategyComparisonRepository.sample(whole) == dict(time=START+M-1, **expected)
    assert StrategyComparisonRepository.sample(whole, sleeves=["momentum"], at=START+M) == dict(
        time=START+M, momentum=expected["momentum"])


def test_early_confirmation_is_atomic_and_does_not_trigger_future_stop(seed):
    engine = SevenComparison(seed.state)
    engine._enter("momentum", 1, PRICE, START, 1000.)
    row = [START, PRICE, PRICE+1, PRICE-1200, PRICE, 1.]
    for observed in (START+1, START+M-1):
        before = json.dumps([engine.state, engine.fills])
        with pytest.raises(ValueError, match="未收盘"):
            engine.process_minute(row, [PRICE]*3, observed_at=observed)
        assert json.dumps([engine.state, engine.fills]) == before
        engine.process_minute(candle(START), None, closed=False, observed_at=observed)
        assert engine.state["through"] == START-M
    engine.process_minute(row, [PRICE]*3, observed_at=START+M)
    engine.process_minute(row, [PRICE]*3, observed_at=START+2*M)
    assert [f["reason"] for f in engine.fills] == ["entry", "stop"]
    assert engine.state["through"] == START


def test_stopped_seven_ignores_open_and_closed_minutes_after_restart(seed):
    engine = SevenComparison(seed.state)
    engine.state["clocks"].update(entry=1, vote=1, vote_start=START//M-500)
    engine.stop(at=START)
    before = json.dumps(engine.state)
    for candidate in (engine, restore_comparison(json.loads(before))):
        fills = list(candidate.fills)
        candidate.process_minute(candle(START), None, closed=False, observed_at=START+1)
        candidate.process_minute(candle(START), [PRICE]*3)
        candidate.stop(at=START+M)
        assert candidate.fills == fills and json.dumps(candidate.state) == before
        assert all(a["quantity"] == 0 for a in candidate.snapshot())


@pytest.mark.asyncio
async def test_feed_observed_before_close_cannot_confirm_a_minute_on_late_delivery(seed):
    class Market:
        async def bars(self, *args, **kwargs):
            bar = SimpleNamespace(time=START, closeTime=START+M, closed=True)
            return SimpleNamespace(bars=[bar], observed_at=START+M-1)

    runtime = StrategyComparisonRuntime(None, Market(), minute_store=object(), clock=lambda: START+M+1)
    engine = SevenComparison(seed.state)
    with pytest.raises(ValueError, match="尚未确认"):
        await runtime._minutes(engine, 1)
    assert engine.state == seed.state and not engine.fills


def test_minute_reference_windows_are_batched_and_checked():
    bars = [SimpleNamespace(time=START+i*M) for i in range(2)]
    offsets = [d*DAY*M for d in (15, 30, 90)]
    prices = {bar.time-d: PRICE+10*i+j for i, d in enumerate(offsets) for j, bar in enumerate(bars)}
    calls = []

    def read(symbol, windows):
        calls.append((symbol, windows))
        return prices

    runtime = StrategyComparisonRuntime(None, None, minute_store=SimpleNamespace(get_minute_closes=read))
    assert runtime._minute_references([]) == []
    assert runtime._minute_references(bars) == [[PRICE, PRICE+10, PRICE+20], [PRICE+1, PRICE+11, PRICE+21]]
    assert calls == [("BTC/USDT", [(START-d, START-d+2*M) for d in offsets])]
    prices[START] = prices.pop(START-offsets[0])
    with pytest.raises(ValueError, match="参考分钟线不连续"):
        runtime._minute_references(bars)


def test_history_supplement_minute_boundaries():
    import pandas as pd
    from scripts.build_seven_comparison_history import supplement_metadata

    frame = pd.DataFrame(dict(timestamp=[START+i*M for i in range(5)],
                              source=["cross:okx", "cross:okx", "shared", "cross:gate", "cross:okx"]))
    fills = [dict(time=START+2*M-1), dict(time=START+2*M), dict(time=START+3*M)]
    meta = supplement_metadata(frame, fills)
    assert meta["supplement_bars"] == {"okx": 3, "gate": 1}
    assert meta["supplement_ranges"] == [
        dict(exchange="okx", start=START, end=START+2*M),
        dict(exchange="gate", start=START+3*M, end=START+4*M),
        dict(exchange="okx", start=START+4*M, end=START+5*M),
    ]
    assert [f.get("supplement_exchange") for f in fills] == ["okx", None, "gate"]


def test_pattern_reinvests_after_wins_and_losses_with_original_stops(seed):
    engine = SevenComparison(seed.state)
    balance = INITIAL
    for i, (side, exit_price) in enumerate([(1, 55000.), (-1, 54000.), (1, 46000.)]):
        at = START + i * 2 * M
        stop = PRICE - side * 4000.
        engine._enter(PATTERN, side, PRICE, at, stop)
        entry = engine.fills[-1]
        assert entry["quantity"] * PRICE + entry["fee"] == pytest.approx(balance)
        assert engine.state["accounts"][PATTERN]["stop"] == stop
        engine._close(PATTERN, exit_price, at + M, "signal" if i == 0 else "stop")
        balance += entry["quantity"] * (side * (exit_price - PRICE) - (PRICE + exit_price) * FEE)
        assert engine.fills[-1]["equity"] == pytest.approx(balance)


@pytest.mark.parametrize("traded", [False, True])
def test_upgrade_reprices_only_old_pattern_and_resumes_once(seed, installed_database_runtime, traded):
    repo = StrategyComparisonRepository(installed_database_runtime)
    old, expected = SevenComparison(seed.state), SevenComparison(seed.state)
    old.state.update(recipe_version=FIXED_VERSION, profiles=FIXED_PROFILES)
    old.state["accounts"][PATTERN] = empty_account(10_000.)
    old.fills = list(seed.fills)
    repo.create(old)
    old.fills.clear()
    if traded:
        samples = []
        for i, (side, price) in enumerate([(1, PRICE), (None, 51000.), (0, 55000.), (-1, 51000.), (None, 49500.)], 1):
            at = START + i * M
            if side:
                stop = price - side * 3000.
                original = old.state["accounts"][PATTERN]
                original.update(entry_price=price, entry_equity=original["cash"], stop=stop, extreme=price,
                                initial_distance=stop, held_bars=0, trail_anchor=None)
                original["entry_fee"] = old._record(PATTERN, side * 10_000. / price, price, at, "entry", "entry")
                expected._enter(PATTERN, side, price, at, stop)
            for engine in (old, expected):
                if side == 0:
                    engine._close(PATTERN, price, at, "signal")
                engine.mark(price, at)
            samples.append(repo.sample(old))
        old.state["structure"]["held"] = {"stop": 54000.}
        repo.commit(1, old, samples)
    before = repo.read()
    previous_curve = repo.curve()
    repo.upgrade_pattern_equity()
    after = repo.read()
    repo.upgrade_pattern_equity()
    assert repo.read() == after and after["version"] == before["version"] + 1
    assert after["state"]["structure"] == before["state"]["structure"]
    assert after["state"]["next_fill"] == before["state"]["next_fill"]
    resumed = restore_comparison(after["state"])
    assert resumed.snapshot() == expected.snapshot()
    assert repo.fills() == list(reversed(seed.fills + expected.fills))
    curve = repo.curve()
    assert [p["buy_hold"] for p in curve] == [p["buy_hold"] for p in previous_curve]
    assert curve[-1][PATTERN] == pytest.approx(expected.snapshot()[-2]["return_pct"])
    if traded:
        resumed._close(PATTERN, 54000., START + 6 * M, "stop")
        expected._close(PATTERN, 54000., START + 6 * M, "stop")
        assert resumed.fills[-1] == expected.fills[-1]


def test_partial_restart_hard_stop_and_fresh_vote(seed):
    engine = restore_comparison(json.loads(json.dumps(seed.state)))
    clock = engine.state["clocks"]
    clock.update(entry=1, vote=1, vote_start=START//M-500, atr=2000.)
    engine.process_minute(candle(START),None,closed=False,observed_at=START+10)
    trade = engine.fills[0]
    assert trade["quantity"] == pytest.approx(2*size_fraction(PRICE,2000.,PRICE,1))
    assert engine.snapshot()[1]["stop"] == 47750.
    recovered = restore_comparison(json.loads(json.dumps(engine.state)))
    refs = [44000.]*3
    touched = [START, PRICE, PRICE+1, 47500., PRICE, 2.]
    for leg in (engine,recovered):
        leg.process_minute(touched,refs)
        leg.process_minute(candle(START+M),refs)
        assert leg.state["clocks"]["block"] == 1
        assert not leg.state["accounts"]["momentum"]["quantity"]
        assert leg.fills[-1]["reason"] == "stop"
        with pytest.raises(ValueError,match="分钟行情"):
            leg.process_minute(candle(START+3*M),refs)
    assert engine.state == recovered.state
    assert recovered.fills == engine.fills[1:]


@pytest.mark.parametrize("key", ["ema20_5m", "donchian", PATTERN])
def test_five_minute_confirmations_survive_restart(seed, key):
    from app.domain import comparison_entries as entries

    engine = SevenComparison(seed.state)
    s = engine.state["clocks"]
    minute = START // M
    s["channel"]["recent"][-1][5] = PRICE * .005
    distance = {"donchian": 900., PATTERN: PRICE-1000., "ema20_5m": None}[key]
    assert entries.defer(s, key, minute, 1, distance)
    assert next(a for a in engine.snapshot() if a["id"] == key)["pending"] == "entry"
    for i in range(5):
        engine.process_minute(candle(START+i*M), [PRICE]*3)
        if i == 2:
            engine = restore_comparison(json.loads(json.dumps(engine.state)))
    if key != PATTERN:
        assert not engine.fills
        engine.process_minute(candle(START+5*M), None, closed=False, observed_at=START+5*M+10)
        engine.process_minute(candle(START+5*M), [PRICE]*3)
    assert len(engine.fills) == 1
    assert engine.fills[0]["time"] == START+5*M-int(key == PATTERN)
    assert key not in engine.state["clocks"]["delays"]


@pytest.mark.parametrize("key,adverse,chase,accepted", [
    ("ema20_5m", 625, False, False), ("ema20_5m", 0, True, False),
    ("donchian", 625, False, True), ("donchian", 900, False, False),
    ("donchian", 0, True, False), (PATTERN, 0, True, True), (PATTERN, 625, False, False),
])
def test_wait_uses_strategy_specific_stop_and_price(seed, key, adverse, chase, accepted):
    from app.domain import comparison_entries as entries

    s = SevenComparison(seed.state).state["clocks"]
    rows = s["channel"]["recent"]
    rows[-1][5] = PRICE * .005
    assert entries.defer(s, key, 0, 1, 900.)
    rows[-1][2] = PRICE-adverse
    if chase:
        rows[-1][1] = rows[-1][3] = PRICE+10
    assert bool(entries.check_wait(s, key, 5)) == accepted
    assert not s["delays"]


def test_momentum_frozen_vote_breakout_and_protected_reentry(seed):
    from app.domain import comparison_entries as entries

    engine = SevenComparison(seed.state)
    s = engine.state["clocks"]
    s.update(atr=1100., entry=1, vote=1, vote_start=100, refs=[49000.]*3)
    state = s["momentum"]
    state["last"] = dict(side=1, hard=True, protected=False, reference=49000., extreme=51000.)
    s["prior_close"] = 49000.
    assert entries.momentum_signal(s) is None and s["block"] == 1
    s.update(block=0, vote_start=500, prior_close=PRICE)
    assert entries.momentum_signal(s) is None
    s.update(atr=500., close=51000.)
    assert entries.momentum_signal(s) is None
    s["close"] += 1
    assert entries.momentum_signal(s) == (1, 1500.)
    engine._enter("momentum", -1, PRICE, START, 2000.)
    s.update(atr=1100., entry=0, leave=0)
    engine.process_minute([START, PRICE, PRICE+50, 45000., 46000., 1.],
                          None, closed=False, observed_at=START+100)
    account = engine.state["accounts"]["momentum"]
    assert account["stop"] == 52000.
    engine.process_minute([START, PRICE, PRICE+50, 45000., 46000., 1.], [PRICE]*3)
    assert account["stop"] == 49500. and account["quantity"] < 0
    engine.process_minute([START+M, 46000., 49600., 45000., 49000., 1.], [PRICE]*3)
    assert state["last"]["protected"] and not state["last"]["hard"]
    s.update(entry=-1, block=0, atr=1100., vote_start=1000)
    assert entries.momentum_signal(s)[0] == -1


def test_replay_keeps_unchanged_intraminute_observations(seed):
    from scripts.replay_seven_comparison import preserve_observations

    engine = SevenComparison(seed.state)
    engine.fills = list(seed.fills)
    engine._enter("supertrend", 1, PRICE, START+M, 1000.)
    engine._close("supertrend", PRICE-1000., START+3*M-1, "stop")
    records = json.loads(json.dumps(engine.fills))
    records[-1]["time"] -= 3000
    old = dict(state=json.loads(json.dumps(engine.state)), updated_at=START+3*M)
    old["state"]["accounts"]["buy_hold"]["max_drawdown_pct"] = 8.
    preserve_observations(engine, old, records)
    assert engine.fills == records
    assert engine.state["accounts"]["buy_hold"]["max_drawdown_pct"] == 8.
    records[1]["price"] += 1
    with pytest.raises(ValueError):
        preserve_observations(engine, old, records)


@pytest.mark.asyncio
async def test_switch_retains_old_run_and_live_minute_is_not_reexecuted(seed,installed_database_runtime):
    db = installed_database_runtime
    repo = StrategyComparisonRepository(db)
    repo.create(ForwardComparison.create(started_at=START,price=PRICE,warmup=[]))
    engine = SevenComparison(seed.state)
    engine.fills = list(seed.fills)
    engine.process_minute(candle(START),[PRICE]*3)
    points = [repo.sample(engine)]
    with pytest.raises(ValueError):
        repo.replace_minutes(1,engine,[])
    with pytest.raises(ComparisonConflict):
        repo.replace_minutes(2,engine,points)
    assert repo.read()["version"] == 1
    archive = repo.replace_minutes(1,engine,points)
    with db.session_scope() as session:
        assert session.get(StrategyComparisonRun,archive).status == "archived"
        assert session.scalar(select(func.count()).select_from(StrategyComparisonPoint)
                              .where(StrategyComparisonPoint.run_id==archive)) == 1

    class Store:
        def get_range(self,sym,tf,left,right):
            return [candle(x) for x in range(left,right+1,M)]

    now = START+2*M+100
    class Market:
        async def bars(self,key,tf,*,limit,start,end):
            assert tf=="1m"
            bars = [SimpleNamespace(time=t,closeTime=t+M,open=PRICE,high=PRICE+1,low=PRICE-1,
                                    close=PRICE,volume=2.,closed=t+M<=now) for t in range(start,now,M)]
            return SimpleNamespace(bars=bars,observed_at=now)

    for _ in range(2):
        runtime = StrategyComparisonRuntime(repo,Market(),minute_store=Store(),clock=lambda:now)
        await runtime.tick()
    status = ComparisonStatus.model_validate(await runtime.status())
    assert status.recipe_version==VERSION and len(status.accounts)==8
    assert all(a.initial_equity == 100_000. for a in status.accounts)
    assert status.updated_at==now
    assert len(ComparisonFills.model_validate(await runtime.fills()).items)==1
    points = ComparisonCurve.model_validate(await runtime.curve()).points
    assert len(points)==4 and all(p.structure_1h==0 for p in points)
