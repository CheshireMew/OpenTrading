"""Curve bounds, extrema, range edges, upgrades and transactional invalidation."""
from sqlalchemy import event, text
import pytest

from app.domain.curve_sampling import sample_curve
from app.domain.selected_comparison import TRACKED_SLEEVES as KEYS
from app.infra.db.schema import StrategyComparisonRun as Run, StrategyComparisonPoint as Point
from app.infra.persistence.strategy_comparison_repository import RUN_ID, StrategyComparisonRepository
from app.infra.persistence import comparison_curve

BASE = 1_700_000_040_000  # exact minute


def seed(database, count):
    with database.session_scope() as session:
        session.add(Run(id=RUN_ID, status='running', version=1, started_at=BASE,
            updated_at=BASE + (count - 1) * 60000, state={'accounts': {k: {} for k in KEYS}}))
        session.flush()
        session.execute(text('''WITH RECURSIVE seq(n) AS (
            SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n+1<:count)
            INSERT INTO strategy_comparison_points
            (run_id,bucket,time,donchian,momentum,neutral,aroon_v2,supertrend,ema20_5m,buy_hold)
            SELECT :id,:bucket+n,:base+n*60000,
                CASE WHEN n=4093 THEN 150000 WHEN n=8393 THEN 50000 ELSE 100000+n*.01 END,
                CASE WHEN n BETWEEN 5500 AND 5599 THEN NULL ELSE 100000 END,
                100000,100000,100000,100000,100000 FROM seq'''),
            dict(count=count,id=RUN_ID,bucket=BASE//60000,base=BASE))


def test_long_curve_keeps_extrema_gaps_and_exact_zoom_boundaries(installed_database_runtime):
    database = installed_database_runtime
    seed(database, 20000)
    repo = StrategyComparisonRepository(database)
    points = repo.curve(limit=1200)
    assert len(points) <= 1201
    assert len(points) >= 150
    assert points[0]['time'] == BASE and points[-1]['time'] == BASE + 19999 * 60000
    assert max(p['donchian'] for p in points) == 50
    assert min(p['donchian'] for p in points) == -50
    assert any(p['momentum'] is None for p in points)
    # A close view reads every original minute, including unaligned summary edges.
    zoom = repo.curve(BASE + 4001 * 60000, until=BASE + 4301 * 60000)
    assert len(zoom) == 301
    assert zoom[0]['time'] == BASE + 4001 * 60000
    assert zoom[-1]['time'] == BASE + 4301 * 60000
    assert max(p['donchian'] for p in zoom) == 50
    assert repo.curve(BASE + 30000 * 60000) == []
    # A warm read must not reconstruct the pyramid or scan the raw table.
    statements = []
    def observe(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)
    event.listen(database.engine, 'before_cursor_execute', observe)
    try:
        repo.curve(limit=1200)
    finally:
        event.remove(database.engine, 'before_cursor_execute', observe)
    assert not any(s.lstrip().upper().startswith(('INSERT', 'DELETE', 'UPDATE')) for s in statements)
    assert all('bucket IN' in s for s in statements if 'FROM strategy_comparison_points' in s)


def test_repaired_and_replaced_observations_refresh_summaries_atomically(installed_database_runtime):
    database = installed_database_runtime
    seed(database, 2000)
    repo = StrategyComparisonRepository(database)
    repo.curve()
    with database.session_scope() as session:
        row = session.get(Point, (RUN_ID, BASE // 60000 + 1000))
        row.donchian = 200000
        session.get(Run, RUN_ID).version = 2
        comparison_curve.maintain(session, RUN_ID, 2, {row.bucket})
    assert max(p['donchian'] for p in repo.curve()) == 100
    with database.session_scope() as session:
        session.get(Point, (RUN_ID, BASE // 60000 + 1000)).donchian = 70000
        session.get(Run, RUN_ID).version = 3
        comparison_curve.maintain(session, RUN_ID, 3)
    assert min(p['donchian'] for p in repo.curve()) == pytest.approx(-30)
    assert max(p['donchian'] for p in repo.curve()) < 100


def test_frozen_curve_sampling_keeps_spikes_and_does_not_modify_raw_points():
    points = [dict(time=i, donchian=20 if i==731 else -10 if i==851 else 0,
                   momentum=None if i==700 else 0) for i in range(10000)]
    result = sample_curve(points, 1800)
    assert len(result) <= 1800
    assert result[0] is points[0] and result[-1] is points[-1]
    assert points[731] in result and points[851] in result and points[700] in result
    assert len(points) == 10000
