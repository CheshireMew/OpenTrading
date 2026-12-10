"""Explain observed liquidity, independently of historical pressure ranks.

These are monitoring rules, not estimates of the Fed's minimum ample reserves.
ON RRP is a buffer and a flow input, never a monotonic easing score. The net
liquidity proxy omits other Fed liabilities and does not replace bank reserves.
"""
from __future__ import annotations

from bisect import bisect_right
from datetime import datetime, timedelta
from statistics import median
from typing import Any

from app.domain.market.liquidity_definitions import (
    DEFINITION_BY_ID, FRESHNESS_DAYS_BY_FREQUENCY, RAW_SOURCE_DEFINITIONS,
)

# Explicit monitoring conventions; none is an official reserve-scarcity boundary.
FLOW_NOISE_PCT = 0.1
FUNDING_PRESSURE_BP = 10.0
FUNDING_SPIKE_BP = 25.0
THIN_BUFFER_RESERVES_PCT = 1.0

STATE_LABELS = {
    "insufficient": "数据不足，暂不判断",
    "funding_pressure": "融资压力偏高",
    "contracting": "资金供给收缩",
    "improving": "供给改善，融资平稳",
    "thin_buffer": "缓冲有限，信号分化",
    "mixed": "流动性信号分化",
}


class LiquidityAssessment:
    def __init__(self, points: dict[str, list[tuple[datetime, float]]], as_of: datetime):
        self.points = {key: sorted(rows) for key, rows in points.items()}
        self.dates = {key: [row[0] for row in rows] for key, rows in self.points.items()}
        self.as_of = as_of
        self.definitions = {**DEFINITION_BY_ID, **{d.indicator_id: d for d in RAW_SOURCE_DEFINITIONS}}

    def _point(self, key: str, at: datetime) -> tuple[datetime, float] | None:
        index = bisect_right(self.dates.get(key, []), at) - 1
        return self.points[key][index] if index >= 0 else None

    def _fresh(self, key: str, point: tuple[datetime, float] | None, at: datetime) -> bool:
        frequency = self.definitions[key].frequency
        return point is not None and (at.date() - point[0].date()).days <= FRESHNESS_DAYS_BY_FREQUENCY[frequency]

    def _metric(self, key: str, days: int) -> dict[str, Any]:
        current = self._point(key, self.as_of)
        previous_at = current[0] - timedelta(days=days) if current else self.as_of
        previous = self._point(key, previous_at)
        fresh = self._fresh(key, current, self.as_of)
        comparable = fresh and self._fresh(key, previous, previous_at)
        delta = current[1] - previous[1] if comparable else None
        return {
            "value": current[1] if current else None,
            "delta": delta,
            "change_pct": delta / abs(previous[1]) * 100 if delta is not None and previous[1] and key not in {"SOFR_IORB", "IORB"} else None,
            "date": current[0].date().isoformat() if current else None,
            "baseline_date": previous[0].date().isoformat() if comparable else None,
            "available": fresh,
            "source_dates": {key: current[0].date().isoformat()} if current else {},
        }

    def _net_metric(self, days: int) -> dict[str, Any]:
        keys = ("FED_BALANCE", "TGA", "ONRRP")
        latest = {key: self._point(key, self.as_of) for key in keys}
        # Use the last common daily observation date, retaining the actual weekly
        # Fed observation date. Never relabel a carried value as a new release.
        daily = [latest[key][0] for key in ("TGA", "ONRRP") if latest[key]]
        anchor = min(daily) if len(daily) == 2 else self.as_of
        current = {key: self._point(key, anchor) for key in keys}
        target = anchor - timedelta(days=days)
        previous = {key: self._point(key, target) for key in keys}
        fresh = all(self._fresh(key, current[key], self.as_of) for key in keys)
        comparable = fresh and all(self._fresh(key, previous[key], target) for key in keys)

        def total(rows):
            return rows["FED_BALANCE"][1] - rows["TGA"][1] - rows["ONRRP"][1] * 1000

        value = total(current) if all(current.values()) else None
        old = total(previous) if comparable else None
        delta = value - old if old is not None else None
        return {
            "value": value, "delta": delta,
            "change_pct": delta / abs(old) * 100 if delta is not None and old else None,
            "date": anchor.date().isoformat() if value is not None else None,
            "baseline_date": target.date().isoformat() if comparable else None,
            "available": fresh,
            "source_dates": {key: row[0].date().isoformat() for key, row in current.items() if row},
        }

    @staticmethod
    def _direction(metric: dict[str, Any]) -> str:
        change = metric["change_pct"]
        if change is None:
            return "unknown"
        if change > FLOW_NOISE_PCT:
            return "rising"
        if change < -FLOW_NOISE_PCT:
            return "falling"
        return "stable"

    @staticmethod
    def _message(code: str, **params: str | int | float) -> dict[str, Any]:
        return {"code": code, "params": params}

    @staticmethod
    def _number(value: float | None, *, scale: float = 1.0, signed: bool = False, decimals: int = 2) -> str:
        if value is None:
            return "—"
        return format(value / scale, f"{'+,' if signed else ','}.{decimals}f")

    def build(self, *, change_days: int) -> dict[str, Any]:
        metric_ids = {"reserves": "RESERVES", "onrrp": "ONRRP", "spread": "SOFR_IORB", "srf": "SRF_USAGE", "policy": "IORB"}
        metrics = {name: self._metric(key, change_days) for name, key in metric_ids.items()}
        metrics.update(net=self._net_metric(change_days), net90=self._net_metric(90), reserves90=self._metric("RESERVES", 90))
        net, reserves, onrrp, spread, policy = (metrics[key] for key in ("net", "reserves", "onrrp", "spread", "policy"))
        spread_point = self._point("SOFR_IORB", self.as_of)
        recent_spreads = [value for at, value in self.points.get("SOFR_IORB", []) if self.as_of - timedelta(days=10) <= at <= self.as_of][-5:]
        median_bp = median(recent_spreads) if spread["available"] and recent_spreads else None
        funding_pressure = median_bp is not None and ((len(recent_spreads) >= 3 and median_bp >= FUNDING_PRESSURE_BP) or spread["value"] >= FUNDING_SPIKE_BP)
        funding_calm = median_bp is not None and len(recent_spreads) == 5 and median_bp <= 0 and spread["value"] < FUNDING_PRESSURE_BP
        # A new administered rate cannot be compared with an old repo fixing.
        # Keep the last matched spread visible, but don't confirm conditions in
        # the new rate regime until a matching SOFR observation is published.
        matched_policy = self._point("IORB", spread_point[0]) if spread_point else None
        transition = bool(policy["available"] and matched_policy and policy["date"] > spread["date"] and abs(policy["value"] - matched_policy[1]) > 1e-8)
        ratio = onrrp["value"] * 1000 / reserves["value"] * 100 if onrrp["available"] and reserves["available"] and reserves["value"] > 0 else None
        thin = ratio is not None and ratio <= THIN_BUFFER_RESERVES_PCT
        missing = [name for name in ("net", "reserves", "onrrp", "spread", "policy") if not metrics[name]["available"]]
        missing += [name for name in ("net", "reserves") if metrics[name]["available"] and metrics[name]["delta"] is None]
        contracting = all(self._direction(metrics[key]) == "falling" for key in ("net", "reserves"))
        improving = all(self._direction(metrics[key]) == "rising" for key in ("net", "reserves", "net90", "reserves90"))
        if funding_pressure:
            state, tone = "funding_pressure", "pressure"
        elif missing:
            state, tone = "insufficient", "neutral"
        elif contracting:
            state, tone = "contracting", "pressure"
        elif improving and funding_calm and not transition:
            state, tone = "improving", "support"
        elif thin:
            state, tone = "thin_buffer", "neutral"
        else:
            state, tone = "mixed", "neutral"

        msg, number = self._message, self._number
        flow_messages = [msg("netFlow", days=change_days, change=number(net["delta"], scale=1000, signed=True)),
                         msg("reserveFlow", days=change_days, change=number(reserves["delta"], scale=1000, signed=True), start=reserves["baseline_date"] or "—", end=reserves["date"] or "—"),
                         msg("longFlow", net=number(metrics["net90"]["delta"], scale=1000, signed=True), reserves=number(metrics["reserves90"]["delta"], scale=1000, signed=True))]
        funding_messages = [msg("matchedSpread", value=number(spread["value"]), date=spread["date"] or "—", median=number(median_bp), count=len(recent_spreads)),
                            msg("policyRate", value=number(policy["value"]), date=policy["date"] or "—", change=number(policy["delta"] * 100 if policy["delta"] is not None else None, signed=True), days=change_days),
                            msg("srfUse", value=number(metrics["srf"]["value"] if metrics["srf"]["available"] else None, decimals=3))]
        if transition:
            funding_messages.append(msg("policyTransition"))
        buffer_messages = [msg("bufferLevel", value=number(onrrp["value"]), ratio=number(ratio)),
                           msg("bufferFlow", days=change_days, change=number(onrrp["delta"], signed=True)),
                           msg("reserveLevel", value=number(reserves["value"], scale=1000))]
        risk = {key: self._metric(key, change_days) for key in ("VIX", "HY_SPREAD", "US10Y_REAL")}
        market_messages = [msg("marketPrices", vix=number(risk["VIX"]["value"] if risk["VIX"]["available"] else None),
                               hy=number(risk["HY_SPREAD"]["value"] if risk["HY_SPREAD"]["available"] else None),
                               real=number(risk["US10Y_REAL"]["value"] if risk["US10Y_REAL"]["available"] else None)),
                           msg("marketContext")]
        issues = [msg("missingMetric", metric=name) for name in dict.fromkeys(missing)]
        panels = [
            {"id": "supply", "status": "contracting" if contracting else "improving" if improving else "mixed", "messages": flow_messages,
             "source_dates": {**net["source_dates"], **reserves["source_dates"]}},
            {"id": "funding", "status": "pending" if transition else "pressure" if funding_pressure else "calm" if funding_calm else "premium" if median_bp is not None else "unknown", "messages": funding_messages,
             "source_dates": {**spread["source_dates"], **policy["source_dates"], **metrics["srf"]["source_dates"]}},
            {"id": "buffer", "status": "thin" if thin else "available" if ratio is not None else "unknown", "messages": buffer_messages,
             "source_dates": {**onrrp["source_dates"], **reserves["source_dates"]}},
            {"id": "market", "status": "context", "messages": market_messages,
             "source_dates": {key: value["date"] for key, value in risk.items() if value["date"]}},
        ]
        return {"state_code": state, "state": STATE_LABELS[state], "tone": tone,
                "quality": "partial" if missing else "policy_transition" if transition else "observed",
                "change_days": change_days, "metrics": metrics, "panels": panels, "issues": issues,
                "funding_median_bp": median_bp, "policy_transition": transition, "buffer_ratio_pct": ratio,
                "rules": {"flow_noise_pct": FLOW_NOISE_PCT, "funding_pressure_bp": FUNDING_PRESSURE_BP,
                          "funding_spike_bp": FUNDING_SPIKE_BP, "thin_buffer_reserves_pct": THIN_BUFFER_RESERVES_PCT}}
