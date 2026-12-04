"""Chart pattern search jobs share the chart's venue routing and candle store."""

from __future__ import annotations

import asyncio
import math
import time
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import Event
from uuid import uuid4
from zoneinfo import ZoneInfo

import numpy as np

from app.contracts.chart_patterns import PatternMatch, PatternSearchJob, PatternSearchRequest, PatternSearchResult
from app.contracts.chart_workspace import ChartBar, ChartSymbol
from app.domain.chart_patterns import PatternMatcher, PatternSearchCancelled, chart_bars
from app.domain.market.candles import candle_end_ms, current_candle_open_ms
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.chart_intervals import interval_bounds, shift_interval
from app.services.chart_custom_intervals import supports_timeframe
from app.infra.executor import run_compute
from app.infra.market_calendar import session_dates
from utils.logger import logger

DAY = 86_400_000
HISTORY_BATCH = 16_000
RESULT_REUSE_SECONDS = 60


@dataclass(slots=True)
class HistoryBlock:
    rows: np.ndarray
    end: int
    source: str
    expires: float


def advance(stamp: int, timeframe: str, count: int) -> int:
    if timeframe.endswith("M") or timeframe.endswith(("m", "h")) and DAY % timeframe_to_milliseconds(timeframe):
        return shift_interval(stamp, timeframe, count)
    return stamp + count * timeframe_to_milliseconds(timeframe)


def valid_bar(bar: ChartBar, cutoff: int) -> bool:
    return (
        bar.closed
        and bar.closeTime <= cutoff
        and bar.closeTime > bar.time
        and all(math.isfinite(value) and value > 0 for value in (bar.open, bar.high, bar.low, bar.close))
    )


