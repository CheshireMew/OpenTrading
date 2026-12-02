"""Bounded-memory query search. Only the matched past enters the ranking."""
from __future__ import annotations

from dataclasses import dataclass
from threading import Event

import numpy as np


@dataclass(slots=True)
class PatternBar:
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    closeTime: int
    closed: bool = True
    closeOnly: bool = False


@dataclass(slots=True)
class PatternMatch:
    start: int
    end: int
    similarity: float
    change_pct: float
    future_change_pct: float
    bars: list[PatternBar]
    future: list[PatternBar]


class PatternSearchCancelled(Exception):
    pass


@dataclass(slots=True)
class Candidate:
    distance: float
    bars: list[PatternBar] | np.ndarray
    future: list[PatternBar] | np.ndarray
    screen_distance: float | None = None

    @property
    def start(self):
        return int(self.bars[0, 0]) if isinstance(self.bars, np.ndarray) else self.bars[0].time

    @property
    def end(self):
        return int(self.bars[-1, 6]) if isinstance(self.bars, np.ndarray) else self.bars[-1].closeTime


def chart_bars(rows: np.ndarray | list[PatternBar]) -> list[PatternBar]:
    if not isinstance(rows, np.ndarray):
        return rows
    return [PatternBar(time=int(row[0]), open=float(row[1]), high=float(row[2]), low=float(row[3]),
        close=float(row[4]), volume=float(row[5]), closeTime=int(row[6]), closed=True, closeOnly=bool(row[7])) for row in rows]


def normalized(values: np.ndarray) -> np.ndarray:
    std = float(values.std())
    if std < 1e-10:
        raise ValueError("这段走势几乎没有价格变化，请选择另一段行情")
    return np.ascontiguousarray((values - values.mean()) / std, dtype=np.double)


def log_candles(bars: np.ndarray | list[PatternBar]) -> np.ndarray:
    ohlc = bars[:, 1:5] if isinstance(bars, np.ndarray) else np.asarray([
        [bar.open, bar.high, bar.low, bar.close] for bar in bars])
    return np.log(ohlc)


def candle_ranges(ohlc: np.ndarray) -> np.ndarray:
    opens, highs, lows, closes = ohlc.T
    return np.maximum(highs, np.maximum(opens, closes)) - np.minimum(lows, np.minimum(opens, closes))


def window_maximum(values: np.ndarray, size: int) -> np.ndarray:
    """Exact sliding maxima using block prefix/suffix scans, in O(n)."""
    blocks = np.pad(values, (0, (-len(values)) % size), constant_values=-np.inf).reshape(-1, size)
    prefix = np.maximum.accumulate(blocks, axis=1).ravel()
    suffix = np.maximum.accumulate(blocks[:, ::-1], axis=1)[:, ::-1].ravel()
    return np.maximum(suffix[:len(values)-size+1], prefix[size-1:len(values)])


def activity_profiles(logs: np.ndarray, ranges: np.ndarray, size: int, *, deviations: np.ndarray | None = None) -> np.ndarray:
    """O(n) window activity, measured relative to the window's price shape.

    Scaling every OHLC price or its log-return amplitude leaves these cues
    unchanged. Keeping return energy, travelled distance, candle range and
    reversal energy separate distinguishes smooth moves from violent sweeps.
    Every statistic uses only the candidate's matched candles, never its future.
    """
    def mean(values, width):
        sums = np.r_[0., np.cumsum(values)]
        return (sums[width:] - sums[:-width]) / width

    if deviations is None:
        centered = logs - logs.mean()
        deviations = np.sqrt(np.maximum(0., mean(centered * centered, size) - mean(centered, size) ** 2))
    changes = np.diff(logs)
    reversals = np.where(changes[1:] * changes[:-1] < 0, np.minimum(abs(changes[1:]), abs(changes[:-1])), 0.)
    values = np.column_stack((np.sqrt(np.maximum(0., mean(changes * changes, size - 1))),
        mean(abs(changes), size - 1), window_maximum(abs(changes), size - 1),
        np.sqrt(np.maximum(0., mean(ranges * ranges, size))), window_maximum(ranges, size),
        mean(reversals, size - 2)))
    return values / np.maximum(deviations[:, None], 1e-10)


