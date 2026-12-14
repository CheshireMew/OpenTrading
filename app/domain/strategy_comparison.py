"""Frozen BTC 4H recipes and a serializable, forward-only paper broker."""
from __future__ import annotations

import math
from copy import deepcopy
from app.domain.comparison_trends import TREND_KEYS, initial_trends, update_trends, trend_recipe
from app.domain import comparison_aroon

STEP = 14_400_000
TICK = .01
FEE = .00045
INITIAL = 100_000.0
SYMBOL = "binance:spot:BTCUSDT"
BASE_SLEEVES = ("donchian", "momentum", "neutral", "aroon_v2", "supertrend", "buy_hold")
SLEEVES = BASE_SLEEVES
STRATEGIES = BASE_SLEEVES[:-1]
NAMES = {"donchian": "唐奇安趋势跟随", "momentum": "时间序列动量组合",
         "neutral": "中性区时间序列动量", "aroon_v2": "Aroon 趋势策略", "supertrend": "超级趋势策略", "buy_hold": "买入持有",
         "ema20_5m": "EMA20通道突破", "structure_1h": "EMA与形态（三项修复版）"}
RECIPE_VERSION = "btc-4h-full-equity-v2"


def validate_bar(bar: dict) -> dict:
    b = {key: bar[key] for key in ("time", "open", "high", "low", "close", "closeTime", "closed")}
    b["volume"] = float(bar.get("volume", 0))
    if not math.isfinite(b["volume"]) or b["volume"] < 0:
        raise ValueError("BTC行情成交量无效")
    if any(not math.isfinite(float(b[k])) or b[k] <= 0 for k in ("open", "high", "low", "close")):
        raise ValueError("BTC行情价格无效")
    if b["time"] % STEP or b["closeTime"] != b["time"] + STEP:
        raise ValueError("策略只接受完整的四小时时间边界")
    if b["high"] < max(b["open"], b["close"], b["low"]) or b["low"] > min(b["open"], b["close"]):
        raise ValueError("BTC行情高低价无效")
    return b


def empty_account(initial: float = INITIAL) -> dict:
    return dict(cash=initial, quantity=0.0, entry_price=None, entry_equity=None, entry_fee=0.0,
                stop=None, extreme=None, pending=None, fees=0.0, closed_trades=0,
                realized_pnl=0.0, peak=initial, max_drawdown_pct=0.0)


def equity(account: dict, price: float) -> float:
    return account["cash"] + account["quantity"] * price


