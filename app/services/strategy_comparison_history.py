"""Read a frozen backtest artifact; never access or start the forward ledger."""
from __future__ import annotations

from functools import lru_cache
import gzip
import json
import math
from pathlib import Path

from app.domain.strategy_comparison import NAMES
from app.domain.selected_comparison import RECIPE_VERSION

HISTORY_PATH = Path(__file__).resolve().parents[2] / "strategies/history/btc_4h_comparison.json.gz"


@lru_cache(maxsize=1)
def _read(path: str, mtime_ns: int):
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        result = json.load(stream)
    if result["recipe_version"] != RECIPE_VERSION:
        raise ValueError("历史回测版本需要更新")
    for account in result["accounts"]:
        account["name"] = NAMES[account["id"]]
    return result


def comparison_history(since: int | None = None, *, path: Path = HISTORY_PATH, limit: int = 1800):
    data = _read(str(path), path.stat().st_mtime_ns)
    points = data["points"]
    if since is not None:
        points = [p for p in points if p["time"] >= since]
    step = max(1, math.ceil(len(points) / limit))
    sampled = points[::step]
    if points and (not sampled or sampled[-1]["time"] != points[-1]["time"]):
        sampled = [*sampled, points[-1]]
    return {**{key: value for key, value in data.items() if key not in {"points", "fills"}},
            "points": sampled, "fills": list(reversed(data["fills"][-30:]))}
