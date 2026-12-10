"""Observable arithmetic, without a price forecast or position-owner inference."""
from __future__ import annotations

import math

HOUR = 3_600_000


def number(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (ValueError, TypeError, OverflowError):
        return None


def change(current, previous):
    return (current / previous - 1) * 100 if current is not None and previous is not None and previous > 0 else None


def hourly_candles(rows, end):
    result = {}
    for row in rows:
        start, close_time = number(row.get("open_time")), number(row.get("close_time"))
        if start is None or close_time is None or int(start) % HOUR or int(close_time) != int(start) + HOUR - 1:
            continue
        boundary = int(start) + HOUR
        if boundary > end:
            continue
        close, volume, buy = number(row.get("close")), number(row.get("quote_volume")), number(row.get("taker_buy_quote_volume"))
        if close is None or close <= 0:
            continue
        delta = 2 * buy - volume if volume is not None and buy is not None and 0 <= buy <= volume else None
        valid = volume is not None and buy is not None and 0 <= buy <= volume
        base_volume, base_buy = number(row.get("volume")), number(row.get("taker_buy_base_volume"))
        ratio = base_buy / (base_volume - base_buy) if base_volume is not None and base_buy is not None and 0 <= base_buy < base_volume else None
        result[boundary] = {"price": close, "volume": volume if volume is not None and volume >= 0 else None,
                            "delta": delta, "buy": buy if valid else None, "sell": volume - buy if valid else None, "taker_ratio": ratio}
    return result


def full_values(points, key, start, end):
    values = [points.get(at, {}).get(key) for at in range(start + HOUR, end + 1, HOUR)]
    return values if values and all(value is not None for value in values) else None


def growth_sample(points, key, end, hours):
    start = end - hours * HOUR
    if points.get(start, {}).get(key) is None or full_values(points, key, start, end) is None:
        return None
    return change(points[end][key], points[start][key])


def percentile(value, samples):
    if value is None or len(samples) < 30:
        return None
    tied = [math.isclose(sample, value, rel_tol=1e-10, abs_tol=1e-10) for sample in samples]
    return 100 * (sum(sample < value and not tie for sample, tie in zip(samples, tied)) + 0.5 * sum(tied)) / len(samples)


def calculate_derivatives(*, raw, end, hours, base, quote):
    spot = hourly_candles(raw.get("spot", []), end)
    perp = hourly_candles(raw.get("perp", []), end)
    points = {}
    for key, candles in (("spot", spot), ("perp", perp)):
        for at, item in candles.items():
            point = points.setdefault(at, {"time": at})
            point.update({f"{key}_{field}": value for field, value in item.items()})
    for row in raw.get("oi", []):
        at = number(row.get("timestamp"))
        if at is None or int(at) % HOUR or at > end:
            continue
        point = points.setdefault(int(at), {"time": int(at)})
        for key, source in (("oi", "sum_open_interest"), ("oi_notional", "sum_open_interest_value")):
            value = number(row.get(source))
            point[key] = value if value is not None and value >= 0 else None
    for row in raw.get("premium", []):
        at, value = number(row.get("open_time")), number(row.get("close"))
        if at is not None and int(at) % HOUR == 0 and at + HOUR <= end and value is not None:
            points.setdefault(int(at) + HOUR, {"time": int(at) + HOUR})["premium_pct"] = value * 100
    index = hourly_candles(raw.get("index", []), end)
    for key in ("global_ratio", "top_accounts", "top_positions", "taker_ratio", "basis"):
        for row in raw.get(key, []):
            at = number(row.get("timestamp"))
            if at is not None and key == "taker_ratio":
                # REST flow timestamps are interval opens. Vision's five-minute
                # ratio cannot be substituted for a one-hour observation.
                at += HOUR
            if at is None or int(at) % HOUR or at > end:
                continue
            point = points.setdefault(int(at), {"time": int(at)})
            if key == "basis":
                rate = number(row.get("basis_rate"))
                point["official_basis_pct"] = rate * 100 if rate is not None else None
            else:
                point[key] = number(row.get("buy_sell_ratio" if key == "taker_ratio" else "long_short_ratio"))
    if points:
        for at in range(min(points), end + 1, HOUR):
            points.setdefault(at, {"time": at})
    ordered = sorted(points)
    start = end - hours * HOUR
    # CVD starts at zero immediately before the first displayed source bar.
    # A missing direction field or hour breaks that segment; never bridge a gap.
    for key in ("spot", "perp"):
        total, last = 0.0, None
        for at in ordered:
            point, delta = points[at], points[at].get(f"{key}_delta")
            if at <= start:
                if at == start and delta is not None:
                    point[f"{key}_cvd"] = 0.0
                continue
            if delta is None:
                total, last = 0.0, None
                continue
            if last is None or at - last != HOUR:
                total = 0.0
            total += delta
            point[f"{key}_cvd"] = total
            last = at
    for point in points.values():
        spot_price, perp_price = point.get("spot_price"), point.get("perp_price")
        point["basis_pct"] = change(perp_price, spot_price)
        point["index_basis_pct"] = change(perp_price, index.get(point["time"], {}).get("price"))
    funding_map = {}
    for row in raw.get("funding", []):
        at, rate = number(row.get("timestamp")), number(row.get("rate"))
        if at is not None and at <= end and rate is not None:
            funding_map[int(at)] = rate * 100
    intervals = {int(row["timestamp"]): number(row.get("interval_hours")) for row in raw.get("funding", []) if number(row.get("timestamp")) is not None}
    funding = [{"time": at, "rate_pct": funding_map[at], "interval_hours": intervals.get(at)} for at in sorted(funding_map)]
    metrics = []
    for key, unit in (("perp_price", quote), ("spot_price", quote), ("oi", base), ("oi_notional", quote)):
        value = points.get(end, {}).get(key)
        growth = growth_sample(points, key, end, hours)
        # Only windows wholly preceding the observation window enter the baseline.
        samples = [sample for at in ordered if at <= start
                   if (sample := growth_sample(points, key, at, hours)) is not None]
        metrics.append({"id": key, "value": value, "unit": unit, "change_pct": growth,
                        "percentile": percentile(growth, samples), "samples": len(samples), "complete": growth is not None})
    for key in ("spot_volume", "perp_volume", "spot_delta", "perp_delta", "spot_buy", "spot_sell", "perp_buy", "perp_sell"):
        values = full_values(points, key, start, end)
        metrics.append({"id": key, "value": sum(values) if values is not None else None, "unit": quote, "complete": values is not None})
    for key in ("premium_pct", "basis_pct", "index_basis_pct", "official_basis_pct", "global_ratio", "top_accounts", "top_positions", "taker_ratio", "perp_taker_ratio"):
        value = points.get(end, {}).get(key)
        metrics.append({"id": key, "value": value, "unit": "%" if key.endswith("pct") else "ratio", "complete": value is not None})
    # Settlement observations are discrete: no synthetic hourly funding bars.
    latest = funding[-1] if funding else None
    funding_fresh = latest is not None and 0 <= end - latest["time"] <= 8 * HOUR
    metrics.append({"id": "funding_pct", "value": latest["rate_pct"] if latest else None, "unit": "%", "complete": funding_fresh})
    return {"points": [points[at] for at in ordered], "funding": funding, "metrics": metrics}
