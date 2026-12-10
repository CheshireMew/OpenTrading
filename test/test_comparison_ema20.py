"""EMA20 forward executions: chronology, sizing, fees and ledger preservation."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path

import pytest

from app.domain.comparison_ema20 import Ema20Forward, KEY, STEP, MINUTE
from app.domain.strategy_comparison import ForwardComparison, FEE, INITIAL
from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository
from app.services.strategy_comparison_runtime import StrategyComparisonRuntime
from test.test_strategy_comparison import FakeMarket

START = 1_790_000_000_000 // STEP * STEP


def minute(index, *, open=100., high=100., low=100., close=100., closed=True):
    return dict(time=START + index * MINUTE, closeTime=START + (index + 1) * MINUTE,
                open=open, high=high, low=low, close=close, volume=10., closed=closed)


def broker():
    engine = ForwardComparison.create(started_at=START, price=100., warmup=[])
    warmup = [dict(time=START - (30 - n) * STEP, closeTime=START - (29 - n) * STEP,
                   open=100., high=101., low=99., close=100., closed=True) for n in range(30)]
    ema = Ema20Forward.attach(engine, started_at=START, price=100., warmup=warmup)
    return engine, ema


def trigger(ema, side=1, stop=95.):
    ema.state['trigger'] = dict(side=side, price=110. if side == 1 else 90., stop=stop,
                               initial_buffer=.1, trail_buffer=.1, source=START - STEP)


@pytest.mark.parametrize('side,stop,prices', [(1, 95., dict(high=112., low=90., close=111.)),
                                             (-1, 105., dict(high=110., low=88., close=89.))])
def test_entry_and_stop_in_one_minute_charge_both_fees_at_actual_notional(side, stop, prices):
    engine, ema = broker()
    trigger(ema, side, stop)
    row = minute(0, **prices)
    ema.process(row, observed_at=row['closeTime'])
    fills = [fill for fill in engine.fills if fill['sleeve'] == KEY]
    assert [fill['kind'] for fill in fills] == ['entry', 'exit']
    assert fills[0]['price'] == (110. if side == 1 else 90.) and fills[1]['price'] == stop
    assert fills[0]['quantity'] * fills[0]['price'] == pytest.approx(INITIAL)
    assert fills[0]['fee'] == pytest.approx(INITIAL * FEE)
    assert fills[1]['fee'] == pytest.approx(fills[1]['quantity'] * stop * .00045)
    pnl = side * fills[0]['quantity'] * (stop - fills[0]['price']) - sum(fill['fee'] for fill in fills)
    assert ema.account['cash'] == pytest.approx(INITIAL + pnl)
    assert fills[1]['realized_pnl'] == pytest.approx(pnl)
    assert ema.account['quantity'] == 0


def test_initial_stop_uses_entry_bar_extremes_known_before_entry():
    engine, ema = broker()
    trigger(ema, stop=90.)
    first = minute(0, high=105., low=80.)
    ema.process(first, observed_at=first['closeTime'])
    next_bar = minute(1, high=112., low=95., close=111.)
    ema.process(next_bar, observed_at=next_bar['closeTime'])
    assert ema.account['quantity'] > 0
    assert ema.account['stop'] == pytest.approx(79.9)
    assert len([fill for fill in engine.fills if fill['sleeve'] == KEY]) == 1


def test_repeated_forming_minutes_and_restart_do_not_duplicate_orders_or_fees():
    engine, ema = broker()
    trigger(ema)
    forming = minute(0, high=112., close=111., closed=False)
    ema.process(forming, observed_at=START + 10_000)
    before = deepcopy(ema.account)
    ema.process(forming, observed_at=START + 15_000)
    assert ema.account == before
    saved = deepcopy(engine.state)
    restarted = ForwardComparison(saved)
    restored = Ema20Forward(restarted)
    changed = minute(0, high=113., low=94., close=100., closed=False)
    restored.process(changed, observed_at=START + 25_000)
    assert restored.account['quantity'] == 0 and restored.account['closed_trades'] == 1
    assert len(restarted.fills) == 1 and restarted.fills[0]['kind'] == 'exit'
    fees = restored.account['fees']
    restored.process(changed, observed_at=START + 30_000)
    closed = {**changed, 'closed': True}
    restored.process(closed, observed_at=START + MINUTE)
    restored.process(closed, observed_at=START + MINUTE)
    assert restored.account['fees'] == fees and len(restarted.fills) == 1


def test_missing_minutes_are_reported_without_inventing_a_price_path():
    _, ema = broker()
    ema.process(minute(0), observed_at=START + MINUTE)
    before = deepcopy(ema.state)
    with pytest.raises(ValueError, match='连续完整'):
        ema.process(minute(2), observed_at=START + 3 * MINUTE)
    assert ema.state == before


def test_confirmed_signals_and_minute_fills_match_the_original_pine_reference():
    root = Path(__file__).resolve().parents[1]
    reference = json.loads((root / 'test/fixtures/ema20_forward.json').read_text())
    assert hashlib.sha256((root / 'strategies/pine/btc_ema20_5m_live.pine').read_bytes()).hexdigest() == reference['pine_sha256']
    def candle(row, step):
        return dict(zip(('time', 'open', 'high', 'low', 'close'), row), closeTime=row[0] + step, closed=True)
    bars = [candle(row, STEP) for row in reference['bars']]
    engine = ForwardComparison.create(started_at=bars[20]['time'], price=bars[20]['open'], warmup=[])
    ema = Ema20Forward.attach(engine, started_at=engine.state['started_at'], price=bars[20]['open'], warmup=bars[:20])
    for raw in reference['minutes'][100:]:
        row = candle(raw, MINUTE)
        ema.process(row, observed_at=row['closeTime'])
        if row['closeTime'] % STEP == 0:
            index = (row['time'] - bars[0]['time']) // STEP
            expected = reference['states'][index]
            assert ema.state['ema'] == pytest.approx(expected['ema'], abs=1e-7)
            assert ema.state['atr'] == pytest.approx(expected['atr'], abs=1e-7)
            assert (1 if ema.account['quantity'] > 0 else -1 if ema.account['quantity'] < 0 else 0) == expected['side']
            if expected['stop'] is not None:
                assert ema.account['stop'] == pytest.approx(expected['stop'], abs=1e-7)
    fills = [fill for fill in engine.fills if fill['sleeve'] == KEY]
    assert len(fills) == len(reference['fills'])
    for actual, expected in zip(fills, reference['fills']):
        assert actual['kind'] == expected['action']
        assert (actual['time'] - 1 - bars[0]['time']) // STEP == expected['bar']
        assert (1 if actual['side'] == 'buy' else -1) * (1 if actual['kind'] == 'entry' else -1) == expected['side']
        assert actual['price'] == pytest.approx(expected['price'], abs=1e-7)


@pytest.mark.asyncio
async def test_incomplete_recipe_upgrade_preserves_legacy_ema_ledger(installed_database_runtime):
    market = FakeMarket()
    repository = StrategyComparisonRepository(installed_database_runtime)
    engine = ForwardComparison.create(started_at=market.now, price=160., warmup=[])
    from app.domain.strategy_comparison import empty_account
    engine.state['accounts'][KEY] = empty_account()
    engine.state[KEY] = {'price': 160., 'trigger': {'side': 1}}
    repository.create(engine)
    saved, fills = repository.read(), repository.fills()
    runtime = StrategyComparisonRuntime(repository, market, clock=lambda: market.now)
    # The selected comparison now includes the confirmed EMA channel strategy.
    # An incomplete replay must preserve the old ledger until replacement is
    # ready, rather than retiring the account before its history is available.
    with pytest.raises(ValueError, match="新策略重放尚未追上当前跟踪时刻"):
        await runtime.tick()
    after = repository.read()
    assert after['state']['accounts'][KEY] == saved['state']['accounts'][KEY]
    assert after['state'][KEY] == saved['state'][KEY]
    assert after['started_at'] == saved['started_at']
    assert after['last_error'] == '新策略重放尚未追上当前跟踪时刻'
    assert [fill for fill in repository.fills() if fill['sleeve'] == KEY] == [
        fill for fill in fills if fill['sleeve'] == KEY
    ]
