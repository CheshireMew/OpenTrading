"""Forward-only EMA20 5m signals, executed on observed 1m price paths."""
from __future__ import annotations

import math

KEY = "ema20_5m"
STEP = 300_000
MINUTE = 60_000
VERSION = "ema20-cross-retest-momentum-v1"


class Ema20Forward:
    def __init__(self, broker):
        self.broker = broker
        self.state = broker.state[KEY]
        if self.state["version"] != VERSION:
            raise ValueError("EMA20跟踪规则版本不一致")

    @property
    def account(self):
        return self.broker.state["accounts"][KEY]

    @classmethod
    def attach(cls, broker, *, started_at, price, warmup):
        from app.domain.strategy_comparison import empty_account

        if KEY in broker.state:
            return cls(broker)
        broker.state["accounts"][KEY] = empty_account(broker.state["initial"])
        broker.state[KEY] = dict(version=VERSION, started_at=started_at, observed_at=started_at,
            price=price, minute=None, bar=None, last5=None, history=[], ema=None, ema_sum=0.0,
            ema_count=0, atr=None, atr_sum=0.0, atr_count=0, cross_pending=0,
            long_retest=False, short_retest=False, previous_near=False, trigger=None,
            frozen_buffer=None)
        engine = cls(broker)
        for bar in sorted(warmup, key=lambda row: row["time"]):
            if not bar["closed"] or bar["closeTime"] > started_at:
                raise ValueError("EMA20预热数据含未收盘或未来K线")
            engine._close5(bar, trade=False)
        if engine.state["ema"] is None or engine.state["atr"] is None:
            raise ValueError("EMA20连续五分钟预热行情不足")
        engine.state["trigger"] = None
        return engine

    def _mark(self, price, at):
        a, s = self.account, self.state
        s["price"], s["observed_at"] = price, max(s["observed_at"], at)
        value = a["cash"] + a["quantity"] * price
        a["peak"] = max(a["peak"], value)
        a["max_drawdown_pct"] = max(a["max_drawdown_pct"], (1 - value / a["peak"]) * 100)

    def _close5(self, bar, *, trade):
        s, a = self.state, self.account
        previous = s["history"][-1] if s["history"] else None
        consecutive = previous is None or bar["time"] == previous[0] + STEP
        if not consecutive:
            if a["quantity"]:
                raise ValueError("EMA20持仓期间五分钟行情不连续")
            s.update(history=[], ema=None, ema_sum=0.0, ema_count=0, atr=None, atr_sum=0.0,
                atr_count=0, cross_pending=0, long_retest=False, short_retest=False,
                previous_near=False, trigger=None)
            previous = None
        old_ema = s["ema"]
        if s["ema_count"] < 20:
            s["ema_sum"] += bar["close"]
            s["ema_count"] += 1
            if s["ema_count"] == 20:
                s["ema"] = s["ema_sum"] / 20
        else:
            s["ema"] = bar["close"] * (2 / 21) + s["ema"] * (19 / 21)
        if previous is not None:
            tr = max(bar["high"] - bar["low"], abs(bar["high"] - previous[4]), abs(bar["low"] - previous[4]))
            if s["atr_count"] < 14:
                s["atr_sum"] += tr
                s["atr_count"] += 1
                if s["atr_count"] == 14:
                    s["atr"] = s["atr_sum"] / 14
            else:
                s["atr"] = (s["atr"] * 13 + tr) / 14
        s["history"] = (s["history"] + [[bar[k] for k in ("time", "open", "high", "low", "close")]])[-7:]
        s["last5"] = bar["time"]
        if old_ema is None or s["ema"] is None or s["atr"] is None or s["atr"] <= 0 or previous is None:
            return
        ema, atr = s["ema"], s["atr"]
        side = 1 if a["quantity"] > 0 else -1 if a["quantity"] < 0 else 0
        direction = 1 if bar["close"] > ema else -1 if bar["close"] < ema else 0
        old_direction = 1 if previous[4] > old_ema else -1 if previous[4] < old_ema else 0
        near = bar["low"] <= ema + .25 * atr and bar["high"] >= ema - .25 * atr
        if consecutive and direction and direction != old_direction:
            s["cross_pending"] = direction
        if direction == 1:
            s["short_retest"] = False
        elif direction == -1:
            s["long_retest"] = False
        if s["cross_pending"] and direction and direction != s["cross_pending"]:
            s["cross_pending"] = 0
        if s["trigger"] and direction and direction != s["trigger"]["side"]:
            s["trigger"] = None
        if near and not s["previous_near"] and consecutive:
            s["trigger"] = None
            if old_direction == 1:
                s["long_retest"] = True
            elif old_direction == -1:
                s["short_retest"] = True
        body = abs(bar["close"] - bar["open"])
        long_body = body > 0 and max(bar["open"], bar["close"]) - ema >= .6 * body
        short_body = body > 0 and ema - min(bar["open"], bar["close"]) >= .6 * body
        signal = 0
        if consecutive and s["cross_pending"] and direction == s["cross_pending"] and (long_body if direction == 1 else short_body):
            signal, s["cross_pending"] = direction, 0
        elif consecutive and s["long_retest"] and direction == 1 and long_body and bar["close"] > previous[2]:
            signal = 1
        elif consecutive and s["short_retest"] and direction == -1 and short_body and bar["close"] < previous[3]:
            signal = -1
        if signal == 1:
            s["long_retest"] = False
        elif signal == -1:
            s["short_retest"] = False
        s["previous_near"] = near
        if trade:
            if side and signal == -side:
                self.broker._close(KEY, bar["close"], bar["closeTime"], "signal")
                side = 0
            if signal:
                s["trigger"] = None
                if side == 0:
                    self._trigger(signal, bar, atr)
            if not signal and s["trigger"] is None:
                candidate = s["cross_pending"] if consecutive and s["cross_pending"] and direction == s["cross_pending"] else (
                    1 if consecutive and s["long_retest"] and direction == 1 and bar["close"] > previous[4] else
                    -1 if consecutive and s["short_retest"] and direction == -1 and bar["close"] < previous[4] else 0)
                if candidate and side != candidate:
                    self._trigger(candidate, bar, atr)
        history = s["history"]
        travelled = sum(abs(history[j][4] - history[j - 1][4]) for j in range(1, len(history))) if len(history) == 7 else 0
        efficiency = abs(bar["close"] - history[0][4]) / travelled if travelled else 0
        advance = side * (bar["close"] - history[0][4]) / atr if side and len(history) == 7 else 0
        if trade and side:
            strong = advance >= 1 and efficiency >= .6
            chosen = history[-3:] if strong else history[-1:]
            stop = min(row[3] for row in chosen) - s["frozen_buffer"] if side == 1 else max(row[2] for row in chosen) + s["frozen_buffer"]
            if side * (stop - a["stop"]) > 0:
                a["stop"] = stop

    def _trigger(self, side, bar, atr):
        self.state["trigger"] = dict(side=side, price=bar["high"] + .01 if side == 1 else bar["low"] - .01,
            stop=bar["low"] - .1 * atr if side == 1 else bar["high"] + .1 * atr,
            initial_buffer=.1 * atr, trail_buffer=.1 * atr, source=bar["time"])

    def _event(self, kind, price, at):
        s, a = self.state, self.account
        trigger = s["trigger"]
        side = 1 if a["quantity"] > 0 else -1 if a["quantity"] < 0 else 0
        opening = trigger["side"] if kind == "entry" and side != trigger["side"] else 0
        if side and (kind == "stop" or opening):
            self.broker._close(KEY, price, at, "stop" if kind == "stop" else "signal")
        if opening:
            bar = s["bar"]
            stop = min(trigger["stop"], bar["seen_low"] - trigger["initial_buffer"]) if opening == 1 else max(trigger["stop"], bar["seen_high"] + trigger["initial_buffer"])
            self.broker._open(KEY, opening, price, at, distance=opening * (price - stop))
            s["frozen_buffer"] = trigger["trail_buffer"]
        if kind == "entry":
            direction = trigger["side"]
            if s["cross_pending"] == direction:
                s["cross_pending"] = 0
            s["long_retest" if direction == 1 else "short_retest"] = False
            s["trigger"] = None
        return bool(opening and a["quantity"])

    def _walk(self, bar, *, at, previous):
        s, a = self.state, self.account
        current = s["bar"]
        def seen(price):
            current["seen_low"] = min(current["seen_low"], price)
            current["seen_high"] = max(current["seen_high"], price)
        price = previous["close"] if previous else bar["open"]
        seen(price)
        if previous is None:
            if a["quantity"] and (bar["open"] <= a["stop"] if a["quantity"] > 0 else bar["open"] >= a["stop"]):
                self._event("stop", bar["open"], at)
            trigger = s["trigger"]
            if trigger and trigger["source"] < current["time"] and trigger["side"] * (bar["open"] - trigger["price"]) >= 0:
                self._event("entry", bar["open"], at)
        low = bar["low"] if previous is None or bar["low"] < previous["low"] else None
        high = bar["high"] if previous is None or bar["high"] > previous["high"] else None
        side = 1 if a["quantity"] > 0 else -1 if a["quantity"] < 0 else 0
        trigger = s["trigger"]
        direction = side or (trigger["side"] if trigger else 1)
        targets = [low, high, bar["close"]] if direction == 1 else [high, low, bar["close"]]
        if not side and trigger and trigger["source"] < current["time"] and (bar["high"] >= trigger["price"] if direction == 1 else bar["low"] <= trigger["price"]):
            targets.insert(0, trigger["price"])
        targets = [value for value in targets if value is not None]
        events = 0
        while targets:
            target = targets.pop(0)
            while True:
                up, event, fill = target >= price, None, None
                trigger = s["trigger"]
                if trigger and trigger["source"] < current["time"]:
                    level = trigger["price"]
                    if level == price or (trigger["side"] == 1 and up and price <= level <= target) or (trigger["side"] == -1 and not up and target <= level <= price):
                        event, fill = "entry", level
                if a["quantity"]:
                    stop = a["stop"]
                    touched = stop == price or (a["quantity"] > 0 and not up and target <= stop <= price) or (a["quantity"] < 0 and up and price <= stop <= target)
                    if touched and (event is None or abs(stop - price) < abs(fill - price)):
                        event, fill = "stop", stop
                if event is None:
                    price = target
                    seen(price)
                    break
                price = fill
                seen(price)
                entered = self._event(event, fill, at)
                events += 1
                if events >= 32:
                    raise ValueError("EMA20分钟内事件数量异常")
                if entered:
                    adverse = bar["low"] if a["quantity"] > 0 else bar["high"]
                    if adverse != price:
                        targets.insert(0, target)
                        target = adverse
        seen(bar["low"])
        seen(bar["high"])

    def process(self, bar, *, observed_at):
        s = self.state
        if any(not math.isfinite(bar[k]) or bar[k] <= 0 for k in ("open", "high", "low", "close")):
            raise ValueError("EMA20一分钟价格无效")
        if bar["time"] % MINUTE or bar["closeTime"] != bar["time"] + MINUTE:
            raise ValueError("EMA20只接受一分钟行情")
        if bar["closed"] and bar["closeTime"] > observed_at:
            raise ValueError("EMA20不能读取未来分钟")
        old = s["minute"]
        if old and bar["time"] < old["time"]:
            return
        if old and bar["time"] == old["time"] and old["closed"]:
            return
        if old and bar["time"] > old["time"] and (not old["closed"] or bar["time"] != old["time"] + MINUTE):
            raise ValueError("EMA20缺少连续完整的一分钟行情，等待补齐")
        bucket = bar["time"] // STEP * STEP
        if s["last5"] is not None and bucket <= s["last5"]:
            return
        if s["bar"] is None or s["bar"]["time"] != bucket:
            s["bar"] = dict(time=bucket, closeTime=bucket + STEP, open=bar["open"], high=bar["high"], low=bar["low"], close=bar["close"],
                count=0, seen_low=bar["open"], seen_high=bar["open"])
        current = s["bar"]
        current.update(high=max(current["high"], bar["high"]), low=min(current["low"], bar["low"]), close=bar["close"])
        if observed_at >= s["started_at"]:
            self._walk(bar, at=max(s["started_at"], bar["closeTime"] if bar["closed"] else observed_at), previous=old if old and old["time"] == bar["time"] else None)
        s["minute"] = {key: bar[key] for key in ("time", "high", "low", "close", "closed")}
        if bar["closed"]:
            current["count"] += 1
            if bar["closeTime"] == current["closeTime"]:
                if current["count"] != 5:
                    raise ValueError("EMA20五分钟信号缺少完整的一分钟数据")
                self._close5(current, trade=current["closeTime"] >= s["started_at"])
        self._mark(bar["close"], bar["closeTime"] if bar["closed"] else observed_at)
