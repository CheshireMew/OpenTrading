from __future__ import annotations

import json
from copy import deepcopy

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.contracts.chart_workspace import ChartBars, ChartSymbol
from app.domain.strategy_comparison import ForwardComparison, INITIAL, FEE, STEP, SYMBOL
from app.domain.selected_comparison import SelectedComparison, TRACKING_VERSION, TRACKING_PROFILES
from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository, ComparisonConflict
from app.public_site import public_route
from app.routers.strategy_comparison import router, service
from app.services.strategy_comparison_runtime import StrategyComparisonRuntime


BASE = 1_670_000_000_000 // STEP * STEP


def bar(index, close, *, open=None, low=None, high=None, closed=True):
    op = close if open is None else open
    return dict(time=BASE + index * STEP, closeTime=BASE + (index + 1) * STEP,
                open=op, close=close, high=max(op, close) + .4 if high is None else high,
                low=min(op, close) - .4 if low is None else low, closed=closed, volume=100)


def history():
    return [bar(n, 100 + n * .1) for n in range(600)]


def engine():
    return ForwardComparison.create(started_at=BASE + 600 * STEP + STEP // 2,
                                    price=160, warmup=history())


def enter(e):
    signal = bar(600, 165, open=160)
    e.process(signal, observed_at=signal['closeTime'])
    opening = bar(601, 174, open=170, low=169)
    e.process(opening, observed_at=opening['closeTime'])
    return opening


def test_preparation_only_buys_benchmark_and_does_not_trade_warmup():
    e = engine()
    assert [(f['sleeve'], f['kind']) for f in e.fills] == [('buy_hold', 'entry')]
    assert all(e.state['accounts'][key]['quantity'] == 0 for key in ('donchian', 'momentum'))
    assert next(a for a in e.snapshot() if a['id'] == 'buy_hold')['equity'] == pytest.approx(INITIAL * (1 - FEE))
    e.process(bar(600, 160, closed=False), observed_at=e.state['started_at']+1)
    aroon = next(a for a in e.snapshot() if a['id'] == 'aroon_v2')
    assert aroon['equity'] == INITIAL and aroon['return_pct'] == 0.0
    with pytest.raises(ValueError, match='未收盘'):
        ForwardComparison.create(started_at=BASE + 600 * STEP, price=160, warmup=[bar(600, 160, closed=False)])


def test_close_confirmation_next_open_full_equity_and_both_fees():
    e = engine()
    forming = bar(600, 165, open=160, closed=False)
    e.process(forming, observed_at=e.state['started_at'] + 10)
    assert e.state['accounts']['momentum']['pending'] is None
    closed = dict(forming, closed=True)
    e.process(closed, observed_at=closed['closeTime'])
    assert e.state['accounts']['momentum']['quantity'] == 0
    assert e.state['accounts']['momentum']['pending']['kind'] == 'entry'
    next_bar = bar(601, 174, open=170, low=169)
    e.process(next_bar, observed_at=next_bar['closeTime'])
    account = e.state['accounts']['momentum']
    assert account['quantity'] == pytest.approx(INITIAL / 170)
    assert account['entry_price'] == 170
    assert account['fees'] == pytest.approx(45)
    e.stop(at=next_bar['closeTime'] + 1)
    exits = [f for f in e.fills if f['sleeve'] == 'momentum' and f['kind'] == 'exit']
    assert len(exits) == 1
    assert exits[0]['fee'] == pytest.approx(INITIAL / 170 * 174 * FEE)
    assert account['cash'] == pytest.approx(INITIAL + INITIAL / 170 * 4 - 45 - exits[0]['fee'])