def activity_distance(query: np.ndarray, profiles: np.ndarray) -> np.ndarray:
    # A small common floor makes quiet candles stable. Log ratios compare
    # relative activity without allowing one extreme metric to dominate.
    ratios = (profiles + .02) / (query + .02)
    np.log(ratios, out=ratios)
    np.abs(ratios, out=ratios)
    np.minimum(ratios, 3., out=ratios)
    np.square(ratios, out=ratios)
    return np.sqrt(np.sum(ratios * np.asarray([.15,.1,.3,.15,.2,.1]), axis=-1))


def candle_series(bars: np.ndarray | list[PatternBar], prices: np.ndarray) -> np.ndarray:
    """Jointly align price shape, sharp returns and soft OHLC geometry."""
    opens, highs, lows, closes = log_candles(bars).T
    # Use the body envelope too, so rounding in source OHLC cannot invert a wick.
    tops, bottoms = np.maximum(opens, closes), np.minimum(opens, closes)
    highs, lows = np.maximum(highs, tops), np.minimum(lows, bottoms)
    ranges = highs - lows
    moving = ranges > 1e-12
    denominators = np.where(moving, ranges, 1.)
    geometry = np.column_stack(((closes - opens) / denominators,
        (highs - tops) / denominators, (bottoms - lows) / denominators,
        np.log1p(ranges / max(float(closes.std()), 1e-10))))
    # A shared DTW alignment permits small timing shifts in both price and candles.
    returns = np.r_[0., np.diff(prices)]
    return np.ascontiguousarray(np.column_stack((prices * np.sqrt(.65), returns * np.sqrt(.15),
        geometry * np.sqrt(.05))), dtype=np.double)


