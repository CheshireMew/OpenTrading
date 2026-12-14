"""Read a frozen backtest artifact; never access or start the forward ledger."""
from __future__ import annotations

from functools import lru_cache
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
    return result


def comparison_history(since: int | None = None, *, until: int | None = None, path: Path = HISTORY_PATH, limit: int = 1800):
    data = _read(str(path), path.stat().st_mtime_ns)
    points = data["points"]
    if since is not None:
        points = [p for p in points if p["time"] >= since]
    if until is not None:
        points = [p for p in points if p["time"] <= until]
    sampled = sample_curve(points, limit)
    return {**{key: value for key, value in data.items() if key not in {"points", "fills"}},
            "points": sampled, "fills": list(reversed(data["fills"][-30:]))}
