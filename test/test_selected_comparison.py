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


@pytest.mark.parametrize('side', [1, -1])
def test_tracking_exits_restore_without_changing_frozen_history(side):
    from app.domain.selected_comparison import restore_comparison, TRACKING_PROFILES

    warmup = [candle(n, 100.) for n in range(600)]
    for tracking in (False, True):
        engine = SelectedComparison.create(started_at=600*STEP, price=100., warmup=warmup, tracking=tracking)
        engine = restore_comparison(json.loads(json.dumps(engine.state)))
        for leg in engine.legs.values():
            key = leg.key
            leg._open(key, side, 100., 600*STEP, 2.)
            account = leg.state['accounts'][key]
            account['held_bars'] = 23
            bar = candle(600, 100. + side * 10)
            leg._indicator(bar)
            leg._signals(bar)
            if key in ('momentum', 'neutral', 'donchian') and tracking:
                assert account['stop'] == 100. - side * 2.
                assert account['trail_anchor'] is None
            elif key == 'aroon_v2':
                atr = round(leg.state['indicator']['atr'], 10)
                expected = bar['close'] - side * 3 * atr if tracking else 100. - side * (.4 + .5 * atr)
                assert account['stop'] == pytest.approx(expected)
            else:
                assert account['trail_anchor'] == bar['close']
    bad = deepcopy(engine.state)
    bad['profiles'] = dict(TRACKING_PROFILES, neutral='unexpected')
    with pytest.raises(ValueError, match='版本'):
        restore_comparison(bad)


def unused_legacy_selected():
    from app.domain.selected_comparison import _Leg, LEGACY_AROON_PROFILE
    warmup = [candle(n, 100+n*.1) for n in range(600)]
    e = SelectedComparison.create(started_at=600*STEP, price=160., warmup=warmup)
    e.legs = {name: leg for name, leg in e.legs.items() if leg.key != 'aroon_v2'}
    e.state['legs'] = {name: value for name, value in e.state['legs'].items() if value['selected_key'] != 'aroon_v2'}
    for threshold in (70, 80, 90):
        name = 'aroon_v2_'+str(threshold)
        e.legs[name] = _Leg.begin('aroon_v2', threshold, 600*STEP, 160., warmup)
    e.state['profiles']['aroon_v2'] = LEGACY_AROON_PROFILE
    e._sync()
    return e, warmup


def test_unused_aroon82_switch_keeps_origin_other_accounts_and_all_recorded_points(installed_database_runtime):
    from app.domain.selected_comparison import prepare_unused_aroon82, PROFILE_IDS
    e, warmup = unused_legacy_selected()
    repo = StrategyComparisonRepository(installed_database_runtime)
    repo.create(e)
    before, fills, curve = repo.read(), repo.fills(), repo.curve()
    replacement = prepare_unused_aroon82(before['state'], warmup)
    assert not replacement.fills
    assert set(name for name in replacement.legs if name.startswith('aroon')) == {'aroon_v2_82'}
    after = repo.install_unused_aroon82(before['version'], replacement)
    assert after['state']['profiles'] == PROFILE_IDS
    assert after['started_at'] == before['started_at']
    assert after['updated_at'] == before['updated_at']
    assert repo.fills() == fills and repo.curve() == curve
    for key, account in before['state']['accounts'].items():
        assert after['state']['accounts'][key] == account
    # The replacement remains a single full-capital sleeve after new signals.
    signal = dict(candle(600, 165.), volume=160.)
    replacement.process(signal, observed_at=signal['closeTime'])
    opening = dict(candle(601, 171., closed=False), open=170., low=169.)
    replacement.process(opening, observed_at=601*STEP+60000)
    ar = [f for f in replacement.fills if f['sleeve']=='aroon_v2']
    assert len(ar) == 1 and ar[0]['quantity']*ar[0]['price'] == pytest.approx(INITIAL)
    assert ar[0]['fee'] == pytest.approx(45.)
    assert prepare_unused_aroon82(after['state'], []).state == after['state']


def test_unused_aroon82_switch_rejects_account_activity_and_database_fills(installed_database_runtime):
    from app.domain.selected_comparison import prepare_unused_aroon82
    from app.infra.db.schema import StrategyComparisonFill
    e, warmup = unused_legacy_selected()
    bad = deepcopy(e.state)
    bad['accounts']['aroon_v2']['closed_trades'] = 1
    with pytest.raises(ValueError, match='已有成交'):
        prepare_unused_aroon82(bad, warmup)
    repo = StrategyComparisonRepository(installed_database_runtime)
    repo.create(e)
    before = repo.read()
    replacement = prepare_unused_aroon82(before['state'], warmup)
    with installed_database_runtime.session_scope() as session:
        session.add(StrategyComparisonFill(run_id=before['id'], sequence=2, sleeve='aroon_v2',
            time=600*STEP, side='buy', kind='entry', price=160., quantity=1., fee=.072,
            reason='entry', realized_pnl=None, equity=99999.928))
    with pytest.raises(ComparisonConflict, match='已有成交'):
        repo.install_unused_aroon82(before['version'], replacement)
    assert repo.read() == before


def test_selected_checkpoint_survives_mid_candle_restart_without_duplicate_fills():
    warmup = [candle(n, 100+n*.1) for n in range(600)]
    e = SelectedComparison.create(started_at=600*STEP, price=160., warmup=warmup)
    signal = dict(candle(600,165.), volume=160.)
    e.process(signal, observed_at=signal['closeTime'])
    active = dict(candle(601,171.,closed=False), open=170., low=169.)
    e.process(active, observed_at=601*STEP+60_000)
    restored = SelectedComparison(json.loads(json.dumps(e.state)))
    assert e.state['accounts']['aroon_v2']['quantity'] > 0
    assert len([f for f in e.fills if f['sleeve']=='aroon_v2']) == 1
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
    assert len(fills)==2 and sum(f['fee'] for f in fills if f['sleeve']=='aroon_v2')==pytest.approx(45.)
    assert [f for f in fills if f['sleeve']=='buy_hold']==benchmark_fills
    with pytest.raises(ComparisonConflict):
        repo.replace_selected(2,old,retry)
    assert repo.fills(limit=100)==fills
