"""Price path comparisons for the focus list, independent of return-based risk."""
from __future__ import annotations

import numpy as np

from .binance_linkage import DAY, STEP, LinkageMatrix


LENGTH = 2 * DAY + 1  # 48 hours between first and last close
MAX_SHIFT = 12  # compare alignments up to one hour apart, without wrapping
MIN_PATH = .80
MIN_DETRENDED = .70


def _stats(x, start=0):
    return np.array([x.sum(1), np.einsum("ij,ij->i", x, x), x @ np.arange(start, start + x.shape[1], dtype=float)])


def _outer(left, right):
    return left[:, :, None] * right[:, None, :]


def _correlation(cov, left, right):
    scale = np.sqrt(_outer(np.maximum(left, 0), np.maximum(right, 0)))
    return np.clip(np.divide(cov, scale, out=np.zeros_like(cov), where=scale > 1e-14), -1, 1)


def _trim(stats, values, indices):
    # All overlap lengths in one pass over the first or last hour only.
    edge = values[:, indices].T
    removed = np.empty((3, MAX_SHIFT + 1, values.shape[0]))
    removed[:, 0] = 0
    np.cumsum((edge, edge*edge, edge*indices[:, None]), axis=1, out=removed[:, 1:])
    return stats[:, None, :] - removed


class ShapeMatrix:
    """Keep per-lag dot products so a five-minute roll only replaces two endpoints."""

    def __init__(self, matrix: LinkageMatrix, keys: list[str], old: ShapeMatrix | None = None):
        self.as_of = matrix.as_of
        self.keys = tuple(sorted(keys))
        self.index = {k: i for i, k in enumerate(self.keys)}
        n = len(self.keys)
        p = matrix.prices[[matrix.index[k] for k in self.keys], -LENGTH:]
        self.prices = p
        shift = (self.as_of - old.as_of) // STEP if old else LENGTH
        shared = [(i, old.index[k]) for i, k in enumerate(self.keys)
                  if old and 0 <= shift < LENGTH - MAX_SHIFT and k in old.index
                  and np.array_equal(p[i, :LENGTH-shift], old.prices[old.index[k], shift:])]
        current, previous = np.asarray(shared, dtype=int).reshape(-1, 2).T
        added = np.setdiff1d(np.arange(n), current)
        self.base = p[:, 0].copy()
        x = self.values = np.empty_like(p)
        self.stats = np.empty((3, n))
        self.cross = np.empty((MAX_SHIFT + 1, n, n))
        if shared:
            self.base[current] = old.base[previous]
            x[current, :LENGTH-shift] = old.values[previous, shift:]
            stats = old.stats[:, previous]
            self.cross[:, current[:, None], current] = old.cross[:, previous[:, None], previous]
            if shift:
                x[current, -shift:] = p[current, -shift:] / self.base[current, None] - 1
                left, right = old.values[previous], x[current]
                stats -= _stats(left[:, :shift])
                stats[2] -= shift * stats[0]
                stats += _stats(right[:, -shift:], LENGTH - shift)
                lag = np.arange(MAX_SHIFT + 1)[:, None]
                steps = np.arange(shift)
                incoming = right[:, LENGTH - shift - lag + steps].transpose(1, 0, 2)
                outgoing = left[:, lag + steps].transpose(1, 2, 0)
                self.cross[:, current[:, None], current] += (
                    incoming @ right[:, -shift:].T - left[:, :shift] @ outgoing)
            self.stats[:, current] = stats
        if added.size:
            x[added] = p[added] / self.base[added, None] - 1
            self.stats[:, added] = _stats(x[added])
            for lag, cross in enumerate(self.cross):
                end = LENGTH - lag
                cross[added] = x[added, :end] @ x[:, lag:].T
                if shared:
                    cross[np.ix_(current, added)] = x[current, :end] @ x[added, lag:].T
        self.matches = self._matches()

    def _matches(self):
        # For lag d, compare A[:N-d] with B[d:]. Regress each overlap on
        # its own time axis so two plain upward slopes cannot create a match.
        edge = np.arange(MAX_SHIFT)
        ls, lq, lt = _trim(self.stats, self.values, LENGTH - 1 - edge)
        rs, rq, rt = _trim(self.stats, self.values, edge)
        lag = np.arange(MAX_SHIFT + 1)[:, None]
        n = LENGTH - lag
        lv, rv = lq - ls*ls/n, rq - rs*rs/n
        cov = self.cross - _outer(ls, rs) / n[:, :, None]
        raw = _correlation(cov, lv, rv)
        mid = (n - 1) / 2
        scale = np.sqrt(n * (n*n - 1) / 12)
        u, v = (lt - mid*ls) / scale, (rt - (mid + lag)*rs) / scale
        dl, dr = lv - u*u, rv - v*v
        detrended = _correlation(cov - _outer(u, v), dl, dr)
        valid = ((raw >= MIN_PATH) & (detrended >= MIN_DETRENDED)
                 & (dl > lv*1e-9)[:, :, None] & (dr > rv*1e-9)[:, None, :])
        raw[~valid] = 0
        # Compare both lag directions. Break ties in favor of less displacement.
        best = raw.max(axis=0)
        result = {k: [] for k in self.keys}
        for i, j in zip(*np.nonzero(np.triu(np.maximum(best, best.T), 1))):
            if best[j, i] > best[i, j]:
                i, j = j, i
            d = int(raw[:, i, j].argmax())
            for a, b, sign in ((i, j, 1), (j, i, -1)):
                result[self.keys[a]].append(dict(key=self.keys[b], correlation=round(float(best[i, j]), 5),
                                                 detrended=round(float(detrended[d, i, j]), 5),
                                                 offset_minutes=sign * d * (STEP // 60000)))
        for peers in result.values():
            peers.sort(key=lambda p: (-p["correlation"], abs(p["offset_minutes"]), p["key"]))
        return result
