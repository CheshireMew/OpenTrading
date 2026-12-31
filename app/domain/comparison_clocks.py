"""Incremental minute clocks for the selected rolling BTC signals."""
from math import ceil

MINUTE = 60_000
DAY = 1440
MOMENTUM_DAYS = (15, 30, 90)
EMA60 = 1 - (59/61)**(1/240)
EMA200 = 1 - (199/201)**(1/240)
ATR20 = 1 - (19/20)**(1/240)
EMA50 = 1 - (49/51)**(1/60)


def initial():
    return dict(count=0, windows={str(k): [[], []] for k in (240, 10*DAY, 20*DAY)},
                phase_atr=[0.]*240, closes=[0.]*240, vote=0, direction=0, block=0,
                entry=0, leave=0, don={}, momentum={}, delays={}, channel=dict(
                    recent=[], mid=[0.]*5, atr=[0.]*5, span=[0.]*5, total=[0.]*5,
                    widths=[0.]*240, allow=0, run=0, waiting=0))


def _channel(s, m, n, o, h, minute_low, c):
    rows = s["recent"]
    s["hour"] = s.get("hour", c) + EMA50*(c-s.get("hour", c))
    rows.append([o, h, minute_low, c, 0., 0., False])
    if len(rows) > 10:
        rows.pop(0)
    if n < 5:
        return
    j, ix = m%5, m%240
    # These five completed minutes are the same window for every phase.
    high = max(rows[-5][1], rows[-4][1], rows[-3][1], rows[-2][1], h)
    low = min(rows[-5][2], rows[-4][2], rows[-3][2], rows[-2][2], minute_low)
    mid = (high+low)/2
    width = high-low
    k = n//5
    if k == 1:
        s["mid"][j], s["span"][j] = mid, width
    else:
        s["mid"][j] += 2/21*(mid-s["mid"][j])
        s["span"][j] += 2/56*(width-s["span"][j])
        tr = max(high, rows[-6][3])-min(low, rows[-6][3])
        if k <= 15:
            s["atr"][j] += tr
            if k == 15:
                s["atr"][j] /= 14
        else:
            s["atr"][j] = (13*s["atr"][j]+tr)/14
    rows[-1][4:] = [s["mid"][j], s["atr"][j], s["span"][j] >= s["total"][j]/48]
    s["total"][j] += s["span"][j]-s["widths"][ix]
    s["widths"][ix] = s["span"][j]


def _range(queues, start, m, high, low):
    for q, v, d in ((queues[0], high, 1), (queues[1], low, -1)):
        while q and q[0][0] < start:
            q.pop(0)
        while q and d*(v-q[-1][1]) >= 0:
            q.pop()
        q.append([m, v])
    return queues[0][0][1], queues[1][0][1]


def update(s, m, o, h, minute_low, c, refs):
    """Consume one confirmed minute. References end exactly 15, 30 and 90 days earlier."""
    s["count"] += 1
    n = s["count"]
    _channel(s["channel"], m, n, o, h, minute_low, c)
    s["ema"] = s.get("ema", c) + EMA60*(c-s.get("ema", c))
    for width, field in ((10*DAY, "exit_range"), (20*DAY, "entry_range")):
        q = s["windows"][str(width)]
        if n > width:
            s[field] = [q[0][0][1], q[1][0][1]]
        _range(q, m-width+1, m, h, minute_low)
    high, low = _range(s["windows"]["240"], m-239, m, h, minute_low)
    ix = m%240
    prev, s["closes"][ix] = s["closes"][ix], c
    s["prior_close"] = prev
    if n >= 240:
        tr = high-low if n <= 240 else max(high, prev)-min(low, prev)
        if n < 480:
            s["phase_atr"][ix] = high-low
        elif n < 21*240:
            s["phase_atr"][ix] += tr
            if n >= 20*240:
                s["phase_atr"][ix] /= 20
        else:
            s["phase_atr"][ix] += (tr-s["phase_atr"][ix])/20
        s["atr"] = s["phase_atr"][ix]
        s["don_atr"] = s.get("don_atr", tr) + ATR20*(tr-s.get("don_atr", tr))
        s["don_ema"] = s.get("don_ema", c) + EMA200*(c-s.get("don_ema", c))
    if refs:
        s["refs"] = list(refs)
        fast, middle, slow = refs
        medium = (c > middle) - (c < middle)
        vote = medium if medium * (c - fast) > 0 or medium * (c - slow) > 0 else 0
        direction = medium if medium*(c-s["ema"]) > 0 else 0
        if s["vote"] != vote:
            s.update(vote=vote, vote_start=m)
        if s["direction"] != direction:
            s.update(direction=direction, exit_start=m)
        s["entry"] = vote if vote and m-s["vote_start"] >= 240 else 0
        s["leave"] = direction if direction and m-s["exit_start"] >= 180 else 0
        if vote != s["block"]:
            s["block"] = 0
    s["close"] = c


