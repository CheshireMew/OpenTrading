"""A four-way, incrementally maintained pyramid over immutable minute observations.

Queries visit only the requested summary level and its boundary fragments.
Replays rebuild summaries atomically; ordinary observations touch one ancestor
per level. A first read of an older database backfills once, in bounded batches.
"""
from sqlalchemy import delete, insert, select

from app.domain.curve_sampling import MAX_REPRESENTATIVES, representatives, sample_curve
from app.domain.selected_comparison import TRACKED_SLEEVES as KEYS
from app.infra.db.schema import (StrategyComparisonPoint as Point,
    StrategyComparisonCurveState as State, StrategyComparisonCurveSummary as Summary)
from app.infra.executor import check_external_cancellation

LEVELS = 16


def raw_points(session, run_id, first=None, last=None):
    query = select(Point.bucket, Point.time, *(getattr(Point, k) for k in KEYS)).where(Point.run_id == run_id)
    if first is not None:
        query = query.where(Point.bucket >= first)
    if last is not None:
        query = query.where(Point.bucket <= last)
    return session.execute(query.order_by(Point.bucket).execution_options(yield_per=512))


def point_value(row):
    return dict(time=row.time, **{k: getattr(row, k) for k in KEYS})


def rebuild(session, run_id, version):
    session.flush()
    session.execute(delete(Summary).where(Summary.run_id == run_id))
    pending, writes = {}, []

    def finish(level):
        bucket, values = pending.pop(level)
        values = representatives(values)
        writes.append(dict(run_id=run_id, level=level, bucket=bucket, points=values))
        if level < LEVELS:
            feed(level + 1, bucket // 4, values)

    def feed(level, bucket, values):
        if level in pending and pending[level][0] != bucket:
            finish(level)
        if level not in pending:
            pending[level] = (bucket, [])
        pending[level][1].extend(values)

    def flush():
        if writes:
            check_external_cancellation()
            session.execute(insert(Summary), writes)
            writes.clear()

    rows = raw_points(session, run_id)
    try:
        for row in rows:
            feed(1, row.bucket // 4, [point_value(row)])
            if len(writes) >= 256:
                flush()
        for level in range(1, LEVELS + 1):
            if level in pending:
                finish(level)
        flush()
    finally:
        rows.close()
    session.merge(State(run_id=run_id, version=version))
    session.flush()


def maintain(session, run_id, version, buckets=None):
    session.flush()
    state = session.get(State, run_id)
    if buckets is None or state is None or state.version != version - 1 or len(buckets) > 64:
        rebuild(session, run_id, version)
        return
    parents = set(buckets)
    for level in range(1, LEVELS + 1):
        parents = {bucket // 4 for bucket in parents}
        for bucket in parents:
            if level == 1:
                with raw_points(session, run_id, bucket * 4, bucket * 4 + 3) as rows:
                    values = [point_value(row) for row in rows]
            else:
                children = session.scalars(select(Summary.points).where(Summary.run_id == run_id,
                    Summary.level == level - 1, Summary.bucket >= bucket * 4, Summary.bucket < bucket * 4 + 4))
                values = [p for points in children for p in points]
            session.merge(Summary(run_id=run_id, level=level, bucket=bucket, points=representatives(values)))
        session.flush()
    state.version = version


def read(session, run_id, first, last, limit):
    if last < first:
        return []
    # Choose a level from time span, not total stored history. Aligned interior
    # blocks use summaries; incomplete edges descend to their exact minute rows.
    left, right, level = first // 60_000, last // 60_000 + 1, 0
    if right - left > limit:
        # Extrema from different lines often share timestamps. Read one finer
        # level, then enforce the response cap after those overlaps are merged.
        while level < LEVELS and (right - left + 4 ** level - 1) // 4 ** level * MAX_REPRESENTATIVES > limit * 4:
            level += 1
    blocks = {}
    while left < right:
        size, chosen = 1, 0
        while chosen < level and left % (size * 4) == 0 and left + size * 4 <= right:
            size *= 4
            chosen += 1
        blocks.setdefault(chosen, []).append(left // size)
        left += size
    values = []
    for chosen, buckets in blocks.items():
        check_external_cancellation()
        if chosen:
            rows = session.scalars(select(Summary.points).where(Summary.run_id == run_id,
                Summary.level == chosen, Summary.bucket.in_(buckets)))
            values.extend(p for points in rows for p in points if first <= p['time'] <= last)
        else:
            query = select(Point.time, *(getattr(Point, k) for k in KEYS)).where(
                Point.run_id == run_id, Point.bucket.in_(buckets))
            values.extend(point_value(row) for row in session.execute(query) if first <= row.time <= last)
    return sample_curve(sorted(values, key=lambda p: p['time']), limit)
