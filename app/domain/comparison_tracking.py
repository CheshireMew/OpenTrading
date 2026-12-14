"""Versioned selected strategy portfolios and execution clocks."""

from __future__ import annotations
import math
from app.domain.comparison_valuation import mark_account
from copy import deepcopy
from app.domain.strategy_comparison import ForwardComparison, INITIAL, SLEEVES, STRATEGIES, empty_account, equity, validate_bar
from app.domain.comparison_leg import ComparisonLeg, TRACKED_SLEEVES


FIVE_VERSION = "btc-4h-confirmed-five-20261209"
RECIPE_VERSION = "btc-confirmed-six-20261209"
TRACKING_VERSION = "btc-confirmed-six-20261214"
LEGACY_AROON_PROFILE = "aroon_defensive_profitable_retry05_r1_ema20_4h"
AROON_THRESHOLD = 82
PROFILE_IDS = dict(
    donchian="donchian_structure24_blend_4h",
    momentum="momentum_median10_step05_4h",
    neutral="neutral_defensive_4h",
    aroon_v2="aroon82_full_equity_defensive_profitable_retry05_r1_ema20_4h",
    supertrend="supertrend_profitable_retry_4h",
)
TRACKING_PROFILES = dict(
    PROFILE_IDS,
    donchian="donchian_no_trail_4h",
    momentum="momentum_no_trail_4h",
    neutral="neutral_no_trail_4h",
    aroon_v2="aroon82_full_equity_atr_only_retry05_r1_ema20_4h",
)


class SelectedComparison(ForwardComparison):
    def __init__(self, state):
        version = state["recipe_version"]
        tracking = version == TRACKING_VERSION
        if version not in (FIVE_VERSION, RECIPE_VERSION, TRACKING_VERSION) or state.get("profiles") != (
            TRACKING_PROFILES if tracking else PROFILE_IDS
        ):
            raise ValueError("跟踪中的已确认策略版本不一致")
        self.state, self.fills = deepcopy(state), []
        self.legs = {name: ComparisonLeg(s) for name, s in self.state["legs"].items()}
        for leg in self.legs.values():
            leg.tracking_exits = tracking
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
            row['observed_at'] = self.state['observed_at']
            if row['id'] == 'ema20_5m':
                row['timeframe'] = '5m'
                clock = self.state.get('ema20_5m')
                if clock and self.state['stopped_at'] is None:
                    row['observed_at'] = clock['observed_at']
                    row['equity'] = equity(self.state['accounts']['ema20_5m'], clock['price'])
                    row['return_pct'] = (row['equity'] / self.state['initial'] - 1) * 100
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
            mark_account(a, price)

    @classmethod
    def create(cls, *, started_at, price, warmup, initial=INITIAL, sleeves=SLEEVES, tracking=False):
        if tuple(sleeves) != SLEEVES:
            raise ValueError("已确认版本必须同时运行五个策略和买入持有基准")
        base = ForwardComparison.create(started_at=started_at, price=price, warmup=[], initial=initial, sleeves=("buy_hold",))
        s = base.state
        s.update(recipe_version=TRACKING_VERSION if tracking else RECIPE_VERSION,
                 profiles=deepcopy(TRACKING_PROFILES if tracking else PROFILE_IDS), legs={}, neutral_curve_version=1)
        for key in STRATEGIES:
            for threshold in ((AROON_THRESHOLD,) if key == "aroon_v2" else (None,)):
                name = key + ("_" + str(threshold) if threshold else "")
                s["legs"][name] = ComparisonLeg.begin(key, threshold, started_at, price, warmup).state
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
            weight = 1 / sum(leg.key == key for leg in self.legs.values())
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
            leg.mark(self.state["price"], at)
            leg.stop(at=at)
        self._collect()
        if 'ema20_5m' in self.state['accounts']:
            self._close('ema20_5m', self.state['price'], at, 'tracking_stopped')
            self.state['accounts']['ema20_5m']['pending'] = None
        self._close("buy_hold", self.state["price"], at, "tracking_stopped")
        self.state["stopped_at"] = at
        self.mark(self.state["price"], at)
