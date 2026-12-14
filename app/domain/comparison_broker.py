"""Checkpoint, fill accounting and execution shared by comparison recipes."""

from __future__ import annotations
import math
from copy import deepcopy
from app.domain.comparison_valuation import equity, mark_account
from app.domain.comparison_trends import initial_trends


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
         "ema20_5m": "EMA20通道突破", "structure_1h": "技术分析"}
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


def exit_profit(account: dict, price: float) -> float:
    quantity = account["quantity"]
    return quantity * (price - account["entry_price"]) - account["entry_fee"] - abs(quantity) * price * FEE


class ComparisonBroker:
    """Initial capital is separate per sleeve; history seeds indicators, never trades."""

    portfolio = None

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
        return tuple(key for key in self.strategies if self.portfolio is None or key != self.portfolio.KEY or "aroon_portfolio" not in self.state)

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
        if cls.portfolio is not None and cls.portfolio.KEY in sleeves:
            engine.state["aroon_portfolio"] = cls.portfolio.initial_portfolio(started_at, price)
        for raw in sorted(warmup, key=lambda b: b["time"]):
            b = validate_bar(raw)
            if not b["closed"] or b["closeTime"] > started_at:
                raise ValueError("指标准备数据包含未收盘或启动之后的K线")
            engine._indicator(b)
        if "buy_hold" in engine.sleeves:
            engine._open("buy_hold", 1, price, started_at, distance=None)
        engine.mark(price, started_at)
        return engine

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
        if self.portfolio is not None and key == self.portfolio.KEY and "aroon_portfolio" in self.state:
            self.portfolio.close(self, price, at, reason)
            return
        a = self.state["accounts"][key]
        if not a["quantity"]:
            return
        qty = a["quantity"]
        pnl = exit_profit(a, price)
        self._record(key, -qty, price, at, "exit", reason, pnl)
        a.update(quantity=0.0, entry_price=None, entry_equity=None, entry_fee=0.0, stop=None, extreme=None)
        a["closed_trades"] += 1
        a["realized_pnl"] += pnl

    def mark(self, price: float, at: int):
        if not math.isfinite(price) or price <= 0:
            raise ValueError("BTC行情价格无效")
        self.state["price"], self.state["observed_at"] = price, at
        for key in self.sleeves:
            mark_account(self.state["accounts"][key], price)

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
        if self.portfolio is not None and "aroon_portfolio" in s:
            self.portfolio.process(self, b, observed_at)
        if b["closed"]:
            self._indicator(b)
            self._signals(b)
            self._neutral_signals(b)
            self._trend_signals(b)
        self.mark(b["close"], max(s["observed_at"], observed_at))

    def order_stop(self, account: dict):
        stop, qty = account["stop"], account["quantity"]
        if stop is None or not qty:
            return None
        return (math.floor(stop / TICK) if qty > 0 else math.ceil(stop / TICK)) * TICK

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
