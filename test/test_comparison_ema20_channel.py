import json
from copy import deepcopy

import pytest

from app.domain.comparison_ema20_channel import Ema20Channel, STEP, KEY
from app.domain.selected_comparison import SelectedComparison
from app.domain.strategy_comparison import INITIAL, FEE
from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository, ComparisonConflict


def bar(n, close=100.0, **changes):
    b = dict(
        time=n * STEP,
        closeTime=(n + 1) * STEP,
        closed=True,
        open=close,
        high=close + 0.1,
        low=close - 0.1,
        close=close,
        volume=100.0,
    )
    b.update(changes)
    return b


def setup():
    broker = SelectedComparison.create(started_at=650 * STEP, price=100.0, warmup=[])
    ema = Ema20Channel.attach(broker, [bar(i) for i in range(650)])
    broker.fills.clear()
    return broker, ema


def test_channel_confirmation_budget_stop_order_and_midbar_restart():
    broker, e = setup()
    signal = bar(650, 101.2, open=100.0, high=101.3, low=100.0)
    confirm = bar(651, 101.5, open=101.2, high=101.6, low=101.15)
    e.process(signal, observed_at=signal["closeTime"])
    assert not e.account["pending"] and not e.account["quantity"]
    e.process(confirm, observed_at=confirm["closeTime"])
    assert e.account["pending"]["kind"] == "entry"
    active = bar(652, 102.0, open=101.6, high=102.1, low=101.4, closed=False)
    e.process(active, observed_at=652 * STEP + 60_000)
    assert e.account["quantity"] == pytest.approx(INITIAL / (1 + FEE) / 101.6)
    assert e.account["entry_fee"] == pytest.approx(INITIAL * FEE / (1 + FEE))
    assert e.account["stop"] == pytest.approx(101.6 * (1 - 0.0125))
    restored = SelectedComparison(json.loads(json.dumps(broker.state)))
    second = Ema20Channel(restored)
    second.process(active, observed_at=652 * STEP + 60_000)
    assert not restored.fills and second.account == e.account
    closing = bar(652, 104.5, open=101.6, high=104.8, low=101.4)
    for engine in (e, second):
        engine.process(closing, observed_at=closing["closeTime"])
        assert engine.account["quantity"] > 0  # New stop cannot use this bar's old low.
        assert engine.account["stop"] == pytest.approx(102.08)
        hit = bar(653, 102.5, open=104.4, high=104.5, low=102.0)
        engine.process(hit, observed_at=hit["closeTime"])
        assert not engine.account["quantity"] and engine.account["closed_trades"] == 1
        assert engine.account["realized_pnl"] > 0
        before = deepcopy(engine.broker.state)
        engine.process(hit, observed_at=hit["closeTime"])
        assert engine.broker.state == before
    assert second.account == e.account
    before = deepcopy(restored.state)
    with pytest.raises(ValueError, match="未来"):
        second.process(bar(654), observed_at=654 * STEP)
    assert restored.state == before


def test_gap_loss_starts_24_observed_bar_cooldown_and_discards_pending_entry():
    broker, e = setup()
    e._open(1, 100.0, 650 * STEP)
    gap = bar(650, 98.2, open=98.0, high=98.4, low=97.9)
    e.process(gap, observed_at=gap["closeTime"])
    assert broker.fills[-1]["price"] == 98.0 and broker.fills[-1]["reason"] == "stop"
    assert e.state["allow_after"] - e.state["count"] == 24
    e.account["pending"] = dict(kind="entry", side=1, effective_from=651 * STEP)
    e.process(bar(651), observed_at=652 * STEP)
    assert not e.account["quantity"] and e.account["pending"] is None


def test_partial_ema_checkpoint_reconciles_trailing_fills_without_future_valuation(installed_database_runtime):
    repo = StrategyComparisonRepository(installed_database_runtime)
    start = 650 * STEP
    broker = SelectedComparison.create(started_at=start, price=160.0, warmup=[])
    repo.create(broker)
    broker.fills.clear()
    broker.mark(200.0, start + 20 * 60_000)
    repo.commit(1, broker, [repo.sample(broker)])
    before = repo.curve()
    benchmark = [fill for fill in repo.fills() if fill['sleeve'] == 'buy_hold']
    ema = Ema20Channel.attach(broker, [], require_ready=False)
    ema._open(1, 160.0, start + 60_000)
    ema.mark(165.0, start + 5 * 60_000)
    repo.commit_ema(2, broker, cash=INITIAL, quantity=0.0, since=start, peak=INITIAL,
                    drawdown=0.0, replace=True, until=start + 5 * 60_000)
    checkpoint = repo.read()
    assert checkpoint['state'][KEY]['observed_at'] == start + 5 * 60_000
    assert repo.curve()[-1][KEY] is None
    previous_cash, previous_quantity = ema.account['cash'], ema.account['quantity']
    broker.fills.clear()
    ema._close(170.0, start + 10 * 60_000, 'signal')
    ema.mark(200.0, broker.state['observed_at'])
    repo.commit_ema(3, broker, cash=previous_cash, quantity=previous_quantity, since=start + 5 * 60_000,
                    peak=ema.account['peak'], drawdown=ema.account['max_drawdown_pct'])
    expected_cash = INITIAL / (1 + FEE) / 160 * 170 * (1 - FEE)
    assert repo.read()['state']['accounts'][KEY]['cash'] == pytest.approx(expected_cash)
    after = repo.curve()
    assert after[-1][KEY] == pytest.approx((expected_cash / INITIAL - 1) * 100)
    assert [{k: v for k, v in row.items() if k != KEY} for row in before] == [
        {k: v for k, v in row.items() if k != KEY} for row in after]
    assert [fill for fill in repo.fills() if fill['sleeve'] == 'buy_hold'] == benchmark


def test_ema_replay_replaces_only_its_ledger_and_uses_original_minute_quotes(installed_database_runtime):
    repo = StrategyComparisonRepository(installed_database_runtime)
    broker = SelectedComparison.create(started_at=650 * STEP, price=160.0, warmup=[])
    repo.create(broker)
    broker.fills.clear()
    points = []
    for minute, price in enumerate((165.0, 155.0, 166.0), 1):
        broker.mark(price, 650 * STEP + minute * 60_000)
        points.append(repo.sample(broker))
    repo.commit(1, broker, points)
    original = repo.curve()
    benchmark = repo.fills()
    e = Ema20Channel.attach(broker, [], require_ready=False)
    e._open(1, 160.0, 650 * STEP + 60_000)
    e.mark(166.0, broker.state["observed_at"])
    repo.commit_ema(
        2,
        broker,
        cash=INITIAL,
        quantity=0.0,
        since=broker.state["started_at"],
        peak=INITIAL,
        drawdown=0.0,
        replace=True,
    )
    result = repo.curve()
    for old, new in zip(original, result):
        assert {k: v for k, v in new.items() if k != KEY} == {k: v for k, v in old.items() if k != KEY}
    assert result[-3][KEY] < result[-1][KEY] and result[-2][KEY] < 0
    assert repo.read()["state"]["accounts"][KEY]["max_drawdown_pct"] == pytest.approx((1 - 155.0 / 165.0) * 100)
    assert [f for f in repo.fills() if f["sleeve"] == "buy_hold"] == benchmark
    assert repo.read()["started_at"] == 650 * STEP
    with pytest.raises(ComparisonConflict):
        repo.commit_ema(
            2, broker, cash=INITIAL, quantity=0.0, since=650 * STEP, peak=INITIAL, drawdown=0.0, replace=True
        )