def test_gap_stop_fills_at_available_open_and_trail_never_loosens():
    e = engine()
    enter(e)
    old_stop = e.state['accounts']['momentum']['stop']
    e.state['indicator']['atr'] = 100
    steady = bar(602, 175, open=174, low=174)
    e.process(steady, observed_at=steady['closeTime'])
    assert e.state['accounts']['momentum']['stop'] >= old_stop
    stop = e.order_stop(e.state['accounts']['momentum'])
    gap = bar(603, stop - 4, open=stop - 5)
    e.process(gap, observed_at=gap['closeTime'])
    stopped = [f for f in e.fills if f['sleeve'] == 'momentum' and f['reason'] == 'stop']
    assert stopped[-1]['price'] == stop - 5
    assert stopped[-1]['time'] == gap['time']


def test_stop_cap_and_donchian_wide_stop_filter_are_preserved():
    e = engine()
    e.state['indicator']['atr'] = 100
    b = bar(600, 165, open=160)
    e.process(b, observed_at=b['closeTime'])
    pending = e.state['accounts']['momentum']['pending']
    assert pending['distance'] <= 165 * .06
    assert e.state['accounts']['donchian']['pending'] is None


def test_serialized_restart_and_duplicate_candles_do_not_duplicate_trades():
    e = engine()
    enter(e)
    replay = bar(601, 174, open=170, low=169)
    checkpoint = deepcopy(e.state)
    e.process(replay, observed_at=replay['closeTime'])
    assert e.state == checkpoint
    resumed = ForwardComparison(json.loads(json.dumps(e.state)))
    nxt = bar(602, 178, open=175, low=174)
    e.process(nxt, observed_at=nxt['closeTime'])
    resumed.process(nxt, observed_at=nxt['closeTime'])
    assert resumed.state == e.state
    assert resumed.fills == []


def test_neutral_filters_weak_entries_and_keeps_positions_until_zero_cross():
    e = engine()
    i = e.state['indicator']
    b = bar(600, 165, open=160)
    i['neutral_score'] = .2
    e._neutral_signals(b)
    assert e.state['accounts']['neutral']['pending'] is None
    i['neutral_score'] = .6
    e._neutral_signals(b)
    a = e.state['accounts']['neutral']
    assert a['pending']['distance'] <= b['close'] * .04
    assert a['pending']['kind'] == 'entry'
    a['pending'] = None
    e._open('neutral', 1, 165, b['closeTime'], distance=4)
    i['neutral_score'] = .1
    e._neutral_signals(b)
    assert a['pending'] is None
    i['neutral_score'] = 0
    e._neutral_signals(b)
    assert a['pending']['kind'] == 'exit'


def test_future_candle_cannot_generate_a_trade():
    e = engine()
    b = bar(600, 165)
    with pytest.raises(ValueError, match='未来'):
        e.process(b, observed_at=b['closeTime'] - 1)


def test_aroon_volume_gate_and_single_entry_per_continuous_signal():
    e = engine()
    weak = dict(bar(600, 165, open=160), volume=0)
    e.process(weak, observed_at=weak['closeTime'])
    assert e.state['accounts']['aroon_v2']['pending'] is None
    assert e.state['accounts']['supertrend']['pending']['kind'] == 'entry'
    confirmed = dict(bar(601, 170, open=165, low=164.9), volume=150)
    e.process(confirmed, observed_at=confirmed['closeTime'])
    assert e.state['accounts']['aroon_v2']['pending']['kind'] == 'entry'
    entered = bar(602, 174, open=171, low=170.9)
    e.process(entered, observed_at=entered['closeTime'])
    assert e.state['accounts']['aroon_v2']['quantity'] > 0
    entries = [f for f in e.fills if f['sleeve'] == 'aroon_v2' and f['kind'] == 'entry']
    assert sum(f['quantity']*f['price'] for f in entries) == pytest.approx(INITIAL)
    assert sum(f['fee'] for f in entries) == pytest.approx(45.)
    stops = [e.order_stop(s['accounts']['aroon_v2']) for s in e.state['aroon_portfolio']['legs']]
    stop = min(stops)
    stopped = bar(603, 174, open=174, low=stop-.1, high=175)
    e.process(stopped, observed_at=stopped['closeTime'])
    assert e.state['accounts']['aroon_v2']['quantity'] == 0
    assert e.state['accounts']['aroon_v2']['pending'] is None
    assert len([f for f in e.fills if f['sleeve'] == 'aroon_v2' and f['kind'] == 'entry']) == 3
    assert e.state['accounts']['aroon_v2']['closed_trades'] == 3


