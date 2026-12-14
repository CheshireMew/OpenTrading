"""Frozen BTC 4H recipes and a serializable, forward-only paper broker."""
from __future__ import annotations
import math
from app.domain.comparison_trends import TREND_KEYS, update_trends, trend_recipe
from app.domain import comparison_aroon
from app.domain.comparison_broker import (
    ComparisonBroker,
    STEP,
    TICK,
    FEE as FEE,
    INITIAL as INITIAL,
    SYMBOL as SYMBOL,
    BASE_SLEEVES as BASE_SLEEVES,
    SLEEVES as SLEEVES,
    STRATEGIES as STRATEGIES,
    NAMES as NAMES,
    RECIPE_VERSION as RECIPE_VERSION,
    validate_bar as validate_bar,
    empty_account as empty_account,
    equity,
)


class ForwardComparison(ComparisonBroker):
    """Frozen four-hour signal rules with the original Aroon ensemble."""

    portfolio = comparison_aroon

    def _indicator(self, b: dict):
        s, i = self.state, self.state["indicator"]
        if s["through"] is not None and b["time"] <= s["through"]:
            return
        previous = i["previous_close"]
        tr = b["high"] - b["low"] if previous is None else max(
            b["high"] - b["low"], abs(b["high"] - previous), abs(b["low"] - previous))
        i["count"] += 1
        # Keep the prefix true-range sum through all indicator seed lengths.
        if i["count"] <= 20:
            i["tr_sum"] += tr
        if i["atr"] is None:
            if i["count"] >= 20:
                i["atr"] = i["tr_sum"] / 20
        else:
            i["atr"] = (i["atr"] * 19 + tr) / 20
        i["ema"] = b["close"] if i["ema"] is None else b["close"] * (2 / 201) + i["ema"] * (199 / 201)
        i["streak"] = i["streak"] + 1 if s["through"] is not None and b["time"] - s["through"] == STEP else 1
        i["previous_close"] = b["close"]
        i["bars"] = (i["bars"] + [[b["time"], b["high"], b["low"], b["close"], b["volume"]]])[-541:]
        update_trends(i, b, tr, previous)
        closes = [r[3] for r in i["bars"]]
        lv = sum(len(closes) > n and closes[-1] > closes[-n - 1] for n in (60, 180, 540))
        sv = sum(len(closes) > n and closes[-1] < closes[-n - 1] for n in (60, 180, 540))
        long_base = lv >= 2 and len(closes) > 180 and closes[-1] > closes[-181]
        short_base = sv >= 2 and len(closes) > 180 and closes[-1] < closes[-181]
        i["long_run"] = i["long_run"] + 1 if long_base else 0
        i["short_run"] = i["short_run"] + 1 if short_base else 0
        i["long_votes"], i["short_votes"] = lv, sv
        # Frozen neutral recipe:180-bar log return / population volatility,
        # EMA3 smoothing, +/-0.5 entry threshold and zero-cross exits.
        if len(closes) >= 181:
            returns = [math.log(closes[j] / closes[j - 1]) for j in range(len(closes) - 180, len(closes))]
            mean = math.fsum(returns) / 180
            noise = math.sqrt(math.fsum((value - mean) ** 2 for value in returns))
            score = math.log(closes[-1] / closes[-181]) / max(noise, 1e-12)
            prior = i.get("neutral_score")
            i["neutral_score"] = score if prior is None else .5 * score + .5 * prior
        s["through"] = b["time"]
        comparison_aroon.prepare(self, b)

    def _signals(self, b: dict):
        s, i = self.state, self.state["indicator"]
        history = i["bars"]
        atr = round(i["atr"], 10) if i["atr"] is not None else None
        if atr is None or atr <= 0:
            return
        closes = [r[3] for r in history]
        path = sum(abs(closes[j] - closes[j - 1]) for j in range(len(closes) - 20, len(closes))) if len(closes) > 20 else 0
        er = abs(closes[-1] - closes[-21]) / path if path else 0
        for key in ("donchian", "momentum"):
            if key not in self.strategies:
                continue
            a = s["accounts"][key]
            qty = a["quantity"]
            if qty:
                a["extreme"] = b["close"] if a["extreme"] is None else (
                    max(a["extreme"], b["close"]) if qty > 0 else min(a["extreme"], b["close"]))
                multiple = 4 if key == "momentum" or er >= .35 else 3
                candidate = a["extreme"] - (1 if qty > 0 else -1) * multiple * atr
                raw_stop = max(a["stop"], candidate) if qty > 0 else min(a["stop"], candidate)
                # Preserve unrounded trail state; order prices are rounded outward to ticks.
                a["stop"] = raw_stop
                if key == "momentum":
                    should_exit = i["long_votes"] < 2 if qty > 0 else i["short_votes"] < 2
                else:
                    prior = history[-61:-1]
                    should_exit = bool(prior) and (b["close"] < min(r[2] for r in prior) if qty > 0 else b["close"] > max(r[1] for r in prior))
                if should_exit:
                    a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
                continue
            if equity(a, b["close"]) <= 0:
                continue
            ticks = math.ceil(3 * atr / TICK)
            if key == "momentum":
                if i["streak"] < 541:
                    continue
                direction = 1 if i["long_run"] >= 2 else -1 if i["short_run"] >= 2 else 0
                ticks = min(ticks, max(1, math.floor(b["close"] * .06 / TICK)))
            else:
                if i["streak"] < 200 or len(history) < 121 or ticks * TICK / b["close"] > .10:
                    continue
                previous = history[-121:-1]
                ema = round(i["ema"], 10)
                direction = 1 if b["close"] > max(r[1] for r in previous) + .25 * atr and b["close"] > ema else (
                    -1 if b["close"] < min(r[2] for r in previous) - .25 * atr and b["close"] < ema else 0)
            if direction:
                a["pending"] = dict(kind="entry", side=direction, distance=ticks * TICK, effective_from=b["closeTime"])

    def _neutral_signals(self, b: dict):
        if "neutral" not in self.strategies:
            return
        i = self.state["indicator"]
        score, atr = i.get("neutral_score"), i["atr"]
        if score is None or atr is None or atr <= 0:
            return
        a = self.state["accounts"]["neutral"]
        qty = a["quantity"]
        if qty:
            a["extreme"] = b["close"] if a["extreme"] is None else (
                max(a["extreme"], b["close"]) if qty > 0 else min(a["extreme"], b["close"]))
            candidate = a["extreme"] - (1 if qty > 0 else -1) * 4 * atr
            a["stop"] = max(a["stop"], candidate) if qty > 0 else min(a["stop"], candidate)
            if score <= 0 if qty > 0 else score >= 0:
                a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
        elif i["streak"] >= 541 and equity(a, b["close"]) > 0:
            direction = 1 if score > .5 else -1 if score < -.5 else 0
            if direction:
                ticks = min(math.ceil(2.5 * atr / TICK), max(1, math.floor(b["close"] * .04 / TICK)))
                a["pending"] = dict(kind="entry", side=direction, distance=ticks * TICK, effective_from=b["closeTime"])

    def _trend_signals(self, b: dict):
        i = self.state["indicator"]
        for key in TREND_KEYS:
            if key not in self.strategies:
                continue
            if key == "aroon_v2" and "aroon_portfolio" in self.state:
                continue
            a = self.state["accounts"][key]
            recipe = trend_recipe(key, i, b["close"], TICK)
            if recipe is None:
                continue
            qty = a["quantity"]
            if qty:
                a["extreme"] = b["close"] if a["extreme"] is None else (
                    max(a["extreme"], b["close"]) if qty > 0 else min(a["extreme"], b["close"]))
                candidate = a["extreme"] - (1 if qty > 0 else -1) * 3 * recipe["atr"]
                a["stop"] = max(a["stop"], candidate) if qty > 0 else min(a["stop"], candidate)
                if recipe["system_line"] is not None and (recipe["long"] if qty > 0 else recipe["short"]):
                    a["stop"] = max(a["stop"], recipe["system_line"]) if qty > 0 else min(a["stop"], recipe["system_line"])
                should_exit = recipe["leave_long"] if qty > 0 else recipe["leave_short"]
                if should_exit:
                    a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
            elif recipe["ready"] and recipe["direction"] and equity(a, b["close"]) > 0:
                side = recipe["direction"]
                a["pending"] = dict(kind="entry", side=side, distance=recipe["distance"], effective_from=b["closeTime"])
                i["trends"]["regimes"][key]["long_consumed" if side > 0 else "short_consumed"] = True
