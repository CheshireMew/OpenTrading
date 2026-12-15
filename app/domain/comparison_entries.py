"""Entry checks for the five updated paper strategies. All times are minute indices."""
from math import ceil, floor

from app.domain.comparison_clocks import MINUTE, DAY, channel_cross

EMA = "ema20_5m"
PATTERN = "structure_1h"


def defer(clock, key, minute, side, distance):
    """Keep the original confirmation bar and risk inputs until the wait resolves."""
    rows = clock["channel"]["recent"]
    price, atr = rows[-1][3], rows[-1][5]
    if 100 * atr / price < .5:
        return False
    edge = max(r[1] for r in rows[-5:]) if side > 0 else min(r[2] for r in rows[-5:])
    clock["delays"][key] = dict(
        due=minute + 5, side=side, distance=distance, edge=edge, price=price,
        atr=clock["atr"], stop=stop_price(price, side, distance) if key == "donchian" else None,
    )
    return True


def stop_price(price, side, distance):
    return (floor if side > 0 else ceil)((price - side * distance) / .01) * .01


def check_wait(clock, key, minute):
    """Return a confirmed ticket, or remove a failed one immediately."""
    waits = clock["delays"]
    order = waits[key]
    rows = clock["channel"]["recent"]
    d = order["side"]
    bad, close = rows[-1][2 if d > 0 else 1], rows[-1][3]
    failed = (d * (bad - order["stop"]) <= 0 if key == "donchian"
              else d * (order["price"] - bad) / order["price"] >= .0125)
    if failed or channel_cross(rows) == -d:
        del waits[key]
    elif minute == order["due"]:
        del waits[key]
        if key == PATTERN or d * (close - order["edge"]) <= 0:
            return order


def momentum_signal(clock):
    d = clock["entry"]
    state = clock["momentum"]
    if not d or d == clock["block"]:
        state.pop("wait", None)
        return
    last = state.get("last")
    close = clock["close"]
    if state.get("wait") != clock["vote_start"]:
        if (last and last["side"] == d and not last["protected"]
                and 100 * clock["atr"] / close >= 2):
            # 241 completed closes span the full four hours including both endpoints.
            if any(d * (p - last["reference"]) <= 0 for p in clock["closes"]) or (
                    d * (clock["prior_close"] - last["reference"]) <= 0):
                clock["block"] = d
                return
            state["wait"] = clock["vote_start"]
    if "wait" in state:
        if d * (close - last["extreme"]) <= 0:
            return
        del state["wait"]
    distance = min(ceil(3 * clock["atr"] / .01), max(1, floor(.045 * close / .01))) * .01
    return d, distance


def momentum_open(clock, side, at):
    state = clock["momentum"]
    last = state.get("last")
    state["protect_until"] = (at + 30 * DAY * MINUTE
                              if last and last["hard"] and last["side"] == -side else 0)
    state["protected"] = False


def momentum_bar(clock, account, t, high, low):
    """Only surviving completed minutes can move the stop for the next minute."""
    side = 1 if account["quantity"] > 0 else -1
    price = account["entry_price"]
    extreme = max(account["extreme"], high) if side > 0 else min(account["extreme"], low)
    account["extreme"] = extreme
    state = clock["momentum"]
    if t < state["protect_until"] and side * (extreme - price) >= .1 * price:
        level = price + side * .01 * price
        account["stop"] = (floor if side > 0 else ceil)(level * 100) * .01
        state["protected"] = True
        state["protect_until"] = 0


def momentum_close(clock, account, side, price, reason):
    state = clock["momentum"]
    # Freeze references at the close before the exit, excluding the exit minute's range.
    fast, medium, slow = clock["refs"]
    barrier = max(medium, min(fast, slow)) if side > 0 else min(medium, max(fast, slow))
    protected = (reason == "stop" and state["protected"] and
                 side * (price - stop_price(account["entry_price"], side, account["initial_distance"])) > 0)
    state["last"] = dict(side=side, reference=barrier, protected=protected,
                         hard=reason == "stop" and not protected,
                         extreme=(max if side > 0 else min)(price, account["extreme"]))
    if reason == "stop":
        clock["block"] = side
