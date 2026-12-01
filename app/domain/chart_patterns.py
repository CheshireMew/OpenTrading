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


def candle_series(bars: np.ndarray | list[PatternBar], prices: np.ndarray) -> np.ndarray:
    """Keep price shape dominant, with scale-free candle geometry as a soft cue."""
    ohlc = bars[:, 1:5] if isinstance(bars, np.ndarray) else np.asarray([
        [bar.open, bar.high, bar.low, bar.close] for bar in bars])
    opens, highs, lows, closes = np.log(ohlc).T
    # Use the body envelope too, so rounding in source OHLC cannot invert a wick.
    tops, bottoms = np.maximum(opens, closes), np.minimum(opens, closes)
    highs, lows = np.maximum(highs, tops), np.minimum(lows, bottoms)
    ranges = highs - lows
    moving = ranges > 1e-12
    typical_range = float(np.median(ranges[moving])) if moving.any() else 1.
    denominators = np.where(moving, ranges, 1.)
    geometry = np.column_stack(((closes - opens) / denominators,
        (highs - tops) / denominators, (bottoms - lows) / denominators,
        np.tanh(ranges / typical_range)))
    # A shared DTW alignment permits small timing shifts in both price and candles.
    return np.ascontiguousarray(np.column_stack((prices * np.sqrt(.8), geometry * np.sqrt(.05))), dtype=np.double)


def mass_distances(query: np.ndarray, series: np.ndarray) -> np.ndarray:
    """MASS's normalized distance profile without a first-request JIT compile.

    Sliding sums give the window statistics; convolution gives every dot
    product. Subtract a common offset before summation to preserve precision.
    https://www.cs.unm.edu/~mueen/FastestSimilaritySearch.html
    """
    size = len(query)
    if len(series) < size:
        return np.empty(0)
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
    return distances


class PatternMatcher:
    """MASS screens all valid windows; constrained DTW reranks a diverse pool."""

    def __init__(self, query: list[PatternBar], horizon: int, match_amplitude: bool, stop: Event):
        self.query = query
        self.size = len(query)
        self.horizon = horizon
        self.logs = np.log([bar.close for bar in query])
        self.normalized = normalized(self.logs)
        self.series = candle_series(query, self.normalized)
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
        distances = mass_distances(self.logs, logs)[:count]
        prefix = np.r_[0, np.cumsum(np.asarray(breaks, dtype=int))]
        ends = np.arange(count) + self.size + self.horizon - 1
        starts = np.arange(count)
        valid = (prefix[ends] - prefix[starts] == 0) & (ends >= new_from)
        valid &= np.isfinite(distances)
        self.examined_windows += int(valid.sum())
        distances[~valid] = np.inf
        # Keep temporal diversity before DTW so one event cannot fill the pool.
        separation = max(1, self.size // 4)
        suppressed = np.zeros(count, dtype=bool)
        selected = 0
        for index in np.argsort(distances, kind="stable"):
            self.check()
            index = int(index)
            if suppressed[index]:
                continue
            distance = float(distances[index])
            if not np.isfinite(distance):
                break
            window = rows[index:index + self.size + self.horizon].copy()
            self.candidates.append(Candidate(distance, window[:self.size], window[self.size:]))
            suppressed[max(0, index - separation):index + separation + 1] = True
            selected += 1
            if selected >= min(384, max(96, count // 64)):
                break
        self.candidates.sort(key=lambda candidate: candidate.distance)
        # Do not retain full historical datasets or a window for every candle.
        self.candidates = self.candidates[:768]

    def finish(self, top_k: int) -> list[PatternMatch]:
        from dtaidistance import dtw_ndim

        ranked: list[tuple[float, Candidate]] = []
        for candidate in self.candidates:
            self.check()
            logs = np.log(candidate.bars[:, 4] if isinstance(candidate.bars, np.ndarray) else [bar.close for bar in candidate.bars])
            if float(logs.std()) < 1e-10:
                continue
            other = candle_series(candidate.bars, normalized(logs))
            elastic = dtw_ndim.distance_fast(self.series, other,
                window=max(2, round(self.size * .1))) / np.sqrt(self.size)
            exact = candidate.distance / np.sqrt(self.size)
            distance = .75 * elastic + .25 * exact
            if self.match_amplitude:
                distance += .35 * min(2., abs(np.log(float(logs.std()) / self.volatility)))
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
