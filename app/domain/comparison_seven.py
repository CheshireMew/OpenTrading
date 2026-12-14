"""Versioned paper execution. One shared spot minute, seven separate accounts."""
from copy import deepcopy
import math

from app.domain import comparison_clocks as clocks, comparison_structure as structure
from app.domain.comparison_clocks import MINUTE as M, DAY, MOMENTUM_DAYS
from app.domain.comparison_leg import ComparisonLeg, TRACKED_SLEEVES
from app.domain.strategy_comparison import ForwardComparison, empty_account, equity, INITIAL, FEE

FIXED_VERSION = "btc-seven-rolling-20261214"
VERSION = "btc-seven-rolling-20261215"
PROFILES = dict(donchian="20d_10d_event_4h_both_dynamic",
                momentum="15_30_90_ema60_4h_3h_fresh_3atr45_dynamic",
                neutral="neutral_no_trail_no_impulse",
                aroon_v2="aroon82_no_trail_no_shock_dynamic",
                supertrend="supertrend_momentum_exit_veto_dynamic",
                ema20_5m="event_phase_atr_stop125_cooldown",
                structure_1h="three_fix_full_equity")
FIXED_PROFILES = dict(PROFILES, structure_1h="three_fix_fixed_10000")
DYNAMIC = {"donchian", "momentum", "aroon_v2", "supertrend"}
EMA = "ema20_5m"
PATTERN = structure.KEY
KEYS = (*TRACKED_SLEEVES[:-1], PATTERN, "buy_hold")
WARM_MINUTES = 1500*240


def initial(key, version=VERSION):
    return 10_000. if key == PATTERN and version == FIXED_VERSION else INITIAL


def _price(ep, side, dist):
    return (math.floor if side > 0 else math.ceil)((ep-side*dist)/.01)*.01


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
            r.update(initial_equity=initial(k), return_pct=100*(r["equity"]/initial(k)-1),
                     timeframe={EMA:"5m", PATTERN:"1h"}.get(k,"4h"))
            if k == "supertrend":
                r["name"] = "超级趋势＋动量退出"
        return rows

    def order_stop(self, account):
        return account["stop"] if account["quantity"] else None

    def _enter(self, k, d, px, at, distance):
        a = self.state["accounts"][k]
        capital = equity(a, px)
        if a["quantity"] or capital <= 0:
            return
        size = capital
        if k in DYNAMIC:
            s = self.state["clocks"]
            size *= size_fraction(s["close"], s["atr"], px, d)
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
        if key == "momentum" and reason == "stop":
            s["block"] = d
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

    def _confirmed(self, row, refs, active):
        t, o, h, low, c, v = row
        s = self.state
        clocks.update(s["clocks"], t//M, o,h,low,c, refs)
        s["through"] = t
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
        if key == "momentum" and not d and s["entry"] and s["entry"] != s["block"]:
            return s["entry"], min(math.ceil(3*s["atr"]/.01),max(1,math.floor(.045*s["close"]/.01)))*.01
        if key == "donchian":
            return clocks.donchian(s, m, d)
        if key == EMA:
            return clocks.channel(s["channel"], m, a, d)

    def process_minute(self, row, refs, *, closed=True, observed_at=None):
        s = self.state
        t, o, h, low, c, _ = row
        if t <= s["through"]:
            return
        check_bar(row, s["through"]+M)
        at = t+M-1 if closed else observed_at
        if at is None or not t <= at < t+M or at < s["observed_at"]:
            raise ValueError("分钟行情观察时刻无效")
        if closed and (not refs or len(refs)!=3 or not all(math.isfinite(p) and p>0 for p in refs)):
            raise ValueError("分钟动量历史参考价不完整")
        fresh = s["current_open"] != t
        s["current_open"] = t
        if t >= s["started_at"]:
            for k in PROFILES:
                a = s["accounts"][k]
                eps = 1e-12 if k == EMA else 0.
                if fresh:
                    side = (a["quantity"]>0)-(a["quantity"]<0)
                    event = self._decision(k, a, t//M, side)
                    if side and side*(o-a["stop"]) <= eps*max(o, a["stop"]):
                        self._close(k,o,t,"stop")
                    elif event:
                        if event[0]:
                            self._enter(k,event[0],o,t,event[1])
                        else:
                            self._close(k,o,t,"signal")
                if a["quantity"]:
                    stop = a["stop"]
                    long = a["quantity"] > 0
                    if (low <= stop*(1+eps) if long else h >= stop*(1-eps)):
                        self._close(k, stop, at, "stop")
                    elif k == EMA:
                        a["extreme"] = max(a["extreme"],h) if long else min(a["extreme"],low)
        if closed:
            self._confirmed(row, refs, True)
        self.mark(c, at)
