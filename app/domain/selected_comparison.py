"""Restore versioned comparison checkpoints and migrate untouched legacy accounts."""

from __future__ import annotations
import math
from copy import deepcopy
from app.domain.strategy_comparison import ForwardComparison, STEP, empty_account
from app.domain.comparison_leg import ComparisonLeg
from app.domain.comparison_seven import PREVIOUS_VERSION, SevenComparison, VERSION as SEVEN_VERSION
from app.domain.comparison_tracking import SelectedComparison, FIVE_VERSION, TRACKING_VERSION, RECIPE_VERSION, PROFILE_IDS, LEGACY_AROON_PROFILE, AROON_THRESHOLD
from app.domain.comparison_leg import TRACKED_SLEEVES as TRACKED_SLEEVES

from app.domain.comparison_tracking import TRACKING_PROFILES as TRACKING_PROFILES


_Leg = ComparisonLeg


def restore_comparison(state):
    if state["recipe_version"] == PREVIOUS_VERSION:
        raise ValueError("旧版七策略账本须先从原起点按分钟回放，不能续写新规则")
    if state["recipe_version"] == SEVEN_VERSION:
        return SevenComparison(state)
    return SelectedComparison(state) if state["recipe_version"] in (FIVE_VERSION, RECIPE_VERSION, TRACKING_VERSION) else ForwardComparison(state)


def prepare_unused_aroon82(state, warmup):
    """Change only an untouched Aroon account;seed indicators,never replay trades."""
    if state.get('profiles') == PROFILE_IDS:
        return SelectedComparison(state)
    legacy = dict(PROFILE_IDS, aroon_v2=LEGACY_AROON_PROFILE)
    if state.get('profiles') != legacy:
        raise ValueError('旧Aroon配置与预期不一致，不能直接切换')
    initial = state['initial']
    account = state['accounts']['aroon_v2']
    untouched = account['quantity'] == 0 and account['closed_trades'] == 0 and account['fees'] == 0 and account['realized_pnl'] == 0 and account.get('pending') is None and math.isclose(account['cash'], initial, abs_tol=1e-8)
    old_legs = [value for value in state['legs'].values() if value['selected_key'] == 'aroon_v2']
    if not untouched or len(old_legs) != 3 or any(value['accounts']['aroon_v2']['quantity'] or value['accounts']['aroon_v2']['fees'] or value['accounts']['aroon_v2']['closed_trades'] or value['accounts']['aroon_v2'].get('pending') for value in old_legs):
        raise ValueError('Aroon已有成交、持仓或挂单，不能直接切换')
    cutoff = state['through'] + STEP
    seed = sorted((b for b in warmup if b['closed'] and b['closeTime'] <= cutoff), key=lambda b: b['time'])
    if len(seed) < 78 or seed[-1]['time'] != state['through']:
        raise ValueError('Aroon指标准备行情未追上当前已收盘时刻')
    leg = ComparisonLeg.begin('aroon_v2', AROON_THRESHOLD, cutoff, state['price'], seed)
    leg.state['started_at'] = state['started_at']
    leg.state['current_open'] = state['current_open']
    leg.state['observed_at'] = state['observed_at']
    leg.state['price'] = state['price']
    leg.state['initial'] = initial
    leg.state['accounts']['aroon_v2'] = empty_account(initial)
    result = deepcopy(state)
    result['profiles'] = deepcopy(PROFILE_IDS)
    result['legs'] = {name: value for name, value in result['legs'].items() if value['selected_key'] != 'aroon_v2'}
    result['legs']['aroon_v2_82'] = leg.state
    result['aroon82_activated_at'] = state['observed_at']
    replacement = SelectedComparison(result)
    assert replacement.state['started_at'] == state['started_at']
    assert replacement.state['next_fill'] == state['next_fill']
    assert all(replacement.state['accounts'][key] == value for key, value in state['accounts'].items() if key != 'aroon_v2')
    return replacement