def donchian(s, m, side):
    """Arm the first breach and recheck its frozen price exactly four hours later."""
    state = s["don"]
    c, atr = s["close"], s["don_atr"]
    if not side:
        state.pop("exit", None)
        if state.get("entry") and m-state["entry"][0] == 240:
            _, d, line = state.pop("entry")
            if d*(c-line) > .25*atr and d*(c-s["don_ema"]) > 0:
                distance = max(1, ceil(3*round(atr, 10)/.01))*.01
                if distance/c <= .1:
                    return d, distance
                return
        if not state.get("entry"):
            hi, lo = s["entry_range"]
            if c > hi or c < lo:
                state["entry"] = [m, 1, hi] if c > hi else [m, -1, lo]
    else:
        if state.get("exit") and m-state["exit"][0] == 240:
            _, line = state.pop("exit")
            if side*(c-line) < 0:
                return 0, None
        line = s["exit_range"][int(side > 0)]
        if "exit" not in state and side*(c-line) < 0:
            state["exit"] = [m, line]


def channel_cross(rows):
    c, mid, atr = rows[-1][3:6]
    pc, pm, pa = rows[-2][3:6]
    return 1 if pc <= pm+4*pa and c > mid+4*atr else (
        -1 if pc >= pm-4*pa and c < mid-4*atr else 0)


def channel(s, m, account, side):
    """Signal for open m, based exclusively on the minute ending at that boundary."""
    rows = s["recent"]
    _, _, _, c, mid, atr, wide = rows[-1]
    raw = channel_cross(rows)
    if s["waiting"] and (m-s["origin"] > 10 or raw == -s["waiting"]):
        s["waiting"] = 0
    if raw and side != raw and not s["waiting"] and raw*(c-mid) <= 7*atr:
        edge = max(rows[-5][0], c) if raw == 1 else min(rows[-5][0], c)
        s.update(waiting=raw, origin=m, edge=edge)
    d = s["waiting"]
    if d and not side and m-s["origin"] in (5, 10):
        body = (max if d > 0 else min)(rows[-10][0], rows[-6][3])
        if (d*(c-s["edge"]) > 0 and 4*atr < d*(c-mid) <= 7*atr and wide
                and d*(c-s["hour"]) > 0 and d*(c-body) >= .1*atr):
            s["waiting"] = 0
            if m >= s["allow"]:
                s.update(entry=m, run=0)
                return d, None
    if side and (m-s["entry"])%5 == 0:
        s["run"] = s["run"]+1 if side*(c-mid) < -4*atr else 0
        ep = account["entry_price"]
        gain = max(0., side*(account["extreme"]-ep))
        if gain >= ep*.03 or abs(gain-ep*.03) <= max(gain, ep*.03)*1e-12:
            candidate = ep+side*gain*(1-.85)
            if side*(candidate-account["stop"]) > 0:
                account["stop"] = candidate
        if s["run"] >= 2:
            return 0, None
