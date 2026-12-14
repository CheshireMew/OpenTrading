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
