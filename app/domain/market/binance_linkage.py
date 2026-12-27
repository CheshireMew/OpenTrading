"""Aligned, closed-bar return statistics for the Binance screener."""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

STEP = 300_000
DAY = 288
WEEK = 7 * DAY
BTC = "usdm:BTCUSDT"


@dataclass(frozen=True)
class Moments:
    values: np.ndarray
    sums: np.ndarray
    cross: np.ndarray

    @classmethod
    def roll(cls, values, old, shift, current, previous):
        # Retain the block for overlapping symbols. A normal 5m roll is two
        # outer products, regardless of the length of the lookback.
        n, length = values.shape
        if old is None or not len(current) or not 0 <= shift < length:
            return cls(values, values.sum(axis=1), values @ values.T)
        sums, cross = np.empty(n), np.empty((n, n))
        keep = np.ix_(current, current)
        sums[current] = old.sums[previous]
        cross[keep] = old.cross[np.ix_(previous, previous)]
        if shift:
            left, right = old.values[previous, :shift], values[current, -shift:]
            sums[current] += right.sum(axis=1) - left.sum(axis=1)
            cross[keep] += right @ right.T - left @ left.T
        added = np.setdiff1d(np.arange(n), current)
        if added.size:
            rows = values[added]
            sums[added] = rows.sum(axis=1)
            cross[added] = rows @ values.T
            cross[:, added] = cross[added].T
        return cls(values, sums, cross)

    def centered(self):
        return self.cross - np.outer(self.sums, self.sums) / self.values.shape[1]


def _corr(centered):
    std = np.sqrt(np.maximum(0, centered.diagonal()))
    scale = np.outer(std, std)
    values = np.full_like(centered, np.nan)
    np.divide(centered, scale, out=values, where=scale > 1e-18)
    return np.clip(values, -1, 1)


def _number(value):
    return round(float(value), 5) if np.isfinite(value) else None


def _shocks(prices, returns, sign):
    changes = sign * returns[0]
    events = []
    for idx in np.argsort(-changes, kind="stable"):
        if changes[idx] <= 0 or len(events) == 20:
            break
        if all(abs(idx - other) >= 12 for other in events):
            events.append(idx)
    indices = np.array(events, dtype=int)
    same = returns[:, indices] * sign > 0
    # Trend is measured up to the close BEFORE the event. Do not count
    # flat hours, incomplete history, or the shock itself in the denominator.
    valid = indices[indices >= 12]
    opposing = (prices[:, valid] - prices[:, valid - 12]) * sign < 0
    interrupted = opposing & (returns[:, valid] * sign > 0)
    means = returns[:, indices].mean(axis=1) * 100 if events else np.full(len(prices), np.nan)
    return [dict(events=len(events), followed=int(f), average_pct=_number(avg),
                 opposing_trends=int(total), interrupted=int(hit))
            for f, avg, total, hit in zip(same.sum(axis=1), means, opposing.sum(axis=1), interrupted.sum(axis=1))]


class LinkageMatrix:
    """Immutable snapshot. Rows are contiguous 2017-close windows ending at as_of."""
    def __init__(self, as_of: int, windows: dict[str, list[float]], old: LinkageMatrix | None = None):
        self.as_of = as_of
        self.keys = (BTC, *sorted(windows.keys() - {BTC}))
        self.index = {key: i for i, key in enumerate(self.keys)}
        self.prices = p = np.array([windows[key] for key in self.keys], dtype=float)
        if p.shape[1] != WEEK + 1 or not np.isfinite(p).all() or np.any(p <= 0):
            raise ValueError("Incomplete closing prices")
        shift = (as_of - old.as_of) // STEP if old else WEEK
        shared = [(i, old.index[key]) for i, key in enumerate(self.keys)
                  if old and 0 <= shift < WEEK and key in old.index
                  and np.array_equal(p[i, :WEEK + 1 - shift], old.prices[old.index[key], shift:])]
        current, previous = zip(*shared) if shared else ((), ())
        current, previous = np.array(current, dtype=int), np.array(previous, dtype=int)
        if old is not None and current.size:
            r = np.empty((len(p), WEEK))
            r[current, :WEEK - shift] = old.week.values[previous, shift:]
            if shift:
                r[current, -shift:] = p[current, -shift:] / p[current, -shift - 1:-1] - 1
            added = np.setdiff1d(np.arange(len(p)), current)
            r[added] = p[added, 1:] / p[added, :-1] - 1
        else:
            r = p[:, 1:] / p[:, :-1] - 1
        self.week = Moments.roll(r, old and old.week, shift, current, previous)
        self.day = Moments.roll(r[:, -DAY:], old and old.day, shift, current, previous)
        # Full UTC hours only. Do not include the partial first/last hour.
        if (old and self.keys == old.keys and len(current) == len(p)
                and old.as_of // (12 * STEP) == as_of // (12 * STEP)
                and (old.as_of % (12 * STEP) == 0) == (as_of % (12 * STEP) == 0)):
            self.hourly = old.hourly
        else:
            hour = p[:, (-(as_of // STEP)) % 12::12]
            hourly = hour[:, 1:] / hour[:, :-1] - 1
            sums = hourly.sum(1)
            self.hourly = _corr(hourly @ hourly.T - np.outer(sums, sums) / hourly.shape[1])
        cov = self.week.centered()
        self.corr, self.recent = _corr(cov), _corr(self.day.centered())
        self.beta = np.full(len(p), np.nan)
        self.residual = np.full_like(cov, np.nan)
        if cov[0, 0] > 1e-18:
            self.beta = cov[:, 0] / cov[0, 0]
            residual = cov - np.outer(self.beta, cov[0])
            # After regressing on BTC a perfect tracker has no residual variance.
            residual[np.diag_indices_from(cov)] = np.where(
                residual.diagonal() > cov.diagonal() * 1e-12, residual.diagonal(), 0)
            self.residual = _corr(residual)
        self.up, self.down = _shocks(p, r, 1), _shocks(p, r, -1)

    def select(self, keys: tuple[str, ...]) -> tuple[list[dict], list[str]]:
        indices = np.array([self.index[key] for key in keys if key in self.index], dtype=int)
        items, insufficient = [], []
        valid = indices[np.isfinite(self.corr[indices, 0])]
        for i in indices:
            if not np.isfinite(self.corr[i, 0]):
                insufficient.append(self.keys[i])
                continue
            others = valid[valid != i]
            rho = self.corr[i, others]
            recent = self.recent[i, others]
            linked = others[(np.abs(rho) >= .70) & (np.sign(rho) * recent >= .60)]
            top = others[np.argsort(-rho, kind="stable")[:5]]
            peers = [dict(key=self.keys[j], correlation=_number(self.corr[i, j]),
                          recent=_number(self.recent[i, j]), hourly=_number(self.hourly[i, j]),
                          residual=_number(self.residual[i, j])) for j in top]
            items.append(dict(key=self.keys[i], price=float(self.prices[i, -1]),
                              correlation=_number(self.corr[i, 0]), recent=_number(self.recent[i, 0]),
                              beta=_number(self.beta[i]), up=self.up[i], down=self.down[i], peers=peers,
                              links={self.keys[j]: _number(self.corr[i, j]) for j in linked}))
        return items, insufficient
