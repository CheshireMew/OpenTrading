"""Versioned paper execution. One shared spot minute, seven separate accounts."""
from copy import deepcopy
import math

from app.domain import comparison_clocks as clocks, comparison_structure as structure
from app.domain import comparison_entries as entries
from app.domain.comparison_entries import stop_price as _price
from app.domain.comparison_clocks import MINUTE as M, DAY, MOMENTUM_DAYS
from app.domain.comparison_leg import ComparisonLeg, TRACKED_SLEEVES
from app.domain.strategy_comparison import ForwardComparison, empty_account, equity, INITIAL, FEE

FIXED_VERSION = "btc-seven-rolling-20261214"
PREVIOUS_VERSION = "btc-seven-rolling-20261215"
VERSION = "btc-seven-entries-20261215"
PREVIOUS_PROFILES = dict(donchian="20d_10d_event_4h_both_dynamic",
                momentum="15_30_90_ema60_4h_3h_fresh_3atr45_dynamic",
                neutral="neutral_no_trail_no_impulse",
                aroon_v2="aroon82_no_trail_no_shock_dynamic",
                supertrend="supertrend_momentum_exit_veto_dynamic",
                ema20_5m="event_phase_atr_stop125_cooldown",
                structure_1h="three_fix_full_equity")
FIXED_PROFILES = dict(PREVIOUS_PROFILES, structure_1h="three_fix_fixed_10000")
PROFILES = dict(PREVIOUS_PROFILES,
                donchian="20d_10d_event_4h_both_dynamic_wait5_native",
                momentum="15_30_90_ema60_4h_3h_fresh_3atr45_dynamic_reentry_flip10_lock1",
                neutral="neutral_no_trail_no_impulse_range_defer",
                ema20_5m="event_phase_atr_stop125_cooldown_wait5_no_chase",
                structure_1h="three_fix_full_equity_wait5")
DYNAMIC = {"donchian", "momentum", "aroon_v2", "supertrend"}
EMA = "ema20_5m"
PATTERN = structure.KEY
KEYS = (*TRACKED_SLEEVES[:-1], PATTERN, "buy_hold")
WARM_MINUTES = 1500*240


def initial(key, version=VERSION):
    return 10_000. if key == PATTERN and version == FIXED_VERSION else INITIAL


def size_fraction(close, atr, ep, side):
    raw = math.ceil(3*atr/.01)
    limited = min(raw, max(1, math.floor(.06*close/.01)))
    if limited == raw:
        return 1.
    def loss(steps):
        p = _price(ep, side, steps*.01)
        return abs(ep-p)+FEE*(ep+p)
    return min(1., loss(limited)/loss(raw))


def check_bar(row, expected):
    t, o, h, low, c, v = row
    if (t != expected or t%M or not all(math.isfinite(x) and x > 0 for x in (o,h,low,c))
            or low > min(o,c) or h < max(o,c) or not math.isfinite(v) or v < 0):
        raise ValueError(f"BTC 分钟行情缺失或无效，预期 {expected}，收到 {t}")


