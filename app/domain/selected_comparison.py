"""The five user-confirmed BTC four-hour recipes (2026-12-09).

All mutable decision state lives in the checkpoint. Execution deliberately uses
the existing broker: close decisions fill next open; old stops precede signals.
The legacy engine remains available to read and migrate older tracking runs.
"""
from __future__ import annotations

import math
from copy import deepcopy
from statistics import median

import numpy as np

from app.domain.strategy_comparison import (
    ForwardComparison, STEP, TICK, FEE,
    INITIAL, SLEEVES, STRATEGIES, empty_account, equity, validate_bar,
)

FIVE_VERSION = "btc-4h-confirmed-five-20261209"
RECIPE_VERSION = "btc-confirmed-six-20261209"
TRACKED_SLEEVES = (*SLEEVES[:-1], "ema20_5m", "buy_hold")
PROFILE_IDS = dict(
    donchian="donchian_structure24_blend_4h",
    momentum="momentum_median10_step05_4h",
    neutral="neutral_defensive_4h",
    aroon_v2="aroon_defensive_profitable_retry05_r1_ema20_4h",
    supertrend="supertrend_profitable_retry_4h",
)
_WEIGHTS = np.exp(np.log(.5) * np.arange(179, -1, -1) / 60)
_WEIGHT_SUM = sum(_WEIGHTS)