def _candidate_features(candidates: list[Candidate]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Prepare the same V3 features for a bounded batch, without rolling windows.

    Each candidate already is one complete window. Batch reductions replace
    hundreds of separate padding, prefix-sum and stacking calls during ranking.
    The cumulative means preserve the single-window activity calculation.
    """
    ohlc = np.log(np.stack([candidate.bars[:, 1:5] if isinstance(candidate.bars, np.ndarray) else
        [[bar.open, bar.high, bar.low, bar.close] for bar in candidate.bars] for candidate in candidates]))
    opens, highs, lows, _ = np.moveaxis(ohlc, -1, 0)
    closes = np.ascontiguousarray(ohlc[:, :, 3])
    means, deviations = closes.mean(axis=1), closes.std(axis=1)
    prices = (closes - means[:, None]) / np.maximum(deviations[:, None], 1e-10)
    tops, bottoms = np.maximum(opens, closes), np.minimum(opens, closes)
    highs, lows = np.maximum(highs, tops), np.minimum(lows, bottoms)
    ranges = highs - lows
    denominators = np.where(ranges > 1e-12, ranges, 1.)
    returns = np.zeros_like(prices)
    returns[:, 1:] = np.diff(prices, axis=1)
    series = np.ascontiguousarray(np.stack((prices * np.sqrt(.65), returns * np.sqrt(.15),
        (closes - opens) / denominators * np.sqrt(.05),
        (highs - tops) / denominators * np.sqrt(.05),
        (bottoms - lows) / denominators * np.sqrt(.05),
        np.log1p(ranges / np.maximum(deviations[:, None], 1e-10)) * np.sqrt(.05)), axis=-1))

    def mean(values):
        return np.cumsum(values, axis=1)[:, -1] / values.shape[1]

    centered = closes - means[:, None]
    activity_deviations = np.sqrt(np.maximum(0., mean(centered * centered) - mean(centered) ** 2))
    changes = np.diff(closes, axis=1)
    reversals = np.where(changes[:, 1:] * changes[:, :-1] < 0,
        np.minimum(abs(changes[:, 1:]), abs(changes[:, :-1])), 0.)
    activity = np.column_stack((np.sqrt(np.maximum(0., mean(changes * changes))),
        mean(abs(changes)), abs(changes).max(axis=1), np.sqrt(np.maximum(0., mean(ranges * ranges))),
        ranges.max(axis=1), mean(reversals))) / np.maximum(activity_deviations[:, None], 1e-10)
    return series, deviations, activity


def _screening_order(scores: np.ndarray, separation: int, limit: int, ceiling: float) -> np.ndarray:
    """Exact prefix of the stable sort sufficient for the original selection.

    Each selected start suppresses at most 2*separation+1 starts. Therefore the
    first limit*(2*separation+1) scores contain all starts the original loop can
    select. Include boundary ties to retain the original timestamp tie order.
    """
    indices = np.flatnonzero(scores < ceiling)
    bound = limit * (2 * separation + 1)
    if len(indices) > bound:
        threshold = np.partition(scores[indices], bound - 1)[bound - 1]
        indices = indices[scores[indices] <= threshold]
    return indices[np.argsort(scores[indices], kind="stable")]


def mass_distances(query: np.ndarray, series: np.ndarray) -> np.ndarray:
    """MASS's normalized distance profile without a first-request JIT compile.

    Sliding sums give the window statistics; convolution gives every dot
    product. Subtract a common offset before summation to preserve precision.
    https://www.cs.unm.edu/~mueen/FastestSimilaritySearch.html
    """
    return _mass_profile(query, series)[0]


def _mass_profile(query: np.ndarray, series: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Also expose window deviations so activity screening can reuse them."""
    size = len(query)
    if len(series) < size:
        return np.empty(0), np.empty(0)
    q = normalized(query)
    centered = series - series.mean()
    sums = np.r_[0., np.cumsum(centered)]
    squares = np.r_[0., np.cumsum(centered * centered)]
    means = (sums[size:] - sums[:-size]) / size
    variances = np.maximum(0., (squares[size:] - squares[:-size]) / size - means * means)
    deviations = np.sqrt(variances)
    if size <= 128:
        products = np.correlate(centered, q, mode="valid")
    else:
        fft_size = 1 << (len(centered) + size - 2).bit_length()
        products = np.fft.irfft(np.fft.rfft(centered, fft_size) * np.fft.rfft(q[::-1], fft_size), fft_size)[size - 1:len(centered)]
    correlations = np.divide(products, size * deviations, out=np.zeros_like(products), where=deviations > 1e-10)
    distances = np.sqrt(np.maximum(0., 2 * size * (1 - np.clip(correlations, -1., 1.))))
    distances[deviations <= 1e-10] = np.inf
    return distances, deviations


class PatternMatcher:
    """MASS screens all valid windows; constrained DTW reranks a diverse pool."""

    def __init__(self, query: list[PatternBar], horizon: int, match_amplitude: bool, stop: Event):
        self.query = query
        self.size = len(query)
        self.horizon = horizon
        self.logs = np.log([bar.close for bar in query])
        self.normalized = normalized(self.logs)
        self.series = candle_series(query, self.normalized)
        self.activity = activity_profiles(self.logs, candle_ranges(log_candles(query)), self.size)[0]
        self.volatility = float(self.logs.std())
        self.match_amplitude = match_amplitude
        self.stop = stop
        self.candidates: list[Candidate] = []
        self.examined_windows = 0

    def check(self):
        if self.stop.is_set():
            raise PatternSearchCancelled()

    def scan(self, bars: list[PatternBar], breaks: list[bool], new_from: int):
        rows = np.asarray([[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, bar.closeOnly] for bar in bars], dtype=np.float64)
        self.scan_rows(rows, breaks, new_from)

    def scan_rows(self, rows: np.ndarray, breaks, new_from: int):
        self.check()
        count = len(rows) - self.size - self.horizon + 1
        if count <= 0:
            return
        # MASS is an FFT query-to-series search, not an all-pairs matrix profile.
        logs = np.log(rows[:, 4])
        distances, deviations = _mass_profile(self.logs, logs)
        distances = distances[:count]
        activity = activity_distance(self.activity, activity_profiles(logs, candle_ranges(log_candles(rows)),
            self.size, deviations=deviations)[:count])
        screened = np.sqrt(distances * distances + .65 * self.size * activity * activity)
        prefix = np.r_[0, np.cumsum(np.asarray(breaks, dtype=int))]
        ends = np.arange(count) + self.size + self.horizon - 1
        starts = np.arange(count)
        valid = (prefix[ends] - prefix[starts] == 0) & (ends >= new_from)
        valid &= np.isfinite(distances)
        self.examined_windows += int(valid.sum())
        screened[~valid] = np.inf
        # Keep temporal diversity before DTW so one event cannot fill the pool.
        separation = max(1, self.size // 4)
        limit = min(384, max(96, count // 64))
        # A full pool's worst score can only improve on later pages. Worse
        # starts (and equal scores arriving later) cannot survive its stable
        # truncation, so they need neither sorting nor an owned candle copy.
        ceiling = self.candidates[-1].screen_distance if len(self.candidates) == 768 else None
        if ceiling is None:
            ceiling = np.inf
        suppressed = np.zeros(count, dtype=bool)
        selected = 0
        for position, index in enumerate(_screening_order(screened, separation, limit, ceiling)):
            if position % 256 == 0:
                self.check()
            index = int(index)
            if suppressed[index]:
                continue
            distance = float(distances[index])
            window = rows[index:index + self.size + self.horizon].copy()
            self.candidates.append(Candidate(distance, window[:self.size], window[self.size:], float(screened[index])))
            suppressed[max(0, index - separation):index + separation + 1] = True
            selected += 1
            if selected >= limit:
                break
        self.candidates.sort(key=lambda candidate: candidate.screen_distance if candidate.screen_distance is not None else candidate.distance)
        # Do not retain full historical datasets or a window for every candle.
        self.candidates = self.candidates[:768]

    def finish(self, top_k: int) -> list[PatternMatch]:
        from dtaidistance import dtw_ndim

        ranked: list[tuple[float, Candidate]] = []
        scale, window = np.sqrt(self.size), max(2, round(self.size * .1))
        for start in range(0, len(self.candidates), 64):
            self.check()
            batch = self.candidates[start:start + 64]
            series, deviations, profiles = _candidate_features(batch)
            activity = activity_distance(self.activity, profiles)
            for index, candidate in enumerate(batch):
                self.check()
                if deviations[index] < 1e-10:
                    continue
                elastic = dtw_ndim.distance_fast(self.series, series[index], window=window) / scale
                exact = candidate.distance / scale
                distance = .65 * elastic + .2 * exact + .4 * float(activity[index])
                if self.match_amplitude:
                    distance += .35 * min(2., abs(np.log(float(deviations[index]) / self.volatility)))
                similarity = round(float(np.clip(100 * (1 - distance / 2), 0, 100)), 2)
                ranked.append((similarity, candidate))
        ranked.sort(key=lambda item: (-item[0], item[1].start))
        matches: list[PatternMatch] = []
        for similarity, candidate in ranked:
            # Fully non-overlapping template windows describe distinct events.
            if any(candidate.start < item.end and candidate.end > item.start for item in matches):
                continue
            past, future = chart_bars(candidate.bars), chart_bars(candidate.future)
            matches.append(PatternMatch(start=candidate.start, end=candidate.end,
                similarity=similarity,
                change_pct=(past[-1].close / past[0].close - 1) * 100,
                future_change_pct=(future[-1].close / past[-1].close - 1) * 100,
                bars=past, future=future))
            if len(matches) == top_k:
                break
        return matches
