"""Read a frozen backtest artifact; never access or start the forward ledger."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from functools import lru_cache
from operator import itemgetter
import gzip
import json
from pathlib import Path

from app.domain.comparison_seven import KEYS, PROFILES, VERSION, initial
from app.domain.curve_sampling import sample_curve

HISTORY_PATH = Path(__file__).resolve().parents[2] / "strategies/history/btc_seven_1m.json.gz"


@lru_cache(maxsize=1)
def _read(path: str, mtime_ns: int):
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        result = json.load(stream)
    if (result["recipe_version"] != VERSION or result["profiles"] != PROFILES
            or result["timeframe"] != "1m"
            or tuple(a["id"] for a in result["accounts"]) != KEYS
            or any(a["initial_equity"] != initial(a["id"]) for a in result["accounts"])):
        raise ValueError("历史回测版本需要更新")
    # Older snapshots could record an intraminute stop before another sleeve's
    # open. Normalize the in-memory history only, never the forward ledger.
    fills = result["fills"]
    fills.sort(key=itemgetter("time", "sequence"))
    for sequence, fill in enumerate(fills, 1):
        fill["sequence"] = sequence
    result["supplement_fills"] = [f for f in fills if f.get("supplement_exchange")]
    return result


@lru_cache(maxsize=32)
def _sample(path, mtime_ns, left, right, limit):
    return tuple(sample_curve(_read(path, mtime_ns)["points"][left:right], limit))


def comparison_history(since: int | None = None, *, until: int | None = None, path: Path = HISTORY_PATH, limit: int = 1800):
    version = path.stat().st_mtime_ns
    data = _read(str(path), version)
    points = data["points"]
    timestamp = itemgetter("time")
    left = bisect_left(points, since, key=timestamp) if since is not None else 0
    right = bisect_right(points, until, key=timestamp) if until is not None else len(points)
    sampled = (points[left:right] if right - left <= limit
               else list(_sample(str(path), version, left, right, limit)))
    return {**{key: value for key, value in data.items() if key not in {"points", "fills"}},
            "points": sampled, "fills": list(reversed(data["fills"][-30:]))}