class _Leg(ForwardComparison):
    @property
    def key(self):
        return self.state["selected_key"]

    @classmethod
    def begin(cls, key, threshold, started_at, price, warmup):
        base = ForwardComparison.create(started_at=started_at, price=price, warmup=[], sleeves=())
        s = base.state
        s.update(selected_key=key, threshold=threshold)
        s["accounts"] = {key: empty_account()}
        s["indicator"] = dict(bars=[], count=0, tr_sum=0., atr=None, system_atr=None,
            ema=None, previous_close=None, streak=0, long_run=0, short_run=0,
            upper=None, lower=None, direction=-1, long_consumed=False, short_consumed=False,
            retry_long=0, retry_short=0, emas={}, atrs=[], returns=[], score=None)
        e = cls(s)
        for raw in warmup:
            b = validate_bar(raw)
            if not b["closed"] or b["closeTime"] > started_at:
                raise ValueError("预热K线必须在原跟踪起点之前收盘")
            e._indicator(b)
        return e

    def _indicator(self, b):
        s, i, key = self.state, self.state["indicator"], self.key
        if s["through"] is not None and b["time"] <= s["through"]:
            return
        previous, close = i["previous_close"], b["close"]
        tr = b["high"] - b["low"] if previous is None else max(
            b["high"] - b["low"], abs(b["high"] - previous), abs(b["low"] - previous))
        i["count"] += 1
        n = i["count"]
        length = 20 if key in ("donchian", "momentum", "neutral") else 14
        if n <= length:
            i["tr_sum"] += tr
        for size, field in ((length, "atr"), (9 if key == "supertrend" else 0, "system_atr")):
            if not size:
                continue
            if n == size:
                i[field] = i["tr_sum"] / size
            elif n > size:
                i[field] = (i[field] * (size - 1) + tr) / size
        i["ema"] = close if i["ema"] is None else close * (2 / 201) + i["ema"] * (199 / 201)
        for size in (20, 40, 60):
            k = str(size)
            i["emas"][k] = close if k not in i["emas"] else close * 2 / (size + 1) + i["emas"][k] * (size - 1) / (size + 1)
        i["streak"] = i["streak"] + 1 if s["through"] is not None and b["time"] - s["through"] == STEP else 1
        retention = {"donchian": 121, "momentum": 541, "neutral": 181, "aroon_v2": 78, "supertrend": 1}[key]
        i["bars"] = (i["bars"] + [[b["time"], b["high"], b["low"], close, b["volume"]]])[-retention:]
        bars = i["bars"]
        if i["atr"] is not None:
            i["atrs"] = (i["atrs"] + [round(i["atr"], 10)])[-10:]
        if key == "momentum":
            cs = [x[3] for x in bars]
            lv = sum(len(cs) > k and close > cs[-k-1] for k in (60, 180, 540))
            sv = sum(len(cs) > k and close < cs[-k-1] for k in (60, 180, 540))
            long = lv >= 2 and len(cs) > 180 and close > cs[-181]
            short = sv >= 2 and len(cs) > 180 and close < cs[-181]
        elif key == "neutral":
            if previous is not None:
                i["returns"] = (i["returns"] + [math.log(close / previous)])[-180:]
            if len(i["returns"]) == 180:
                r = np.asarray(i["returns"])
                mean = np.dot(_WEIGHTS, r) / _WEIGHT_SUM
                sd = math.sqrt(np.dot(_WEIGHTS, (r - mean) ** 2) / _WEIGHT_SUM)
                raw = math.fsum(r) / max(sd * math.sqrt(180), 1e-12)
                i["score"] = raw if i["score"] is None else .5 * raw + .5 * i["score"]
            long = i["score"] is not None and i["score"] > .5
            short = i["score"] is not None and i["score"] < -.5
        elif key == "aroon_v2":
            hist = bars[-78:]
            high, low = max(x[1] for x in hist), min(x[2] for x in hist)
            ha = next(age for age, x in enumerate(reversed(hist)) if x[1] == high)
            la = next(age for age, x in enumerate(reversed(hist)) if x[2] == low)
            i["oscillator"] = 100 * (la - ha) / 77
            long, short = i["oscillator"] > s["threshold"], i["oscillator"] < -s["threshold"]
        elif key == "supertrend":
            sa = round(i["system_atr"], 10) if i["system_atr"] is not None else None
            if sa is not None:
                mid = (b["high"] + b["low"]) / 2
                up, low = mid + 2.5 * sa, mid - 2.5 * sa
                old_up, old_low = i["upper"], i["lower"]
                if old_up is None:
                    i["upper"], i["lower"] = up, low
                else:
                    i["upper"] = up if up < old_up or previous > old_up else old_up
                    i["lower"] = low if low > old_low or previous < old_low else old_low
                    if i["direction"] == -1 and close > i["upper"]:
                        i["direction"] = 1
                    elif i["direction"] == 1 and close < i["lower"]:
                        i["direction"] = -1
            long, short = sa is not None and i["direction"] == 1, sa is not None and i["direction"] == -1
        else:
            long = short = False
        i["long"], i["short"] = long, short
        for name, active in (("long", long), ("short", short)):
            i[name + "_run"] = i[name + "_run"] + 1 if active else 0
            if not active:
                i[name + "_consumed"] = False
                i["retry_" + name] = 0
        i["previous_signal_close"] = previous
        i["previous_close"], s["through"] = close, b["time"]

    def _open(self, key, direction, price, at, distance):
        super()._open(key, direction, price, at, distance)
        a = self.state["accounts"][key]
        if a["quantity"]:
            atr = self.state["indicator"]["atr"]
            a.update(initial_distance=distance, entry_atr=atr if key == "neutral" else round(atr, 10),
                held_bars=0, trail_anchor=None)

    def _close(self, key, price, at, reason):
        a = self.state["accounts"][key]
        if not a["quantity"]:
            return
        q = a["quantity"]
        detail = a.pop("exit_detail", None)
        self.state["last_closed"] = dict(side=1 if q > 0 else -1,
            protective=reason == "stop" or reason == "signal" and detail in ("impulse", "profit_shock"),
            net_pnl=q * (price - a["entry_price"]) - a["entry_fee"] - abs(q) * price * FEE,
            extreme_close=a["extreme"] if a["extreme"] is not None else a["entry_price"])
        super()._close(key, price, at, "stop" if reason == "signal" and detail == "profit_shock" else reason)

    def _signals(self, b):
        s, i, key = self.state, self.state["indicator"], self.key
        raw = i["atr"]
        if raw is None or raw <= 0:
            return
        atr = raw if key == "neutral" else round(raw, 10)
        a, close, hist = s["accounts"][key], b["close"], i["bars"]
        q = a["quantity"]
        if q:
            side = 1 if q > 0 else -1
            a["held_bars"] += 1
            a["extreme"] = close if a["extreme"] is None else max(a["extreme"], close) if q > 0 else min(a["extreme"], close)
            gain = side * (a["extreme"] - a["entry_price"])
            activation = 2 if key in ("momentum", "neutral") else 1 if key == "aroon_v2" else 0
            step = .5 if key == "momentum" else 1 if key in ("aroon_v2", "supertrend") else None
            allowed = step is None or a["trail_anchor"] is None or side * (a["extreme"] - a["trail_anchor"]) > step * atr
            eligible = gain >= activation * a["initial_distance"] if activation else True
            if eligible and allowed:
                multiple = 4 if key in ("momentum", "neutral") else 3
                vol = atr
                if key == "momentum":
                    vol = median(i["atrs"])
                elif key == "donchian":
                    cs = [x[3] for x in hist]
                    path = sum(abs(cs[j] - cs[j-1]) for j in range(len(cs)-20, len(cs))) if len(cs) > 20 else 0
                    er = abs(cs[-1] - cs[-21]) / path if path else 0
                    multiple = 4 if er >= .35 else 3
                    vol = .5 * (a["entry_atr"] + atr)
                structure = 24 if key == "donchian" else 6 if key == "aroon_v2" else 0
                if structure and gain >= 2 * a["initial_distance"] and a["held_bars"] >= structure:
                    candidate = (min(x[2] for x in hist[-structure:]) if side > 0 else max(x[1] for x in hist[-structure:])) - side * .5 * atr
                else:
                    candidate = a["extreme"] - side * multiple * vol
                a["stop"] = max(a["stop"], candidate) if q > 0 else min(a["stop"], candidate)
                a["trail_anchor"] = a["extreme"]
            if key == "supertrend" and i["long" if q > 0 else "short"]:
                line = i["lower"] if i["direction"] == 1 else i["upper"]
                a["stop"] = max(a["stop"], line) if q > 0 else min(a["stop"], line)
            if key == "donchian":
                prior = hist[-61:-1]
                leave = bool(prior) and (close < min(x[2] for x in prior) if q > 0 else close > max(x[1] for x in prior))
            elif key == "momentum":
                leave = len(hist) <= 180 or side * (close - hist[-181][3]) <= 0
            elif key == "neutral":
                leave = i["score"] <= 0 if q > 0 else i["score"] >= 0
            elif key == "aroon_v2":
                leave = i["oscillator"] <= 0 if q > 0 else i["oscillator"] >= 0
            else:
                leave = i["short" if q > 0 else "long"]
            ema = "60" if key == "momentum" else "40" if key == "neutral" else "20" if key == "aroon_v2" else None
            if leave and ema and side * (close - i["emas"][ema]) > 0:
                leave = False
            a["exit_detail"] = None
            if leave:
                a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
            elif key in ("momentum", "neutral") and i["previous_signal_close"] is not None and side * (close - i["previous_signal_close"]) <= -2 * atr:
                a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
                a["exit_detail"] = "impulse"
            elif key == "aroon_v2" and gain >= 2 * a["initial_distance"] and i["previous_signal_close"] is not None and side * (close - i["previous_signal_close"]) <= -atr:
                a["pending"] = dict(kind="exit", effective_from=b["closeTime"])
                a["exit_detail"] = "profit_shock"
            return
        if equity(a, close) <= 0:
            return
        initial = 3 if key in ("donchian", "momentum") else 2.5 if key == "neutral" else 1.75 if key == "aroon_v2" else 2
        ticks = math.ceil(initial * atr / TICK)
        if key == "donchian":
            distance = max(1, ticks) * TICK
            if i["streak"] < 200 or len(hist) < 121 or distance / close > .1:
                return
            prior, ema = hist[-121:-1], round(i["ema"], 10)
            side = 1 if close > max(x[1] for x in prior) + .25 * atr and close > ema else -1 if close < min(x[2] for x in prior) - .25 * atr and close < ema else 0
        else:
            cap = .04 if key == "neutral" else .06
            distance = min(ticks, max(1, math.floor(close * cap / TICK))) * TICK
            ready = 541 if key in ("momentum", "neutral") else 78 if key == "aroon_v2" else 30
            if i["streak"] < ready:
                return
            confirm = 2 if key in ("momentum", "aroon_v2") else 1
            side = 1 if i["long_run"] >= confirm else -1 if i["short_run"] >= confirm else 0
        if not side:
            return
        if key == "aroon_v2":
            volumes = [x[4] for x in hist[-20:]]
            avg = round(sum(volumes) / 20, 10)
            level = max(x[1] for x in hist[-78:]) if side > 0 else min(x[2] for x in hist[-78:])
            if avg <= 0 or round(volumes[-1] / avg, 8) < 1.2 or side * (level - close) > atr:
                return
        if key in ("aroon_v2", "supertrend"):
            name = "long" if side > 0 else "short"
            if i[name + "_consumed"]:
                last = s.get("last_closed")
                buffer = .5 if key == "aroon_v2" else 1
                if not (last and last["protective"] and last["net_pnl"] > 0 and last["side"] == side and i["retry_" + name] < 1 and side * (close - last["extreme_close"]) > buffer * atr):
                    return
                i["retry_" + name] += 1
            i[name + "_consumed"] = True
        a["pending"] = dict(kind="entry", side=side, distance=distance, effective_from=b["closeTime"])

    def _neutral_signals(self, b):
        pass

    def _trend_signals(self, b):
        pass


