"""Shared comparison run identity, fills and minute samples."""

from __future__ import annotations
from app.domain.strategy_comparison import ForwardComparison
from app.domain.comparison_seven import KEYS as SLEEVES, SevenComparison
from app.infra.db.schema import StrategyComparisonPoint, StrategyComparisonFill


RUN_ID = "btc-4h-comparison"


class ComparisonConflict(ValueError):
    pass


def sample(engine: ForwardComparison, *, sleeves=None, at=None):
    if isinstance(engine, SevenComparison):
        values = engine.equities(SLEEVES if sleeves is None else sleeves)
        return dict(time=engine.state["observed_at"] if at is None else at, **values)
    return dict(
        time=engine.state["observed_at"] if at is None else at,
        **{a["id"]: a["equity"] for a in engine.snapshot() if sleeves is None or a["id"] in sleeves},
    )


def save_samples(session, engine, points):
    for fill in engine.fills:
        session.add(StrategyComparisonFill(run_id=RUN_ID, **fill))
    # A recovery batch can contain multiple samples in the same minute.
    unique = {p["time"] // 60_000: p for p in points}
    for bucket, point in unique.items():
        row = session.get(StrategyComparisonPoint, (RUN_ID, bucket))
        if row is None:
            row = StrategyComparisonPoint(run_id=RUN_ID, bucket=bucket)
            session.add(row)
        row.time = max(row.time or point["time"], point["time"])
        for key in SLEEVES:
            if key in point:
                setattr(row, key, point[key])
