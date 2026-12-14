"""BTC hourly three-fix profile. Indices are confirmation-time indices, never backdated."""
KEY = "structure_1h"
NOTIONAL = 10_000.
WARMUP = 1000


def initial():
    return dict(n=0, bars=[], low={}, high={}, held=None, waiting=None, flip=None)


def _touch(b, d):
    e = b["ema"][0]
    return d * (b["o"] - e) <= 0 and (
        min(b["o"], b["c"]) <= e <= max(b["o"], b["c"]) or
        b["l"] <= e <= b["h"] and (b["h"] - e if d == 1 else e - b["l"]) >= .1*b["atr"])


def _leg(bars, d, ago):
    if ago < 5:
        return None
    edge, turn = ("l", "h") if d == 1 else ("h", "l")
    z, w = d*bars[-1-ago][edge], d*bars[-3][edge]
    peak = body = wick = -1e30
    mid = None
    for j in range(ago-1, 2, -1):
        b = bars[-1-j]
        if d*b[edge] < min(z, w):
            return None
        body = max(body, d*b["o"], d*b["c"])
        v = d*b[turn]
        wick = max(wick, v)
        if v > max(peak, d*bars[-2-j][turn], d*bars[-j][turn]):
            peak, mid = v, j
    depth = peak - max(z, w)
    if mid is None or depth <= 0 or depth < bars[-1]["atr"]:
        return None
    for j in range(ago-1, 2, -1):
        if j != mid and d*bars[-1-j][edge] < (z if j > mid else w):
            return None
    return mid, d*body, d*wick, depth


def _detect(s, bars, i, d, prior_guard):
    b, prev, right = bars[-1], bars[-2], bars[-3]
    c, atr = b["c"], b["atr"]
    edge = "l" if d == 1 else "h"
    pt = right[edge]
    turn = all(d*pt < d*bars[k][edge] for k in (-4, -2, -1))
    pivot = turn and d*pt < d*bars[-5][edge]
    strong = False
    if pivot:
        s["pivot"] = pt
        strong = (len(bars) >= 27 and all(d*pt < d*q[edge] for q in bars[-27:-3])
                  and d*(sum(q[edge] for q in bars[-15:-3])/12 - pt) >= right["atr"])
    if "key" in s and (i-s["key"][0] > 48 or d*(c-s["key"][1]) > 0):
        s.pop("key")
    pair = strict = None
    if turn and "anchor" in s and i-s["anchor"] <= 50:
        ago = i-s["anchor"]
        lbar = bars[-1-ago]
        left = lbar[edge]
        leg = _leg(bars, d, ago)
        if leg:
            mid, neck, wick, depth = leg
            if strong and d*(pt-left) < 0 and d*(c-wick) <= 0:
                s["key"] = [i-2, wick]
            if ago <= 48 and d*(pt-right["ema"][0]) <= 0 and abs(pt-left) <= depth:
                pair = dict(a=s["anchor"], b=i-2, mid=i-mid, neck=neck,
                            guard=d*min(d*pt, d*left), right=pt, left=left)
                if d == 1 or pt >= max(right["ema"]) and left >= max(lbar["ema"]):
                    strict = pair
    if strong:
        s["anchor"] = i-2

    def expired(p):
        return i-p["a"] > 48 or d*(b[edge]-p["right"]) < 0

    if s.get("live") and expired(s["live"]):
        s["live"] = None
    reverse = broken = None
    for name, fresh in (("entry", strict), ("exit", pair)):
        p = fresh or s.get(name)
        s[name] = None
        if not p or expired(p):
            continue
        if _touch(b, d) or fresh and _touch(prev, d):
            if name == "entry":
                s["live"] = p
            elif p["a"] > s.get("notified", -1):
                s["notified"], reverse = p["a"], p
        elif d*(c-b["ema"][0]) <= 0 and (not fresh or d*(prev["c"]-prev["ema"][0]) <= 0):
            s[name] = p
    p = s.get("live")
    if p and d*(c-p["neck"]) > 0:
        if d*(prev["c"]-p["neck"]) <= 0:
            broken = p
        s["live"] = None

    # Test yesterday's confirmed zone before a new pivot can replace it.
    zone = None
    side = -d
    if "outer" in s:
        line = s["outer"]
        if i-s["zone_left"] > 240:
            s.pop("outer")
        elif side*(c-line) > 0:
            if (side*(prev["c"]-line) <= 0 and side*(c-b["ema"][0]) > 0
                    and prior_guard is not None and side*(c-prior_guard) > 0):
                zone = dict(side=side, line=line, stop=prior_guard, inner=s["inner"],
                            unit=atr, right=s["zone_right"])
            s.pop("outer")
    if "seed" in s:
        s["far"] = max(s["far"], side*c)
        if i-s["seed"] > 240:
            s.pop("seed")
    if strong and side*(pt-c) >= atr:
        if "seed" in s and (side == 1 or i-2-s["seed"] >= 24):
            bound = max(side*s["seed_px"], side*pt)
            if abs(s["seed_px"]-pt) <= atr and s["far"] <= bound:
                s.update(zone_left=s["seed"], zone_right=i-2, outer=side*bound,
                         inner=side*min(side*s["seed_px"], side*pt))
        s.update(seed=i-2, seed_px=pt, far=max(side*q["c"] for q in bars[-3:]))
    return broken, reverse, zone