class SelectedComparison(ForwardComparison):
    def __init__(self, state):
        if state["recipe_version"] not in (FIVE_VERSION, RECIPE_VERSION) or state.get("profiles") != PROFILE_IDS:
            raise ValueError("跟踪中的已确认策略版本不一致")
        self.state, self.fills = deepcopy(state), []
        self.legs = {name: _Leg(s) for name, s in self.state["legs"].items()}
        self._sync()

    @property
    def sleeves(self):
        return tuple(k for k in TRACKED_SLEEVES if k in self.state['accounts'])

    @property
    def strategies(self):
        return tuple(k for k in self.sleeves if k != 'buy_hold')

    def snapshot(self, *, sleeves=TRACKED_SLEEVES):
        rows = super().snapshot(sleeves=sleeves)
        for row in rows:
            if row['id'] == 'ema20_5m':
                row['timeframe'] = '5m'
        return rows

    def mark(self, price, at):
        if not math.isfinite(price) or price <= 0:
            raise ValueError('BTC行情价格无效')
        self.state['price'],self.state['observed_at'] = price,at
        # The 5m account has its own causal clock. A 4h catch-up must not mark
        # yesterday's quotes against its more recent position or protection.
        for key in self.sleeves:
            if key == 'ema20_5m':
                continue
            a = self.state['accounts'][key]
            value = equity(a,price)
            a['peak'] = max(a['peak'],value)
            a['max_drawdown_pct'] = max(a['max_drawdown_pct'],(1-value/a['peak'])*100)

    @classmethod
    def create(cls, *, started_at, price, warmup, initial=INITIAL, sleeves=SLEEVES):
        if tuple(sleeves) != SLEEVES:
            raise ValueError("已确认版本必须同时运行五个策略和买入持有基准")
        base = ForwardComparison.create(started_at=started_at, price=price, warmup=[], initial=initial, sleeves=("buy_hold",))
        s = base.state
        s.update(recipe_version=RECIPE_VERSION, profiles=deepcopy(PROFILE_IDS), legs={}, neutral_curve_version=1)
        for key in STRATEGIES:
            for threshold in ((70, 80, 90) if key == "aroon_v2" else (None,)):
                name = key + ("_" + str(threshold) if threshold else "")
                s["legs"][name] = _Leg.begin(key, threshold, started_at, price, warmup).state
        e = cls(s)
        e.fills = base.fills
        e.mark(price, started_at)
        return e

    def _sync(self):
        for name, leg in self.legs.items():
            self.state["legs"][name] = leg.state
        for key in STRATEGIES:
            legs = [x.state["accounts"][key] for x in self.legs.values() if x.key == key]
            prior = self.state["accounts"].get(key, empty_account())
            a = deepcopy(legs[0])
            for field in ("cash", "quantity", "fees", "realized_pnl"):
                a[field] = sum(x[field] for x in legs) / len(legs)
            a["closed_trades"] = sum(x["closed_trades"] for x in legs)
            active = [x for x in legs if x["quantity"]]
            weight = sum(abs(x["quantity"]) for x in active)
            a["entry_price"] = sum(abs(x["quantity"]) * x["entry_price"] for x in active) / weight if weight else None
            a["stop"] = sum(abs(x["quantity"]) * x["stop"] for x in active) / weight if weight else None
            a["pending"] = next((x["pending"] for x in legs if x["pending"]), None)
            a["peak"], a["max_drawdown_pct"] = prior["peak"], prior["max_drawdown_pct"]
            self.state["accounts"][key] = a
        first = next(iter(self.legs.values())).state
        self.state["through"], self.state["current_open"] = first["through"], first["current_open"]

    def _collect(self):
        pending = []
        for name, leg in self.legs.items():
            for f in leg.fills:
                pending.append((f["time"], f["sequence"], name, f))
            leg.fills.clear()
        for _, _, name, original in sorted(pending):
            key = original["sleeve"]
            weight = 1 / 3 if key == "aroon_v2" else 1
            f = dict(original)
            for field in ("quantity", "fee", "realized_pnl"):
                if f[field] is not None:
                    f[field] *= weight
            a = self.state["accounts"][key]
            delta = f["quantity"] * (1 if f["side"] == "buy" else -1)
            a["cash"] -= delta * f["price"] + f["fee"]
            a["quantity"] += delta
            self.state["next_fill"] += 1
            f.update(sequence=self.state["next_fill"], equity=equity(a, f["price"]))
            self.fills.append(f)
        self._sync()

    def process(self, raw, *, observed_at):
        # Every leg owns the same causal execution clock; a checkpoint can be
        # restored even in the middle of an open candle without repeated fills.
        b, s = validate_bar(raw), self.state
        if s["stopped_at"] is not None or b["closeTime"] <= s["started_at"]:
            return
        if b["closed"] and b["closeTime"] > observed_at:
            raise ValueError("不能处理未来收盘的K线")
        if s["through"] is not None and b["time"] <= s["through"]:
            return
        if s["current_open"] is not None and b["time"] < s["current_open"]:
            return
        for leg in self.legs.values():
            leg.process(raw, observed_at=observed_at)
        self._collect()
        self.mark(raw["close"], max(self.state["observed_at"], observed_at))

    def stop(self, *, at):
        for leg in self.legs.values():
            leg.stop(at=at)
        self._collect()
        if 'ema20_5m' in self.state['accounts']:
            self._close('ema20_5m', self.state['price'], at, 'tracking_stopped')
            self.state['accounts']['ema20_5m']['pending'] = None
        self._close("buy_hold", self.state["price"], at, "tracking_stopped")
        self.state["stopped_at"] = at
        self.mark(self.state["price"], at)


def restore_comparison(state):
    return SelectedComparison(state) if state["recipe_version"] in (FIVE_VERSION, RECIPE_VERSION) else ForwardComparison(state)