def test_aroon_uses_the_most_recent_equal_high():
    warmup = [bar(n, 100) for n in range(78)]
    warmup[0]['low'] = 80
    warmup[-2]['high'] = warmup[-1]['high'] = 110
    e = ForwardComparison.create(started_at=BASE + 78 * STEP, price=100, warmup=warmup)
    assert all(s['indicator']['oscillator'] == 100 for s in e.state['aroon_portfolio']['legs'])


def test_checkpoint_and_executions_commit_together(installed_database_runtime):
    repo = StrategyComparisonRepository(installed_database_runtime)
    e = engine()
    row = repo.create(e)
    e = ForwardComparison(row['state'])
    enter(e)
    repo.commit(row['version'], e, [repo.sample(e)])
    saved = repo.read()
    assert saved['version'] == 2
    assert len(repo.fills()) == 5
    with pytest.raises(ComparisonConflict):
        repo.commit(row['version'], e, [repo.sample(e)])
    assert len(repo.fills()) == 5
    assert repo.read()['state'] == saved['state']
    assert repo.curve()[0]['momentum'] == 0
    with pytest.raises(ComparisonConflict):
        repo.create(engine())


def test_neutral_curve_uses_recorded_minute_prices_and_restores_drawdown(installed_database_runtime):
    repo = StrategyComparisonRepository(installed_database_runtime)
    e = engine()
    saved = repo.create(e)
    e.fills.clear()
    start = e.state['started_at']
    e._open('neutral', -1, 160, start + 60_000, distance=6)
    points, expected = [], {}
    for minute, price in enumerate((164., 158., 166., 161.), 2):
        at = start + minute * 60_000
        e.mark(price, at)
        sample = repo.sample(e)
        expected[at] = sample['neutral']
        if minute < 5:
            sample.pop('neutral')
        points.append(sample)
    # This is the old sparse replay:correct cash and position,missing minute
    # valuations and therefore an understated historical drawdown.
    e.state['accounts']['neutral'].update(peak=INITIAL, max_drawdown_pct=0.)
    accounts = deepcopy(e.state['accounts'])
    repo.commit(saved['version'], e, points)
    result = {point['time']: point for point in repo.curve()}
    for at, value in expected.items():
        assert result[at]['neutral'] == pytest.approx((value / INITIAL - 1) * 100)
    after = repo.read()['state']
    for key, account in accounts.items():
        if key != 'neutral':
            assert after['accounts'][key] == account
    for field in ('cash', 'quantity', 'fees', 'closed_trades', 'entry_price'):
        assert after['accounts']['neutral'][field] == accounts['neutral'][field]
    values = [INITIAL, *expected.values()]
    peak, dd = INITIAL, 0.
    for value in values:
        peak = max(peak, value)
        dd = max(dd, (1 - value / peak) * 100)
    assert after['accounts']['neutral']['max_drawdown_pct'] == pytest.approx(dd)
    assert after['neutral_curve_version'] == 1
    assert len(repo.fills(limit=100)) == 2
    # No straight interpolation:the recorded164->158->166 price reversals
    # must remain reversals in the short account's equity as well.
    returns = [result[at]['neutral'] for at in expected]
    assert returns[0] < returns[1] > returns[2] < returns[3]


