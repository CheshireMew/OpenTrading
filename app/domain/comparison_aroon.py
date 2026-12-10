"""Frozen Aroon ensemble: three equal initial allocations, compounded separately."""

from __future__ import annotations

import math
from functools import lru_cache

VERSION = "aroon-77-volume1.2-thresholds70-80-90-v1"
THRESHOLDS = (70.0, 80.0, 90.0)
WEIGHT = 1 / 3
KEY = "aroon_v2"


@lru_cache(maxsize=1)
def leg_class():
    # The shared broker owns execution, tick rounding and both commissions.
    # Import lazily because ForwardComparison also contains this portfolio.
    from app.domain.strategy_comparison import ForwardComparison, STEP, TICK, equity

    class AroonLeg(ForwardComparison):
        def _indicator(self, b):
            s, i = self.state, self.state["indicator"]
            if s["through"] is not None and b["time"] <= s["through"]:
                return
            previous = i["previous_close"]
            tr = (
                b["high"] - b["low"]
                if previous is None
                else max(b["high"] - b["low"], abs(b["high"] - previous), abs(b["low"] - previous))
            )
            i["count"] += 1
            n = i["count"]
            if n <= 14:
                i["tr_sum"] += tr
            if n == 14:
                i["atr"] = i["tr_sum"] / 14
            elif n > 14:
                i["atr"] = (i["atr"] * 13 + tr) / 14
            i["streak"] = i["streak"] + 1 if s["through"] is not None and b["time"] - s["through"] == STEP else 1
            i["previous_close"] = b["close"]
            i["bars"] = (i["bars"] + [[b["time"], b["high"], b["low"], b["close"], b["volume"]]])[-78:]
            history = i["bars"]
            highest, lowest = max(r[1] for r in history), min(r[2] for r in history)
            high_age = next(age for age, r in enumerate(reversed(history)) if r[1] == highest)
            low_age = next(age for age, r in enumerate(reversed(history)) if r[2] == lowest)
            i["oscillator"] = 100 * (low_age - high_age) / 77
            for side, condition in (
                ("long", i["oscillator"] > s["aroon_threshold"]),
                ("short", i["oscillator"] < -s["aroon_threshold"]),
            ):
                i[side + "_run"] = i[side + "_run"] + 1 if condition else 0
                if not condition:
                    i[side + "_consumed"] = False
            s["through"] = b["time"]

        def _signals(self, b):
            i, a = self.state["indicator"], self.state["accounts"][KEY]
            if i["atr"] is None or i["atr"] <= 0:
                return
            atr = round(i["atr"], 10)
            qty = a["quantity"]
            if qty:
                a["extreme"] = (
                    b["close"]
                    if a["extreme"] is None
                    else max(a["extreme"], b["close"])
                    if qty > 0
                    else min(a["extreme"], b["close"])
                )
                candidate = a["extreme"] - (1 if qty > 0 else -1) * 3 * atr
                a["stop"] = max(a["stop"], candidate) if qty > 0 else min(a["stop"], candidate)
                if i["oscillator"] <= 0 if qty > 0 else i["oscillator"] >= 0:
                    a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
                return
            if i["streak"] < 78 or equity(a, b["close"]) <= 0:
                return
            volumes = [r[4] for r in i["bars"][-20:]]
            average = round(sum(volumes) / 20, 10) if len(volumes) == 20 else 0
            if average <= 0 or round(volumes[-1] / average, 8) < 1.2:
                return
            direction = (
                1
                if i["long_run"] >= 2 and not i["long_consumed"]
                else -1
                if i["short_run"] >= 2 and not i["short_consumed"]
                else 0
            )
            if direction:
                ticks = min(max(1, math.ceil(1.75 * atr / TICK)), max(1, math.floor(b["close"] * 0.06 / TICK)))
                a["pending"] = dict(kind="entry", side=direction, distance=ticks * TICK, effective_from=b["closeTime"])
                i["long_consumed" if direction > 0 else "short_consumed"] = True

        def _neutral_signals(self, b):
            pass

        def _trend_signals(self, b):
            pass

    return AroonLeg


def initial_portfolio(started_at, price):
    from app.domain.strategy_comparison import ForwardComparison, empty_account

    legs = []
    for threshold in THRESHOLDS:
        state = ForwardComparison.create(started_at=started_at, price=price, warmup=[], sleeves=()).state
        state["accounts"][KEY] = empty_account()
        state["aroon_threshold"] = threshold
        state["indicator"] = dict(
            count=0,
            tr_sum=0.0,
            atr=None,
            streak=0,
            previous_close=None,
            bars=[],
            long_run=0,
            short_run=0,
            long_consumed=False,
            short_consumed=False,
        )
        legs.append(state)
    return dict(version=VERSION, weight=WEIGHT, legs=legs)


def prepare(engine, bar):
    portfolio = engine.state.get("aroon_portfolio")
    if portfolio is None:
        return
    for n, state in enumerate(portfolio["legs"]):
        if state["through"] is not None and bar["time"] <= state["through"]:
            continue
        leg = leg_class()(state)
        leg._indicator(bar)
        portfolio["legs"][n] = leg.state


def _synchronize(engine):
    portfolio = engine.state["aroon_portfolio"]
    accounts = [s["accounts"][KEY] for s in portfolio["legs"]]
    a = engine.state["accounts"][KEY]
    for field in ("cash", "quantity", "entry_fee", "fees", "realized_pnl"):
        a[field] = sum(v[field] for v in accounts) / len(accounts)
    a["closed_trades"] = sum(v["closed_trades"] for v in accounts)
    open_accounts = [v for v in accounts if v["quantity"]]
    gross_quantity = sum(abs(v["quantity"]) for v in open_accounts)
    a["entry_price"] = (
        sum(abs(v["quantity"]) * v["entry_price"] for v in open_accounts) / gross_quantity if gross_quantity else None
    )
    a["entry_equity"] = sum(v["entry_equity"] * WEIGHT for v in open_accounts) if open_accounts else None
    # Each component has its own executable stop; an averaged stop is not an order.
    a["stop"], a["extreme"] = None, None
    pending = [v["pending"] for v in accounts if v["pending"]]
    a["pending"] = next((p for p in pending if p["kind"] == "exit"), pending[0] if pending else None)


def _record(engine, events):
    for _, _, f in sorted(events, key=lambda v: (v[2]["time"], v[0], v[1])):
        delta = f["quantity"] * WEIGHT * (1 if f["side"] == "buy" else -1)
        pnl = f["realized_pnl"] * WEIGHT if f["realized_pnl"] is not None else None
        engine._record(KEY, delta, f["price"], f["time"], f["kind"], f["reason"], pnl)
    _synchronize(engine)


def process(engine, bar, observed_at):
    portfolio, events = engine.state["aroon_portfolio"], []
    for n, state in enumerate(portfolio["legs"]):
        leg = leg_class()(state)
        leg.process(bar, observed_at=observed_at)
        portfolio["legs"][n] = leg.state
        events.extend((n, offset, fill) for offset, fill in enumerate(leg.fills))
    _record(engine, events)


def close(engine, price, at, reason):
    portfolio, events = engine.state["aroon_portfolio"], []
    for n, state in enumerate(portfolio["legs"]):
        leg = leg_class()(state)
        leg._close(KEY, price, at, reason)
        leg.state["accounts"][KEY]["pending"] = None
        leg.mark(price, at)
        portfolio["legs"][n] = leg.state
        events.extend((n, offset, fill) for offset, fill in enumerate(leg.fills))
    _record(engine, events)
