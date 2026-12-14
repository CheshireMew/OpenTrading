"""Bounded visual summaries. Ledger observations are never changed."""
from app.domain.comparison_seven import KEYS as TRACKED_SLEEVES

# First/last, extrema, and first/last points on both sides of missing data.
MAX_REPRESENTATIVES = 2 + 6 * len(TRACKED_SLEEVES)


def representatives(points):
    points = sorted(points, key=lambda p: p['time'])
    if len(points) <= 2:
        return points
    chosen = {0, len(points) - 1}
    for key in TRACKED_SLEEVES:
        valid = [i for i, p in enumerate(points) if p.get(key) is not None]
        missing = [i for i, p in enumerate(points) if p.get(key) is None]
        if valid:
            chosen.update((valid[0], valid[-1], min(valid, key=lambda i: points[i][key]),
                           max(valid, key=lambda i: points[i][key])))
        if missing:
            chosen.update((missing[0], missing[-1]))
    return [points[i] for i in sorted(chosen)]


def sample_curve(points, limit=1800):
    """Keep each line's extrema and gaps instead of taking every Nth point."""
    if len(points) <= limit:
        return points
    groups = max(1, limit // MAX_REPRESENTATIVES)
    return [point for group in range(groups) for point in representatives(
        points[group * len(points) // groups:(group + 1) * len(points) // groups])]