class FakeMarket:
    def __init__(self):
        self.now = BASE + 600 * STEP + STEP // 2
        self.rows = history() + [bar(600, 160, closed=False)]
        self.calls = 0
        self.info = ChartSymbol(id=SYMBOL, symbol='BTCUSDT', name='Bitcoin', exchange='binance',
            market='spot', currency='USDT', timeframes=['4h'])

    async def bars(self, symbol, timeframe, *, limit, start=None, end=None):
        self.calls += 1
        assert symbol == SYMBOL
        if timeframe == '5m':
            step=300_000
            last=(end if end is not None else self.now)//step*step
            first=start if start is not None else last-(limit-1)*step
            price=[b for b in self.rows if b['time']<=self.now][-1]['close'] if self.rows else 160.
            rows=[dict(time=t,closeTime=t+step,open=price,high=price+.4,low=price-.4,close=price,volume=100.,closed=t+step<=self.now) for t in range(first,min(first+limit*step,last+step),step)]
            return ChartBars(symbol=self.info,timeframe='5m',bars=rows,source='test',observed_at=self.now)
        assert timeframe == '4h'
        rows = self.rows[-limit:] if start is None else [b for b in self.rows if b['time'] >= start][:limit]
        return ChartBars(symbol=self.info, timeframe='4h', bars=rows, source='test', observed_at=self.now)


@pytest.mark.asyncio
async def test_legacy_clocks_recover_gaps_independently_and_settle_at_one_quote(installed_database_runtime, monkeypatch):
    from app.infra.persistence import comparison_curve

    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.begin()
    source = market.bars
    key = "ema20_5m"
    state = repo.read()["state"]
    failure = "5m"

    async def partial(symbol, timeframe, **kwargs):
        if failure == "4h" and timeframe == "4h":
            raise TimeoutError()
        data = await source(symbol, timeframe, **kwargs)
        if timeframe == "5m":
            if failure == "5m":
                data.bars.pop(1)
            else:
                data.bars[-1].close = data.bars[-1].high
        return data

    market.bars = partial
    market.now += 900_000
    with pytest.raises(ValueError, match="不连续"):
        await runtime.tick()
    assert repo.read()["state"][key] == state[key]
    failure = "4h"
    market.now += 300_000
    with pytest.raises(TimeoutError):
        await runtime.tick()
    saved = repo.read()["state"]
    assert saved[key]["observed_at"] == market.now > saved["observed_at"]
    partial_status = await runtime.status()
    assert partial_status["updated_at"] == saved["observed_at"]
    assert "TimeoutError" in partial_status["last_error"]
    assert {a["observed_at"] for a in partial_status["accounts"]} == {saved["observed_at"], market.now}
    failure = None
    market.rows = history() + [bar(600, 165, open=160), bar(601, 174, open=170, low=169, closed=False)]
    market.now = BASE + 601 * STEP + 5000
    monkeypatch.setattr(comparison_curve, "rebuild", lambda *args: pytest.fail("full summary rebuild"))
    await runtime.stop_tracking()
    exits = [f for f in repo.fills(limit=100) if f["reason"] == "tracking_stopped"]
    assert len(exits) > 1 and {f["price"] for f in exits} == {174.4}
    assert all(p[key] is not None for p in repo.curve())