class ForwardComparison:
    """Initial capital is separate per sleeve; history seeds indicators, never trades."""

    def __init__(self, state: dict):
        if state["recipe_version"] != RECIPE_VERSION:
            raise ValueError("跟踪中的策略版本与当前运行版本不一致")
        self.state = deepcopy(state)
        self.fills: list[dict] = []

    @property
    def sleeves(self):
        return tuple(key for key in SLEEVES if key in self.state["accounts"])

    @property
    def strategies(self):
        return tuple(key for key in STRATEGIES if key in self.state["accounts"])

    @property
    def direct_strategies(self):
        return tuple(key for key in self.strategies if key != "aroon_v2" or "aroon_portfolio" not in self.state)

    @classmethod
    def create(cls, *, started_at: int, price: float, warmup: list[dict], initial: float = INITIAL, sleeves=SLEEVES):
        if not math.isfinite(price) or price <= 0 or initial != INITIAL:
            raise ValueError("本次对比固定为每组100,000 USDT，且需要有效的启动价格")
        state = dict(recipe_version=RECIPE_VERSION, started_at=started_at, stopped_at=None,
                     initial=initial, price=price, observed_at=started_at, through=None, current_open=None,
                     next_fill=0, accounts={key: empty_account(initial) for key in sleeves},
                     indicator=dict(bars=[], ema=None, atr=None, tr_sum=0.0, count=0,
                                    previous_close=None, streak=0, long_run=0, short_run=0,
                                    trends=initial_trends()))
        engine = cls(state)
        if "aroon_v2" in sleeves:
            engine.state["aroon_portfolio"] = comparison_aroon.initial_portfolio(started_at, price)
        for raw in sorted(warmup, key=lambda b: b["time"]):
            b = validate_bar(raw)
            if not b["closed"] or b["closeTime"] > started_at:
                raise ValueError("指标准备数据包含未收盘或启动之后的K线")
            engine._indicator(b)
        if "buy_hold" in engine.sleeves:
            engine._open("buy_hold", 1, price, started_at, distance=None)
        engine.mark(price, started_at)
        return engine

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

    def _record(self, key: str, delta: float, price: float, at: int, kind: str, reason: str, pnl=None):
        s, a = self.state, self.state["accounts"][key]
        fee = abs(delta) * price * FEE
        a["cash"] -= delta * price + fee
        a["quantity"] += delta
        a["fees"] += fee
        s["next_fill"] += 1
        self.fills.append(dict(sequence=s["next_fill"], sleeve=key, time=at, side="buy" if delta > 0 else "sell",
                               kind=kind, price=price, quantity=abs(delta), fee=fee,
                               reason=reason, realized_pnl=pnl, equity=equity(a, price)))
        return fee

    def _open(self, key: str, direction: int, price: float, at: int, distance: float | None):
        a = self.state["accounts"][key]
        capital = equity(a, price)
        if a["quantity"] or capital <= 0:
            return
        a["entry_price"], a["entry_equity"] = price, capital
        a["entry_fee"] = self._record(key, direction * capital / price, price, at, "entry", "entry")
        a["stop"] = price - direction * distance if distance is not None else None
        a["extreme"] = None

    def _close(self, key: str, price: float, at: int, reason: str):
        if key == "aroon_v2" and "aroon_portfolio" in self.state:
            comparison_aroon.close(self, price, at, reason)
            return
        a = self.state["accounts"][key]
        if not a["quantity"]:
            return
        qty = a["quantity"]
        pnl = qty * (price - a["entry_price"]) - a["entry_fee"] - abs(qty) * price * FEE
        self._record(key, -qty, price, at, "exit", reason, pnl)
        a.update(quantity=0.0, entry_price=None, entry_equity=None, entry_fee=0.0, stop=None, extreme=None)
        a["closed_trades"] += 1
        a["realized_pnl"] += pnl

    def mark(self, price: float, at: int):
        if not math.isfinite(price) or price <= 0:
            raise ValueError("BTC行情价格无效")
        self.state["price"], self.state["observed_at"] = price, at
        for key in self.sleeves:
            a = self.state["accounts"][key]
            value = equity(a, price)
            a["peak"] = max(a["peak"], value)
            a["max_drawdown_pct"] = max(a["max_drawdown_pct"], (1 - value / a["peak"]) * 100)

    def process(self, raw: dict, *, observed_at: int):
        s = self.state
        b = validate_bar(raw)
        if s["stopped_at"] is not None or b["closeTime"] <= s["started_at"]:
            return
        if b["closed"] and b["closeTime"] > observed_at:
            raise ValueError("不能处理未来收盘的K线")
        if s["through"] is not None and b["time"] <= s["through"]:
            return
        if s["current_open"] is not None and b["time"] < s["current_open"]:
            return
        new_bar = s["current_open"] != b["time"]
        if new_bar:
            s["current_open"] = b["time"]
            for key in self.direct_strategies:
                a = s["accounts"][key]
                qty, stop = a["quantity"], self.order_stop(a)
                if qty and stop is not None and (b["open"] <= stop if qty > 0 else b["open"] >= stop):
                    self._close(key, b["open"], b["time"], "stop")
                pending, a["pending"] = a["pending"], None
                if pending and b["time"] >= pending["effective_from"]:
                    if pending["kind"] == "exit":
                        self._close(key, b["open"], b["time"], "signal")
                    else:
                        self._open(key, pending["side"], b["open"], b["time"], pending["distance"])
        # Stops placed at the preceding close cannot use that preceding bar's range.
        for key in self.direct_strategies:
            a = s["accounts"][key]
            qty, stop = a["quantity"], self.order_stop(a)
            if qty and stop is not None and (b["low"] <= stop if qty > 0 else b["high"] >= stop):
                self._close(key, stop, max(b["time"], min(observed_at, b["closeTime"] - 1)), "stop")
        if "aroon_portfolio" in s:
            comparison_aroon.process(self, b, observed_at)
        if b["closed"]:
            self._indicator(b)
            self._signals(b)
            self._neutral_signals(b)
            self._trend_signals(b)
        self.mark(b["close"], max(s["observed_at"], observed_at))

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

    def order_stop(self, account: dict):
        stop, qty = account["stop"], account["quantity"]
        if stop is None or not qty:
            return None
        return (math.floor(stop / TICK) if qty > 0 else math.ceil(stop / TICK)) * TICK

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

    def snapshot(self, *, sleeves=SLEEVES) -> list[dict]:
        return [dict(id=key, name=NAMES[key], equity=equity(a, price),
                     return_pct=(equity(a, price) / self.state["initial"] - 1) * 100,
                     max_drawdown_pct=a["max_drawdown_pct"], fees=a["fees"],
                     realized_pnl=a["realized_pnl"], closed_trades=a["closed_trades"],
                     quantity=a["quantity"], position="long" if a["quantity"] > 0 else "short" if a["quantity"] < 0 else "flat",
                     entry_price=a["entry_price"], stop=self.order_stop(a),
                     pending=a["pending"]["kind"] if a["pending"] else None, timeframe="4h")
                for key in sleeves if key in self.sleeves
                for a in [self.state["accounts"][key]] for price in [self.state["price"]]]

    def stop(self, *, at: int):
        for key in self.sleeves:
            self._close(key, self.state["price"], at, "tracking_stopped")
            self.state["accounts"][key]["pending"] = None
        self.state["stopped_at"] = at
        self.mark(self.state["price"], at)
