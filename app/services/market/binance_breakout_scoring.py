from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class BreakoutScore:
    natural: int
    momentum: int
    reasons: list[str]


def directional_snapshot(snapshot: dict[str, float | None], falling: bool) -> dict[str, float | None]:
    """Express progress along the 24h direction without changing displayed indicators."""
    if not falling:
        return snapshot
    oriented = {**snapshot, "green_ratio_pct": snapshot.get("red_ratio_pct")}
    oriented["pullback_from_high_pct"] = snapshot.get("rebound_from_low_pct")
    for field in ("pullback_from_high_pct", "bar_change_pct", "ema20_gap_pct", "macd_hist"):
        value = oriented.get(field)
        oriented[field] = -value if value is not None else None
    for field in ("range_position_pct", "rsi"):
        value = snapshot.get(field)
        oriented[field] = 100 - value if value is not None else None
    return oriented


def score_breakout_candidate(
    item: dict[str, Any],
    short_snapshot: dict[str, float | None],
    snapshot_1h: dict[str, float | None],
    *, interval: str = "15m",
) -> BreakoutScore:
    natural_score = 0
    momentum_score = 0
    reasons: list[str] = []
    change = item.get("price_change_pct") or 0.0
    falling = change < 0
    pullback_from_high_pct = short_snapshot.get("pullback_from_high_pct")
    if pullback_from_high_pct is not None:
        if pullback_from_high_pct >= -2.5:
            natural_score += 30
            reasons.append("离低点不远，反弹较小" if falling else "离高点不远，回撤不深")
        elif pullback_from_high_pct >= -5.0:
            natural_score += 16
    range_position_pct = short_snapshot.get("range_position_pct")
    if range_position_pct is not None:
        if range_position_pct >= 70.0:
            natural_score += 24
            reasons.append("价格仍在区间下沿" if falling else "价格仍压在强势区间上沿")
        elif range_position_pct >= 55.0:
            natural_score += 12
    green_ratio_pct = short_snapshot.get("green_ratio_pct")
    if green_ratio_pct is not None:
        if 45.0 <= green_ratio_pct <= 82.0:
            natural_score += 20
            reasons.append("短线跌势均匀" if falling else "短线节奏均匀，不是单根硬拉")
        elif 35.0 <= green_ratio_pct <= 90.0:
            natural_score += 10
    max_bar_change_pct = short_snapshot.get("max_bar_change_pct")
    spike_limit = min(8.0, max(3.0, abs(change) * 0.45))
    if max_bar_change_pct is not None:
        if max_bar_change_pct <= spike_limit:
            natural_score += 26
        elif max_bar_change_pct <= spike_limit * 1.5:
            natural_score += 10
    short_ema20_gap = short_snapshot.get("ema20_gap_pct")
    ema20_gap_1h = snapshot_1h.get("ema20_gap_pct")
    if short_ema20_gap is not None and short_ema20_gap > 0:
        momentum_score += 20
        minutes = interval.removesuffix("m")
        reasons.append(f"{minutes} 分钟仍在均线下方" if falling else f"{minutes} 分钟仍站在均线之上")
    if ema20_gap_1h is not None and ema20_gap_1h > 0:
        momentum_score += 20
        reasons.append("1 小时趋势还没掉头")
    short_rsi = short_snapshot.get("rsi")
    if short_rsi is not None:
        if 55.0 <= short_rsi <= 78.0:
            momentum_score += 15
        elif 50.0 <= short_rsi <= 82.0:
            momentum_score += 8
    rsi_1h = snapshot_1h.get("rsi")
    if rsi_1h is not None:
        if 55.0 <= rsi_1h <= 75.0:
            momentum_score += 15
        elif 50.0 <= rsi_1h <= 80.0:
            momentum_score += 8
    short_macd_hist = short_snapshot.get("macd_hist")
    if short_macd_hist is not None and short_macd_hist > 0:
        momentum_score += 15
    short_change_pct = short_snapshot.get("bar_change_pct")
    if short_change_pct is not None and short_change_pct > 0:
        momentum_score += 8
    change_1h_pct = snapshot_1h.get("bar_change_pct")
    if change_1h_pct is not None and change_1h_pct > 0:
        momentum_score += 14
        reasons.append("最近 1 小时还在续跌" if falling else "最近 1 小时还在续涨")
    if pullback_from_high_pct is not None and pullback_from_high_pct >= -1.5:
        momentum_score += 8
    return BreakoutScore(
        natural=min(int(round(natural_score)), 100),
        momentum=min(int(round(momentum_score)), 100),
        reasons=list(dict.fromkeys(reasons)),
    )


def resolve_follow_status(
    short_snapshot: dict[str, float | None],
    snapshot_1h: dict[str, float | None],
    *, falling: bool = False,
) -> str:
    short_change_pct = short_snapshot.get("bar_change_pct")
    change_1h_pct = snapshot_1h.get("bar_change_pct")
    pullback_from_high_pct = short_snapshot.get("pullback_from_high_pct")
    range_position_pct = short_snapshot.get("range_position_pct")
    if (
        short_change_pct is not None and short_change_pct > 0
        and pullback_from_high_pct is not None and pullback_from_high_pct >= -1.5
        and range_position_pct is not None and range_position_pct >= 85.0
    ):
        return "继续下行" if falling else "继续上行"
    if (
        change_1h_pct is not None and change_1h_pct >= 0
        and pullback_from_high_pct is not None and pullback_from_high_pct >= -3.5
        and range_position_pct is not None and range_position_pct >= 65.0
    ):
        return "低位整理" if falling else "高位蓄势"
    return "触底反弹" if falling else "冲高回撤"


def resolve_verdict(*, structure_ok: bool, momentum_ok: bool, follow_status: str) -> str:
    if structure_ok and momentum_ok and follow_status in {"继续上行", "高位蓄势", "继续下行", "低位整理"}:
        return "优先关注"
    if structure_ok or momentum_ok:
        return "继续跟踪"
    return "只做观察"