@pytest.mark.asyncio
async def test_dormant_runtime_and_reads_do_not_start_or_request_market(installed_database_runtime):
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.tick()
    status = await runtime.status()
    assert status['status'] == 'not_started'
    assert all(a['fees'] == 0 for a in status['accounts'])
    assert repo.read() is None and market.calls == 0
    assert await runtime.curve() == {'points': []}


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_recipe", [False, True])
async def test_ema_long_backlog_checkpoints_and_resumes_after_restart(installed_database_runtime, monkeypatch, replace_recipe):
    from app.domain.comparison_ema20_channel import KEY, STEP as EMA_STEP
    from app.domain import comparison_ema20_channel

    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.begin()
    initial = repo.read()
    if replace_recipe:
        # The old checkpoint above comes from the actual old-version producer.
        # Upgrade the consumer's version to exercise its persisted replay path.
        version = comparison_ema20_channel.VERSION + "-upgrade"
        monkeypatch.setattr(comparison_ema20_channel, "VERSION", version)
        monkeypatch.setattr("app.services.strategy_comparison_runtime.EMA_VERSION", version)
    benchmark_fills = [f for f in repo.fills() if f['sleeve'] == 'buy_hold']
    market.rows = history() + [bar(i, 160, closed=i < 801) for i in range(600, 802)]
    market.now = BASE + 801 * STEP + 5000
    try:
        await runtime.tick()
    except ValueError as exc:
        assert '补跑' in str(exc)
    checkpoint = repo.read()
    assert checkpoint['state'][KEY]['through'] > initial['state'][KEY]['through'] + 7000 * EMA_STEP
    restarted = StrategyComparisonRuntime(StrategyComparisonRepository(installed_database_runtime), market, clock=lambda: market.now)
    await restarted.tick()
    saved = repo.read()
    assert market.now - saved['state'][KEY]['observed_at'] <= 120_000
    assert saved['started_at'] == initial['started_at']
    assert [f for f in repo.fills(limit=1000) if f['sleeve'] == 'buy_hold'] == benchmark_fills
    await restarted.stop_tracking()
    assert repo.read()['status'] == 'stopped'


@pytest.mark.asyncio
async def test_runtime_recovers_positions_without_redeposit_after_restart(installed_database_runtime):
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.begin()
    await runtime.tick()
    assert len(repo.fills()) == 1
    market.rows = history() + [bar(600, 165, open=160), bar(601, 174, open=170, low=169, closed=False)]
    market.now = BASE + 601 * STEP + 5000
    await runtime.tick()
    assert len(repo.fills()) == 5
    before = repo.read()['state']['accounts']
    restarted = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await restarted.tick()
    assert len(repo.fills()) == 5
    assert before == repo.read()['state']['accounts']
    with pytest.raises(ComparisonConflict):
        await restarted.begin()
    await restarted.stop_tracking()
    assert repo.read()['status'] == 'stopped'
    assert all(a['quantity'] == 0 for a in repo.read()['state']['accounts'].values())


@pytest.mark.asyncio
async def test_selected_upgrade_replays_original_run_and_keeps_benchmark(installed_database_runtime):
    market = FakeMarket()
    original_start = market.now
    expected = SelectedComparison.create(started_at=original_start, price=160, warmup=history(), tracking=True)
    original = ForwardComparison.create(started_at=original_start, price=160, warmup=history())
    legacy = deepcopy(original.state)
    legacy['accounts'].pop('neutral')
    legacy['indicator'].pop('neutral_score')
    old = ForwardComparison(legacy)
    old.fills = deepcopy(expected.fills)
    repo = StrategyComparisonRepository(installed_database_runtime)
    repo.create(old)
    original_points = repo.curve()
    candles = [bar(600, 165, open=160), bar(601, 174, open=170, low=169),
               bar(602, 178, open=175, low=174, closed=False)]
    # A provider can include a later forming candle; it must never become the
    # replay endpoint after the shared loop has rejected it as future data.
    market.rows = history() + candles + [bar(603, 200, closed=False)]
    market.now = candles[-1]['time'] + 5000
    for candle in candles:
        expected.process(candle, observed_at=candle['closeTime'] if candle['closed'] else market.now)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.tick()
    saved = repo.read()
    assert saved['started_at'] == original_start
    for key, account in expected.state['accounts'].items():
        # Replacement also restores minute-observed drawdowns, which can be
        # deeper than a replay marked only at four-hour candle closes.
        actual = saved['state']['accounts'][key]
        assert {k:v for k,v in actual.items() if k != 'max_drawdown_pct'} == {k:v for k,v in account.items() if k != 'max_drawdown_pct'}
        assert actual['max_drawdown_pct'] >= account['max_drawdown_pct']
    assert saved['state']['recipe_version'] == TRACKING_VERSION
    assert saved['state']['profiles'] == TRACKING_PROFILES
    assert saved['state']['legs'] == expected.state['legs']
    fills = repo.fills(limit=100)
    neutral = [fill for fill in fills if fill['sleeve'] == 'neutral']
    assert len(neutral) == 1 and neutral[0]['time'] == candles[1]['time']
    assert all(fill['time'] >= original_start for fill in fills)
    assert len({fill['sequence'] for fill in fills}) == len(fills)
    assert repo.curve()[0]['neutral'] == 0
    for original in original_points:
        # The curve includes both a synthetic0%anchor and the first actual
        # sample (benchmark entry fee) at the same activation timestamp.
        assert any(all(point[key] == value for key, value in original.items() if key in ('time', 'buy_hold'))
                   for point in repo.curve() if point['time'] == original['time'])
    assert any(point['neutral'] is not None and point['time'] >= candles[0]['closeTime'] for point in repo.curve())
    before = deepcopy(saved['state']['accounts'])
    await StrategyComparisonRuntime(repo, market, clock=lambda: market.now).tick()
    assert repo.read()['state']['accounts'] == before
    assert repo.fills(limit=100) == fills