def _exit_line(s, p, d, i, bars):
    line = p["neck"]
    if "key" in s:
        gap = d*(s["key"][1]-line)
        if gap > 0:
            height = d*(line-(p["left"]+p["right"])/2)
            end = len(bars)-1-(i-p["a"])
            span = max(d*b["h" if d == 1 else "l"] for b in bars[end-120:end])-d*p["left"]
            if not (p["b"]-p["a"] >= 6 and span > 0 and height >= .25*span and gap <= height):
                atr = bars[-1]["atr"]
                return line+d*.25*atr if .25*atr < gap <= .5*atr else s["key"][1]
    return line


def hourly(state, candle, active):
    """Return (side, stop) for a close fill, (0, reason) for exit, or None."""
    o, h, l, c = candle
    bars = state["bars"]
    i = state["n"]
    state["n"] += 1
    if bars:
        old = bars[-1]
        tr = max(h-l, abs(h-old["c"]), abs(l-old["c"]))
        atr = old["atr"]+(tr-old["atr"])/min(i+1, 14)
        ema = [e+(c-e)*2/k for e, k in zip(old["ema"], (21, 51, 101, 201))]
    else:
        ema, atr = [c]*4, h-l
    bars.append(dict(o=o, h=h, l=l, c=c, ema=ema, atr=atr))
    if len(bars) > 172:
        bars.pop(0)
    if i < 4:
        return
    lo, hi = state["low"], state["high"]
    guard = lo.get("pivot")
    w, wr, sell = _detect(lo, bars, i, 1, hi.get("pivot"))
    m, mr, buy = _detect(hi, bars, i, -1, guard)
    if not active or i < WARMUP:
        return
    up = w and w["a"] > lo.get("spent", -1)
    down = m and m["a"] > hi.get("spent", -1)
    if up:
        lo["spent"] = i
    if down:
        hi["spent"] = i
    held = state["held"]
    if held:
        d = held["side"]
        extreme = h if d == 1 else l
        reason = None
        if "inner" in held and d*(c-held["inner"]) <= -.25*held["unit"]:
            reason = "zone_failure"
        else:
            flip = state["flip"]
            if flip and d*(extreme-flip[1]) > 0:
                state["flip"] = None
            rev = mr if d == 1 else wr
            if (not state["flip"] and rev and rev["a"] >= held["fill"]
                    and d*(extreme-rev["guard"]) <= 0):
                state["flip"] = [_exit_line(hi if d == 1 else lo, rev, -d, i, bars), rev["guard"]]
            if state["flip"] and d*(c-state["flip"][0]) < 0:
                reason = "opposite_pattern"
        if reason:
            state.update(held=None, flip=None)
            return 0, reason
        return

    def shared(s, p):
        return (p and "last" in s and s["last"] >= 0 and s["last"] == s.get("spent")
                and p["a"] == s["last_right"] and s["last"] < p["mid"] < p["b"]
                and p["neck"] != s["last_line"])

    def plan(p, d):
        return dict(side=d, line=p["neck"], stop=p["guard"], right=p["b"])

    chosen = None
    reuse = None
    if up and c > ema[0]:
        chosen = plan(w, 1)
    elif not up and down and c < ema[0]:
        chosen = plan(m, -1)
    elif sell or buy:
        chosen = sell or buy
    elif shared(lo, w) and c > ema[0]:
        chosen, reuse = plan(w, 1), lo
    elif shared(hi, m) and c < ema[0]:
        chosen, reuse = plan(m, -1), hi
    waiting = state["waiting"]
    state["waiting"] = None
    passed = False
    if waiting:
        d = waiting["side"]
        if (d*((l if d == 1 else h)-waiting["stop"]) > 0 and d*(c-waiting["line"]) > 0
                and d*(c-(max(ema) if d == 1 else min(ema))) > 0):
            chosen, passed = waiting, True
    if chosen and not passed:
        if reuse is not None:
            reuse["spent"] = i
        if max(ema)-min(ema) <= atr and max(abs(a-b) for a,b in zip(ema, bars[-7]["ema"])) <= .5*atr:
            d = chosen["side"]
            if d*(c-chosen["line"]) > 0 and d*(c-(max(ema) if d == 1 else min(ema))) > 0:
                state["waiting"] = chosen
            return
    if chosen:
        d = chosen["side"]
        if chosen["stop"] > 0 and d*(c-chosen["stop"]) > 0:
            chosen["fill"] = i
            state["held"] = chosen
            (lo if d == 1 else hi).update(last=-1 if "inner" in chosen else i,
                                          last_right=chosen["right"], last_line=chosen["line"])
            return d, chosen["stop"]
