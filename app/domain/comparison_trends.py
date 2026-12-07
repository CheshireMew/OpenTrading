"""Frozen Aroon v2 and pre-timeout Supertrend recipes for the shared paper broker."""
from __future__ import annotations

import math

TREND_KEYS = ("aroon_v2", "supertrend")


def initial_trends():
    return dict(atr14=None, atr9=None, upper=None, lower=None, direction=-1,
                regimes={key: dict(long_count=0, short_count=0, long=False, short=False,
                                  long_consumed=False, short_consumed=False) for key in TREND_KEYS})


def update_trends(indicator: dict, bar: dict, true_range: float, previous_close):
    trends = indicator["trends"]
    n = indicator["count"]
    for length, key in ((14, "atr14"), (9, "atr9")):
        if n == length:
            trends[key] = indicator["tr_sum"] / length
        elif n > length:
            trends[key] = (trends[key] * (length - 1) + true_range) / length
    history = indicator["bars"]
    window = history[-97:]
    highest = max(row[1] for row in window)
    lowest = min(row[2] for row in window)
    # Pine chooses the most recent equal extreme.
    high_age = next(age for age, row in enumerate(reversed(window)) if row[1] == highest)
    low_age = next(age for age, row in enumerate(reversed(window)) if row[2] == lowest)
    oscillator = 100 * (low_age - high_age) / 96
    trends["oscillator"] = oscillator
    atr9 = round(trends["atr9"], 10) if trends["atr9"] is not None else None
    if atr9 is not None:
        midpoint = (bar["high"] + bar["low"]) / 2
        basic_upper, basic_lower = midpoint + 2.5 * atr9, midpoint - 2.5 * atr9
        old_upper, old_lower = trends["upper"], trends["lower"]
        if old_upper is None:
            trends["upper"], trends["lower"] = basic_upper, basic_lower
        else:
            trends["upper"] = basic_upper if basic_upper < old_upper or previous_close > old_upper else old_upper
            trends["lower"] = basic_lower if basic_lower > old_lower or previous_close < old_lower else old_lower
            if trends["direction"] == -1 and bar["close"] > trends["upper"]:
                trends["direction"] = 1
            elif trends["direction"] == 1 and bar["close"] < trends["lower"]:
                trends["direction"] = -1
    for key in TREND_KEYS:
        regime = trends["regimes"][key]
        long_condition = oscillator > 70 if key == "aroon_v2" else atr9 is not None and trends["direction"] == 1
        short_condition = oscillator < -70 if key == "aroon_v2" else atr9 is not None and trends["direction"] == -1
        regime["long"], regime["short"] = long_condition, short_condition
        for side, condition in (("long", long_condition), ("short", short_condition)):
            regime[side + "_count"] = regime[side + "_count"] + 1 if condition else 0
            if not condition:
                regime[side + "_consumed"] = False


def trend_recipe(key: str, indicator: dict, close: float, tick: float):
    trends = indicator["trends"]
    regime = trends["regimes"][key]
    raw_atr = trends["atr14"]
    if raw_atr is None:
        return None
    atr = round(raw_atr, 10)
    is_aroon = key == "aroon_v2"
    ready = indicator["streak"] >= (97 if is_aroon else 30) and atr > 0
    volume_ok = True
    if is_aroon:
        volumes = [r[4] for r in indicator["bars"][-20:]]
        average = round(sum(volumes) / 20, 10) if len(volumes) == 20 else 0
        volume_ok = average > 0 and round(volumes[-1] / average, 8) >= 1
    confirm = 2 if is_aroon else 1
    direction = 1 if regime["long_count"] >= confirm and not regime["long_consumed"] else (
        -1 if regime["short_count"] >= confirm and not regime["short_consumed"] else 0)
    distance = min(max(1, math.ceil((1.75 if is_aroon else 2) * atr / tick)),
                   max(1, math.floor(close * .06 / tick))) * tick
    return dict(atr=atr, ready=ready and volume_ok, direction=direction, distance=distance,
                leave_long=trends["oscillator"] <= 0 if is_aroon else regime["short"],
                leave_short=trends["oscillator"] >= 0 if is_aroon else regime["long"],
                long=regime["long"], short=regime["short"],
                system_line=None if is_aroon else trends["lower"] if trends["direction"] == 1 else trends["upper"])