@pytest.mark.asyncio
async def test_market_failure_keeps_last_committed_account(installed_database_runtime):
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.begin()
    before = repo.read()['state']
    market.rows = []
    with pytest.raises(ValueError, match='行情'):
        await runtime.tick()
    assert repo.read()['state'] == before
    assert repo.read()['last_error']


@pytest.mark.asyncio
async def test_selected_upgrade_replays_aroon_entries_once_and_tracks_minute_quotes(installed_database_runtime):
    market = FakeMarket()
    original = engine()
    legacy = deepcopy(original.state)
    legacy.pop('aroon_portfolio')
    old = ForwardComparison(legacy)
    old.fills = deepcopy(original.fills)
    repo = StrategyComparisonRepository(installed_database_runtime)
    repo.create(old)
    candles = [dict(bar(600, 165, open=160), volume=150),
               bar(601, 174, open=170, low=169, closed=False)]
    market.rows = history()+candles
    market.now = candles[-1]['time']+5000
    expected = SelectedComparison.create(started_at=original.state['started_at'], price=160, warmup=history(), tracking=True)
    for b in candles:
        expected.process(b, observed_at=b['closeTime'] if b['closed'] else market.now)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    await runtime.tick()
    saved = repo.read()
    assert saved['started_at'] == original.state['started_at']
    assert saved['state']['recipe_version'] == TRACKING_VERSION
    assert set(saved['state']['legs']) >= {'aroon_v2_82'}
    for key in ('donchian','momentum','neutral','supertrend','buy_hold'):
        assert saved['state']['accounts'][key] == expected.state['accounts'][key]
    fills = repo.fills(limit=100)
    entries = [f for f in fills if f['sleeve']=='aroon_v2' and f['kind']=='entry']
    assert len(entries) == 1
    assert sum(f['quantity']*f['price'] for f in entries) == pytest.approx(INITIAL)
    assert sum(f['fee'] for f in entries) == pytest.approx(45.)
    # Additional minute observations use the real recorded quote, including
    # reversals within the same four-hour candle, rather than a straight line.
    for minute, price in enumerate((172.,176.,173.),1):
        market.rows[-1] = bar(601, price, open=170, low=169, high=177, closed=False)
        market.now = candles[-1]['time']+minute*60_000
        await runtime.tick()
    curve = repo.curve()
    a = saved['state']['accounts']['aroon_v2']
    for price, point in zip((172.,176.,173.),curve[-3:]):
        assert point['aroon_v2'] == pytest.approx(((a['cash']+a['quantity']*price)/INITIAL-1)*100)
    before = deepcopy(repo.read()['state'])
    await StrategyComparisonRuntime(repo,market,clock=lambda:market.now).tick()
    assert repo.read()['state'] == before
    assert repo.fills(limit=100) == fills


