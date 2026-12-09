import json
from copy import deepcopy

import pytest
from sqlalchemy import select

from app.domain.selected_comparison import SelectedComparison, RECIPE_VERSION
from app.domain.strategy_comparison import ForwardComparison, INITIAL, STEP
from app.infra.db.schema import StrategyComparisonPoint
from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository, ComparisonConflict


def candle(n, close, *, closed=True):
    return dict(time=n*STEP, closeTime=(n+1)*STEP, open=close-.1,
                high=close+.4, low=close-.4, close=close, volume=100., closed=closed)


def test_selected_checkpoint_survives_mid_candle_restart_without_duplicate_fills():
    warmup = [candle(n, 100+n*.1) for n in range(600)]
    e = SelectedComparison.create(started_at=600*STEP, price=160., warmup=warmup)
    signal = dict(candle(600,165.), volume=160.)
    e.process(signal, observed_at=signal['closeTime'])
    active = dict(candle(601,171.,closed=False), open=170., low=169.)
    e.process(active, observed_at=601*STEP+60_000)
    restored = SelectedComparison(json.loads(json.dumps(e.state)))
    assert e.state['accounts']['aroon_v2']['quantity'] > 0
    assert len([f for f in e.fills if f['sleeve']=='aroon_v2']) == 3
    restored.process(active, observed_at=601*STEP+60_000)
    assert restored.state == e.state and not restored.fills
    for n in range(602,625):
        b = candle(n,170+(n-600)*.7)
        e.process(b, observed_at=b['closeTime'])
        restored.process(b, observed_at=b['closeTime'])
    assert e.state == restored.state
    assert all(a['cash']+a['quantity']*e.state['price'] > 0 for a in e.state['accounts'].values())
    before = deepcopy(restored.state)
    with pytest.raises(ValueError, match='未来'):
        restored.process(candle(625,190.), observed_at=625*STEP)
    assert restored.state == before


def test_selected_replacement_preserves_quotes_and_rolls_back_on_missing_quote(installed_database_runtime):
    repo = StrategyComparisonRepository(installed_database_runtime)
    old = ForwardComparison.create(started_at=600*STEP, price=160., warmup=[])
    repo.create(old)
    points = []
    for minute,price in enumerate((165.,155.,166.),1):
        old.mark(price,600*STEP+minute*60_000)
        points.append(repo.sample(old))
    old.fills.clear()
    repo.commit(1,old,points)
    before = repo.read()
    benchmark_fills = repo.fills()
    replay = SelectedComparison.create(started_at=600*STEP, price=160., warmup=[])
    # A real weighted three-leg entry followed by different minute quotes.
    for leg in replay.legs.values():
        if leg.key == 'aroon_v2':
            leg.state['indicator']['atr'] = 2.
            leg._open('aroon_v2',1,160.,600*STEP+60_000,3.5)
    replay._collect()
    replay.mark(166.,old.state['observed_at'])
    with installed_database_runtime.session_scope() as s:
        point=s.scalar(select(StrategyComparisonPoint).where(StrategyComparisonPoint.bucket==(600*STEP+120_000)//60_000))
        point.buy_hold=None
    with pytest.raises(ValueError,match='分钟行情缺失'):
        repo.replace_selected(2,old,replay)
    assert repo.read()==before and repo.fills()==benchmark_fills
    with installed_database_runtime.session_scope() as s:
        point=s.scalar(select(StrategyComparisonPoint).where(StrategyComparisonPoint.bucket==(600*STEP+120_000)//60_000))
        point.buy_hold=-45.+100000./160.*155.
    # Retry with a fresh in-memory replay after the rolled-back attempt.
    retry=SelectedComparison(replay.state)
    retry.fills=[dict(f) for f in replay.fills]
    repo.replace_selected(2,old,retry)
    after=repo.read()
    assert after['state']['recipe_version']==RECIPE_VERSION
    assert after['started_at']==before['started_at']
    assert after['state']['accounts']['buy_hold']==old.state['accounts']['buy_hold']
    curve=repo.curve()
    values=[p['aroon_v2'] for p in curve[-3:]]
    assert values==pytest.approx([((100000./160.*p-45.)/INITIAL-1)*100 for p in (165.,155.,166.)])
    assert after['state']['accounts']['aroon_v2']['max_drawdown_pct'] > 6.
    fills=repo.fills(limit=100)
    assert len(fills)==4 and sum(f['fee'] for f in fills if f['sleeve']=='aroon_v2')==pytest.approx(45.)
    assert [f for f in fills if f['sleeve']=='buy_hold']==benchmark_fills
    with pytest.raises(ComparisonConflict):
        repo.replace_selected(2,old,retry)
    assert repo.fills(limit=100)==fills