def discontinuities(bars: list[ChartBar], info: ChartSymbol, timeframe: str) -> list[bool]:
    """Closed sessions aren't holes. Missing candles inside sessions are holes."""
    if len(bars) < 2:
        return []
    gaps = [right.time != left.closeTime for left, right in zip(bars, bars[1:])]
    if info.market in {"stock", "etf", "fx", "commodity"}:
        from app.services.chart_replay_coverage import daily_replay_coverage, index_replay_coverage

        for index, (left, right) in enumerate(zip(bars, bars[1:])):
            if not gaps[index]:
                continue
            if timeframe.endswith(("d", "w", "M")):
                coverage = daily_replay_coverage(info, timeframe, left.closeTime, right.time, [], 1000)
            else:
                coverage = index_replay_coverage(info, left.closeTime, right.time, [], 1000)
            gaps[index] = not coverage.complete
        return gaps
    if not any(gaps) or info.market not in {"index", "fx", "commodity"} or timeframe.endswith(("w", "M")):
        return gaps
    zone = ZoneInfo(info.timezone)
    first = datetime.fromtimestamp(bars[0].time / 1000, zone).date() - timedelta(days=1)
    last = datetime.fromtimestamp(bars[-1].time / 1000, zone).date() + timedelta(days=1)
    calendar_market = "US"
    if info.market == "index":
        from app.domain.market.index_catalog import INDEX_CATALOG

        instrument = INDEX_CATALOG.get(info.symbol)
        calendar_market = instrument.market if instrument else "US"
        if info.symbol == "US_DXY":
            calendar_market = "ICEUS"
    _, sessions, _ = session_dates(calendar_market, first, last)
    expected_days: list[int] = []
    trading_spans: list[tuple[int, int]] = []
    duration = timeframe_to_milliseconds(timeframe)
    offset = int(info.metadata.get("candle_offset_ms", {}).get(timeframe, 0))
    for day in sessions:
        date = datetime.fromisoformat(day)
        if timeframe == "1d":
            expected_days.append(int(date.replace(tzinfo=timezone.utc).timestamp() * 1000))
            continue
        for span in info.session.split(":")[0].split(","):
            if "-" not in span:
                continue
            start, end = span.split("-")
            left = date.replace(hour=int(start[:2]), minute=int(start[2:]), tzinfo=zone)
            right = date.replace(hour=int(end[:2]), minute=int(end[2:]), tzinfo=zone)
            if left >= right:
                left -= timedelta(days=1)
            stamp, stop = int(left.timestamp() * 1000), int(right.timestamp() * 1000)
            stamp = (stamp - offset) // duration * duration + offset
            trading_spans.append((stamp, stop))
    # Compare session spans arithmetically; even a multi-year cache hole must
    # not materialize millions of missing minute timestamps in memory.
    trading_spans.sort()
    span_ends = [right for _, right in trading_spans]
    import bisect

    for index, (left, right) in enumerate(zip(bars, bars[1:])):
        if gaps[index]:
            following = candle_end_ms(left.time, timeframe)
            if timeframe == "1d":
                position = bisect.bisect_left(expected_days, following)
                gaps[index] = position < len(expected_days) and expected_days[position] < right.time
            else:
                gaps[index] = False
                position = bisect.bisect_right(span_ends, following)
                for begin, finish in trading_spans[position:]:
                    if begin >= right.time:
                        break
                    expected = begin + max(0, (following - begin + duration - 1) // duration) * duration
                    if expected < min(finish, right.time):
                        gaps[index] = True
                        break
    return gaps


class PatternSearchCapacityError(ValueError):
    pass


class ChartPatternSearch:
    def __init__(self, market):
        self.market = market
        self.jobs: dict[str, PatternSearchJob] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.stops: dict[str, Event] = {}
        self.computing: set[str] = set()
        self.closed = False
        self.history: OrderedDict[tuple[str, str, int], HistoryBlock] = OrderedDict()
        self.history_bytes = 0
        self.reuse_until: dict[str, float] = {}

    async def create(self, request: PatternSearchRequest) -> PatternSearchJob:
        if self.closed:
            raise ValueError("走势搜索服务已关闭")
        # Completed jobs already retain a bounded result. Reuse one briefly
        # without another history read or CPU scan, including a fresh job id
        # so cancelling this request cannot affect another visitor's job.
        now = int(time.time() * 1000)
        previous = next(
            (
                job
                for job in reversed(self.jobs.values())
                if job.status == "completed"
                and job.request == request
                and self.reuse_until.get(job.id, 0) > time.monotonic()
            ),
            None,
        )
        if previous is not None:
            job = previous.model_copy(update={"id": uuid4().hex, "created_at": now})
            until = self.reuse_until[previous.id]
            self._prune_jobs(now)
            self.jobs[job.id] = job
            self.reuse_until[job.id] = until
            return job.model_copy(deep=True)
        if len(self.tasks) >= 2:
            raise PatternSearchCapacityError("已有两项走势搜索正在运行，请稍后重试")
        info = await self.market.resolve(request.symbol)
        if (
            info.market not in {"spot", "usdm"}
            or info.symbol.upper().replace("-", "").replace("/", "") != "BTC" + info.currency.upper()
        ):
            raise ValueError("相似走势目前仅对 BTC 开放")
        if not supports_timeframe(info, request.timeframe):
            raise ValueError("当前品种不支持所选周期")
        # Resolve may await catalogue I/O; capacity must be checked again.
        if len(self.tasks) >= 2:
            raise PatternSearchCapacityError("已有两项走势搜索正在运行，请稍后重试")
        self._prune_jobs(now)
        job = PatternSearchJob(id=uuid4().hex, status="queued", request=request, created_at=now)
        self.jobs[job.id] = job
        self.stops[job.id] = Event()
        self.tasks[job.id] = asyncio.create_task(self._run(job, info))
        self.tasks[job.id].add_done_callback(lambda _task: (self.tasks.pop(job.id, None), self.stops.pop(job.id, None)))
        return job.model_copy(deep=True)

    def _prune_jobs(self, now):
        for key, job in list(self.jobs.items()):
            if key not in self.tasks and now - job.created_at > 3_600_000:
                self.jobs.pop(key, None)
                self.reuse_until.pop(key, None)
        while len(self.jobs) >= 8:
            previous = next((key for key in self.jobs if key not in self.tasks), None)
            if previous is None:
                break
            self.jobs.pop(previous, None)
            self.reuse_until.pop(previous, None)

    def get(self, key: str) -> PatternSearchJob:
        if key not in self.jobs:
            raise KeyError(key)
        return self.jobs[key].model_copy(deep=True)

    def cancel(self, key: str) -> PatternSearchJob:
        job = self.jobs.get(key)
        if job is None:
            raise KeyError(key)
        if key in self.tasks:
            self.stops[key].set()
            job.status = "cancelled"
            # Let a running CPU page observe its stop flag before releasing capacity.
            if key not in self.computing:
                self.tasks[key].cancel()
        return job.model_copy(deep=True)

    async def close(self):
        self.closed = True
        for key in list(self.tasks):
            self.cancel(key)
        await asyncio.gather(*list(self.tasks.values()), return_exceptions=True)
        self.history.clear()
        self.history_bytes = 0
        self.reuse_until.clear()

    async def _history_page(self, info, timeframe, start, end):
        """Keep compact validated columns, and append only a newly closed tail."""
        key = (info.id, timeframe, start)
        cached = self.history.get(key)
        if cached is not None and cached.expires <= time.monotonic():
            self.history_bytes -= cached.rows.nbytes
            self.history.pop(key, None)
            cached = None
        fetch_start = cached.end if cached else start
        if cached is None or cached.end < end:
            loader = getattr(self.market, "pattern_history", None)
            values = await loader(info, timeframe, fetch_start, end) if loader else None
            source = info.exchange
            if values is None or not len(values):
                page = await self.market.bars(info.id, timeframe, HISTORY_BATCH, fetch_start, end - 1)
                values = await run_compute(
                    lambda: np.asarray(
                        [
                            [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, bar.closeOnly]
                            for bar in page.bars
                            if fetch_start <= bar.time < end and valid_bar(bar, end)
                        ],
                        dtype=np.float64,
                    ).reshape(-1, 8)
                )
                source = page.source
            if cached is not None:
                values = np.concatenate((cached.rows, values))
            latest = self.history.get(key)
            if latest is not None and latest.end >= end:
                cached = latest
            else:
                old = self.history.pop(key, None)
                if old is not None:
                    self.history_bytes -= old.rows.nbytes
                cached = HistoryBlock(values, end, cached.source if cached else source, time.monotonic() + 600)
                self.history[key] = cached
                self.history_bytes += values.nbytes
            while self.history_bytes > 96 * 1024 * 1024 or len(self.history) > 128:
                _, old = self.history.popitem(last=False)
                self.history_bytes -= old.rows.nbytes
        if key in self.history:
            self.history.move_to_end(key)
        count = min(np.searchsorted(cached.rows[:, 0], end), np.searchsorted(cached.rows[:, 6], end, side="right"))
        rows = cached.rows[:count]
        return HistoryBlock(rows, end, cached.source, cached.expires)

    async def _query(self, request, cutoff):
        result = await self.market.replay_bars(
            request.symbol,
            request.timeframe,
            501 if request.start is not None else request.bars + 2,
            request.start,
            cutoff,
        )
        bars = sorted(
            {
                bar.time: bar
                for bar in result.bars
                if valid_bar(bar, cutoff) and (request.start is None or bar.time >= request.start)
            }.values(),
            key=lambda bar: bar.time,
        )
        if request.start is None:
            bars = bars[-request.bars :]
            if len(bars) != request.bars:
                raise ValueError("所选时间之前没有足够的已收盘 K 线，请缩短走势长度")
        if not 12 <= len(bars) <= 500:
            raise ValueError("请选择 12 至 500 根已收盘 K 线")
        return bars

    async def _compute(self, job, action):
        self.computing.add(job.id)
        try:
            return await run_compute(action)
        finally:
            self.computing.discard(job.id)

    async def _run(self, job: PatternSearchJob, info: ChartSymbol):
        stop = self.stops[job.id]
        pending = deque()
        try:
            job.status = "running"
            request = job.request
            cutoff = min(request.end, job.created_at)
            query = await self._query(request, cutoff)
            if stop.is_set():
                raise PatternSearchCancelled()
            if any(await self._compute(job, lambda: discontinuities(query, info, request.timeframe))):
                raise ValueError("所选走势包含缺失 K 线，请换一段连续行情")
            upper = min(query[0].time, request.search_end or query[0].time)
            lower = max(0, request.search_start if request.search_start is not None else upper - 365 * DAY)
            if info.exchange == "binance":
                # The bundled early BTC USD/synthetic proxy isn't Binance history.
                lower = max(lower, 1_502_928_000_000 if info.market == "spot" else 1_567_987_200_000)
            lower = max(lower, int(info.metadata.get("history_start", 0)))
            if info.market in {"spot", "usdm", "alpha", "web3"} and "1M" in info.timeframes:
                # Locate the first available month before scanning fine candles.
                # A newly listed asset must not trigger years of empty requests.
                job.progress.phase = "loading_history"
                # Binance's listing floor is already known. Starting the
                # monthly overview in 1970 made the shared store synthesize
                # decades of pre-listing months from every smaller period.
                overview_start = current_candle_open_ms(lower, "1M")
                overview = await self.market.bars(request.symbol, "1M", 1000, overview_start, upper - 1)
                # Only the month timestamp locates listing; its OHLC (which may
                # belong to an unfinished month) never enters the comparison.
                months = [bar.time for bar in overview.bars if 0 <= bar.time < upper]
                if months:
                    lower = max(lower, min(months))
            if info.session == "24x7":
                aligned, closing = interval_bounds(lower, request.timeframe)
                lower = aligned if aligned == lower else closing
            if lower >= upper:
                raise ValueError("搜索范围必须早于所选走势，且位于品种可用历史内")
            matcher = PatternMatcher(query, request.horizon, request.match_amplitude, stop)
            result = PatternSearchResult(
                symbol=info, timeframe=request.timeframe, query=query, matches=[], search_start=lower, search_end=upper
            )
            job.progress.phase = "loading_history"
            job.progress.total = upper - lower
            cursor, next_cursor, carry = lower, lower, np.empty((0, 8), dtype=np.float64)
            while cursor < upper:
                matcher.check()
                # Read a few bounded blocks ahead while ranking the current one.
                # Venue adapters retain their normal upstream page limits.
                while len(pending) < 3 and next_cursor < upper:
                    end = min(advance(next_cursor, request.timeframe, HISTORY_BATCH), upper)
                    pending.append(
                        (
                            next_cursor,
                            end,
                            asyncio.create_task(self._history_page(info, request.timeframe, next_cursor, end)),
                        )
                    )
                    next_cursor = end
                cursor, end, task = pending.popleft()
                page = await task
                rows = page.rows
                if page.source not in result.sources:
                    result.sources.append(page.source)
                combined = np.concatenate((carry, rows)) if len(carry) else rows
                breaks = combined[1:, 0] != combined[:-1, 6]
                if breaks.any() and info.market in {"index", "fx", "commodity", "stock", "etf"}:
                    breaks = await self._compute(
                        job, lambda: discontinuities(chart_bars(combined), info, request.timeframe)
                    )
                result.skipped_gaps += int(np.count_nonzero(breaks[max(0, len(carry) - 1) :]))
                if len(rows):
                    result.available_start = (
                        result.available_start if result.available_start is not None else int(rows[0, 0])
                    )
                    result.available_end = int(rows[-1, 6])
                result.examined_bars += len(rows)
                await self._compute(job, lambda: matcher.scan_rows(combined, breaks, len(carry)))
                carry = combined[-(len(query) + request.horizon - 1) :].copy()
                cursor = end
                job.progress.completed = cursor - lower
                job.progress.examined_bars = result.examined_bars
            job.progress.phase = "ranking"
            matches = await self._compute(job, lambda: matcher.finish(request.top_k))
            result.matches = [PatternMatch.model_validate(match, from_attributes=True) for match in matches]
            matcher.check()
            result.examined_windows = matcher.examined_windows
            result.partial = (
                result.skipped_gaps > 0
                or result.available_start is None
                or result.available_start > lower
                or (info.session == "24x7" and (result.available_end or 0) < upper)
            )
            job.result = result
            job.status = "completed"
            self.reuse_until[job.id] = time.monotonic() + RESULT_REUSE_SECONDS
        except (asyncio.CancelledError, PatternSearchCancelled):
            job.status = "cancelled"
        except Exception as exc:
            job.status = "failed"
            job.error = str(exc) if isinstance(exc, ValueError) else "历史走势搜索暂时失败，请重试"
            logger.warning("Chart pattern search failed: %s", exc)
        finally:
            for _, _, task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*(task for _, _, task in pending), return_exceptions=True)
            self.tasks.pop(job.id, None)
            self.stops.pop(job.id, None)