def test_public_page_only_exposes_comparison_reads_and_status_is_read_only(installed_database_runtime, monkeypatch):
    from config import settings
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[service] = lambda: runtime
    monkeypatch.setattr(settings, 'PUBLIC_SITE', True)
    with TestClient(app) as client:
        status = client.get('/strategy-comparison').json()
        assert status['status'] == 'not_started' and not status['can_start']
        assert client.post('/strategy-comparison/start', json={'initial_equity': 100000}).status_code == 403
    reads = [r for r in router.routes if 'GET' in r.methods]
    writes = [r for r in router.routes if 'POST' in r.methods]
    assert all(public_route(r) for r in reads)
    assert all(not public_route(r) for r in writes)
    assert market.calls == 0 and repo.read() is None


def test_private_commands_validate_budget_and_never_restart_existing_run(installed_database_runtime, monkeypatch):
    from config import settings
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[service] = lambda: runtime
    monkeypatch.setattr(settings, 'PUBLIC_SITE', False)
    with TestClient(app) as client:
        assert client.get('/strategy-comparison').json()['status'] == 'not_started'
        assert client.post('/strategy-comparison/start', json={'initial_equity': 1}).status_code == 422
        assert repo.read() is None and market.calls == 0
        started = client.post('/strategy-comparison/start', json={'initial_equity': 100000})
        assert started.status_code == 200
        assert started.json()['status'] == 'running'
        assert len(repo.fills()) == 1
        assert client.post('/strategy-comparison/start', json={}).status_code == 409
        assert len(repo.fills()) == 1
        assert client.post('/strategy-comparison/stop', json={'close_positions': False}).status_code == 422
        stopped = client.post('/strategy-comparison/stop', json={'close_positions': True})
        assert stopped.status_code == 200
        assert stopped.json()['status'] == 'stopped'
        assert next(a for a in stopped.json()['accounts'] if a['id'] == 'buy_hold')['return_pct'] == pytest.approx(-.09)


def test_history_reads_match_seven_profiles_and_never_activate_tracking(installed_database_runtime):
    from app.domain.comparison_seven import KEYS, VERSION, M, initial
    market = FakeMarket()
    repo = StrategyComparisonRepository(installed_database_runtime)
    runtime = StrategyComparisonRuntime(repo, market, clock=lambda: market.now)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[service] = lambda: runtime
    with TestClient(app) as client:
        response = client.get('/strategy-comparison/history')
        assert response.status_code == 200
        result = response.json()
        assert result['recipe_version'] == VERSION
        assert result['timeframe'] == "1m"
        assert result["supplement_bars"] == {"okx": 7941, "gate": 156, "kucoin": 91}
        assert [(f["sequence"], f["supplement_exchange"], f["price"]) for f in result["supplement_fills"]] == [
            (1194, "okx", 10096.5), (1620, "okx", 45444.7)]
        assert len(result["fills"]) == 30
        assert [a['id'] for a in result['accounts']] == list(KEYS)
        assert result['bars'] == (result['end']-result['start'])//M
        assert result['points'][-1]['time'] == result['end']
        for a in result['accounts']:
            assert a['initial_equity'] == initial(a['id'])
            assert result['points'][-1][a['id']] == pytest.approx(a['return_pct'])
            assert a['return_pct'] == pytest.approx((a['equity']/a['initial_equity']-1)*100)
        assert len(result['points']) <= 1802
        assert all(result['points'][0][key] == 0 for key in KEYS)
        since = result['end'] - 7 * 86400000
        recent = client.get('/strategy-comparison/history', params={'since': since}).json()
        assert 168 <= len(recent['points']) <= 170
        assert all(p['time'] >= since for p in recent['points'])
        assert recent['accounts'] == result['accounts']
        until = since + 12 * 3600000
        detail = client.get('/strategy-comparison/history', params={'since': since, 'until': until}).json()
        assert len(detail['points']) in (12, 13)
        assert all(since <= p['time'] <= until for p in detail['points'])
        assert repo.read() is None and market.calls == 0
