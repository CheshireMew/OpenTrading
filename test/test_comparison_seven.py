import json
from types import SimpleNamespace

import pytest
from sqlalchemy import select, func

from app.contracts.strategy_comparison import ComparisonStatus, ComparisonCurve, ComparisonFills
from app.domain.comparison_seven import SevenComparison, M, DAY, VERSION, size_fraction
from app.domain.selected_comparison import restore_comparison
from app.domain.strategy_comparison import ForwardComparison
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
    assert status.accounts[-2].initial_equity==10000.
    assert status.updated_at==now
    assert len(ComparisonFills.model_validate(await runtime.fills()).items)==1
    points = ComparisonCurve.model_validate(await runtime.curve()).points
    assert len(points)==4 and all(p.structure_1h==0 for p in points)