class SevenComparison(ForwardComparison):
    sleeves = KEYS

    def __init__(self, state):
        if state["recipe_version"] != VERSION or state["profiles"] != PROFILES:
            raise ValueError("策略跟踪检查点版本不匹配")
        self.state = deepcopy(state)
        self.fills = []
        self.legs = {}
        for key, item in self.state["legs"].items():
            leg = ComparisonLeg(item)
            leg.tracking_exits = True
            leg.signal_exit_only = True
            leg.state["accounts"][key] = self.state["accounts"][key]
            self.state["legs"][key] = leg.state
            self.legs[key] = leg

    @classmethod
    def seed(cls, started_at, price, warmup):
        if len(warmup) < 92*DAY or warmup[0][0]%(240*M) or warmup[-1][0]+M != started_at//M*M:
            raise ValueError("BTC 分钟预热区间不完整")
        legs = {k:ComparisonLeg.begin(k, 82 if k=="aroon_v2" else None, started_at, price, []).state
                for k in ("neutral","aroon_v2","supertrend")}
        state = dict(recipe_version=VERSION, profiles=PROFILES.copy(), initial=INITIAL,
                     started_at=started_at, price=price, observed_at=started_at, stopped_at=None,
                     accounts={key:empty_account(initial(key)) for key in KEYS}, next_fill=0,
                     through=warmup[0][0]-M, current_open=None, neutral_curve_version=1,
                     clocks=clocks.initial(), legs=legs, structure=structure.initial(), agg={},
                     first_hour=((started_at+60*M-1)//(60*M))*60*M, st_started=False)
        engine = cls(state)
        for idx, row in enumerate(warmup):
            check_bar(row, engine.state["through"]+M)
            refs = [warmup[idx-d*DAY][4] for d in MOMENTUM_DAYS] if idx >= 90*DAY else None
            engine._confirmed(row, refs, False)
        engine._open("buy_hold", 1, price, started_at, distance=None)
        engine.mark(price, started_at)
        return engine

    def snapshot(self, *, sleeves=KEYS):
        rows = super().snapshot(sleeves=sleeves)
        for r in rows:
            k = r["id"]
            if k in self.state["clocks"]["delays"] or (
                    k == "momentum" and "wait" in self.state["clocks"]["momentum"]):
                r["pending"] = "entry"
            r.update(initial_equity=initial(k), return_pct=100*(r["equity"]/initial(k)-1),
                     timeframe={EMA:"5m", PATTERN:"1h"}.get(k,"4h"))
            if k == "supertrend":
                r["name"] = "超级趋势＋动量退出"
        return rows

    def equities(self, sleeves=KEYS):
        """Value the shared quote without building the account display models."""
        price = self.state["price"]
        accounts = self.state["accounts"]
        return {key: equity(accounts[key], price) for key in sleeves if key in accounts}

    def order_stop(self, account):
        return account["stop"] if account["quantity"] else None

    def _enter(self, k, d, px, at, distance, ticket=None):
        a = self.state["accounts"][k]
        capital = equity(a, px)
        if a["quantity"] or capital <= 0:
            return
        size = capital
        if k in DYNAMIC:
            s = self.state["clocks"]
            size *= (size_fraction(ticket["price"], ticket["atr"], px, d) if ticket
                     else size_fraction(s["close"], s["atr"], px, d))
            if k == "momentum":
                entries.momentum_open(s, d, at)
        if k in (PATTERN, EMA):
            size /= 1+FEE
            stop = distance if k == PATTERN else px*(1-d*.0125)
        else:
            stop = _price(px, d, distance)
        a.update(entry_price=px, entry_equity=capital, stop=stop, extreme=px, initial_distance=distance,
                 held_bars=0, trail_anchor=None)
        a["entry_fee"] = self._record(k, d*size/px, px, at, "entry", "entry")

    def _close(self, key, price, at, reason):
        a = self.state["accounts"][key]
        if not a["quantity"]:
            return
        d = 1 if a["quantity"] > 0 else -1
        s = self.state["clocks"]
        if key == "momentum":
            entries.momentum_close(s, a, d, price, reason)
        elif key == PATTERN:
            self.state["structure"].update(held=None, waiting=None, flip=None)
        elif key == EMA:
            band = s["channel"]
            if d*(price-a["entry_price"])-FEE*(price+a["entry_price"]) < 0:
                m = at//M
                band["allow"] = m+5-(m-band["entry"])%5+120
            band["run"] = 0
        super()._close(key, price, at, reason)

    def _four(self, b, active):
        for key, leg in self.legs.items():
            old_direction = leg.state["indicator"]["direction"]
            leg._indicator(b)
            if not active:
                continue
            a = self.state["accounts"][key]
            if key == "supertrend":
                i = leg.state["indicator"]
                d = i["direction"]
                fresh = not self.state["st_started"] or d != old_direction
                self.state["st_started"] = True
                if fresh and not a["quantity"] and self.state["clocks"]["leave"] != -d:
                    dist = min(math.ceil(2*round(i["atr"],10)/.01),max(1,math.floor(b["close"]*.06/.01)))*.01
                    a["pending"] = dict(kind="entry", side=d, distance=dist)
            else:
                leg._signals(b)
                if (key == "neutral" and a["pending"] and a["pending"]["kind"] == "entry"
                        and b["high"] - b["low"] >= a["pending"]["distance"]):
                    a["pending"] = None

    def _pattern_wait(self, minute, price):
        s = self.state
        clock = s["clocks"]
        ticket = entries.check_wait(clock, PATTERN, minute)
        if ticket:
            self._enter(PATTERN, ticket["side"], price, minute*M-1, ticket["distance"])
        elif PATTERN not in clock["delays"]:
            pattern = s["structure"]
            pattern.update(held=None, waiting=None, flip=None)
            pattern["low"]["last"] = pattern["high"]["last"] = -1

    def _confirmed(self, row, refs, active):
        t, o, h, low, c, v = row
        s = self.state
        clocks.update(s["clocks"], t//M, o,h,low,c, refs)
        s["through"] = t
        if PATTERN in s["clocks"]["delays"]:
            self._pattern_wait(t//M+1, c)
        for length in (60, 240):
            width = length*M
            if length == 60 and t < s["first_hour"]-structure.WARMUP*width:
                continue
            key = str(length)
            if t%width == 0:
                s["agg"][key] = dict(time=t, open=o, high=h, low=low, close=c, volume=v,
                                     closeTime=t+width, closed=True)
            else:
                b = s["agg"][key]
                b.update(high=max(h,b["high"]), low=min(low,b["low"]), close=c, volume=b["volume"]+v)
            if (t+M)%width:
                continue
            b = s["agg"][key]
            if length == 240:
                self._four(b, active)
            else:
                event = structure.hourly(s["structure"], (b["open"],b["high"],b["low"],c), active)
                if event:
                    d, detail = event
                    if d:
                        if not entries.defer(s["clocks"], PATTERN, t//M+1, d, detail):
                            self._enter(PATTERN,d,c,t+M-1,detail)
                    else:
                        self._close(PATTERN,c,t+M-1,detail)

    def _decision(self, key, a, m, d):
        s = self.state["clocks"]
        pending, a["pending"] = a["pending"], None
        if pending:
            return (0, None) if pending["kind"] == "exit" else (pending["side"],pending["distance"])
        if key in ("momentum","supertrend") and d and s["leave"] == -d:
            return 0, None
        if key == "momentum" and not d:
            return entries.momentum_signal(s)
        if key == "donchian":
            return clocks.donchian(s, m, d)
        if key == EMA:
            return clocks.channel(s["channel"], m, a, d)

    def _open_minute(self, key, account, t, price, eps):
        s = self.state["clocks"]
        m = t//M
        if key in (EMA, "donchian") and key in s["delays"]:
            order = entries.check_wait(s, key, m)
            if order:
                if key == EMA:
                    s["channel"].update(entry=m, run=0)
                self._enter(key, order["side"], price, t, order["distance"], order)
                return
            if key in s["delays"]:
                return
        side = (account["quantity"] > 0) - (account["quantity"] < 0)
        event = self._decision(key, account, m, side)
        if (key == "momentum" and side and event and not event[0]
                and s["momentum"]["protected"]
                and side * (price - _price(account["entry_price"], side, account["initial_distance"])) > 0):
            # A scheduled exit at the open already closes the protected position.
            self._close(key, price, t, "signal")
        elif side and side * (price - account["stop"]) <= eps * max(price, account["stop"]):
            self._close(key, price, t, "stop")
        elif event:
            direction, distance = event
            if not direction:
                self._close(key, price, t, "signal")
            elif key not in (EMA, "donchian") or not entries.defer(s, key, m, direction, distance):
                self._enter(key, direction, price, t, distance)

    def stop(self, *, at):
        if self.state["stopped_at"] is not None:
            return
        super().stop(at=at)
        clock = self.state["clocks"]
        clock["delays"].clear()
        clock["momentum"].pop("wait", None)
        self.state["structure"].update(held=None, waiting=None, flip=None)

    def process_minute(self, row, refs, *, closed=True, observed_at=None):
        s = self.state
        if s["stopped_at"] is not None:
            return
        t, o, h, low, c, _ = row
        if t <= s["through"]:
            return
        check_bar(row, s["through"]+M)
        # A historical row without an observation clock is already finalized.
        # The last millisecond is the execution stamp, not the confirmation clock.
        if closed and observed_at is not None and not observed_at >= t + M:
            raise ValueError("不能提前确认未收盘的 BTC 分钟行情")
        at = t+M-1 if closed else observed_at
        if at is None or not t <= at < t+M or at < s["observed_at"]:
            raise ValueError("分钟行情观察时刻无效")
        if closed and (not refs or len(refs)!=3 or not all(math.isfinite(p) and p>0 for p in refs)):
            raise ValueError("分钟动量历史参考价不完整")
        fresh = s["current_open"] != t
        s["current_open"] = t
        if t >= s["started_at"]:
            accounts = s["accounts"]
            # Emit all open fills before any stop inferred from the minute range.
            # This also preserves the sequence when we checkpoint after the open.
            if fresh:
                for k in PROFILES:
                    a = accounts[k]
                    if a["quantity"] or a["pending"] or k in ("donchian", "momentum", EMA):
                        self._open_minute(k, a, t, o, 1e-12 if k == EMA else 0.)
            for k in PROFILES:
                a = accounts[k]
                if a["quantity"]:
                    eps = 1e-12 if k == EMA else 0.
                    stop = a["stop"]
                    long = a["quantity"] > 0
                    if (low <= stop*(1+eps) if long else h >= stop*(1-eps)):
                        self._close(k, stop, at, "stop")
                    elif k == EMA:
                        a["extreme"] = max(a["extreme"],h) if long else min(a["extreme"],low)
                    elif k == "momentum" and closed:
                        entries.momentum_bar(s["clocks"], a, t, h, low)
        if closed:
            self._confirmed(row, refs, True)
        self.mark(c, at)
