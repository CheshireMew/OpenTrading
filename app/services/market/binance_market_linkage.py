"""Request-driven background backfill. Never block quotes, scores or charts."""
from __future__ import annotations

import asyncio
import math
import re
import time
from collections import OrderedDict
from dataclasses import dataclass

from app.contracts.dto.binance.page import BinanceLinkageResponse
from app.domain.market.binance_linkage import BTC, STEP, WEEK, LinkageMatrix
from app.domain.market.binance_shapes import ShapeMatrix
from app.domain.market.symbol_catalog import crypto_storage_symbol
from app.infra.executor import run_compute, run_database
from app.infra.market_data.binance_api import BinanceRateLimited
from config import settings
from utils.logger import logger

from .binance_monitor_requests import kline_weight


@dataclass
class Window:
    first: int
    closes: list[float]

    @property
    def end(self):
        return self.first + len(self.closes) * STEP


def _merge(window: Window | None, rows: list, end: int) -> Window:
    # Only trust consecutive closed observations. Fill missing prefixes from
    # the exchange, never create a zero return by carrying a close forward.
    first = end - (WEEK + 1) * STEP
    # Warm path: reuse the contiguous prefix without parsing the 7-day
    # history or materializing a timestamp dictionary on each update.
    if window and window.end <= end and window.first <= first and window.end > first:
        needed = (end - window.end) // STEP
        if not needed:
            return window
        if len(rows) >= needed and all(int(r[0]) == window.end + i * STEP for i, r in enumerate(rows[-needed:])):
            tail = [float(r[4]) for r in rows[-needed:]]
            if all(math.isfinite(v) and v > 0 for v in tail):
                return Window(first, window.closes[(first - window.first) // STEP:] + tail)
    values = {}
    if window and window.end <= end:
        values.update((window.first + i * STEP, v) for i, v in enumerate(window.closes))
    for row in rows:
        stamp, close = int(row[0]), float(row[4])
        if first <= stamp < end and stamp % STEP == 0 and math.isfinite(close) and close > 0:
            values[stamp] = close
    tail = max(values, default=first - STEP) + STEP
    start = tail
    while start > first and start - STEP in values:
        start -= STEP
    return Window(start, [values[t] for t in range(start, tail, STEP)])


class BinanceMarketLinkage:
    def __init__(self, spot, usdm, budgets, busy, store=None):
        self.clients = {"spot": spot, "usdm": usdm}
        self.budgets, self.busy, self.store = budgets, busy, store
        self.seeds: dict[str, list] = {}
        self.windows: dict[str, Window] = {}
        self.demand: dict[str, float] = {}
        self.insufficient: dict[str, int] = {}
        self.failed: dict[str, float] = {}
        self.matrix: LinkageMatrix | None = None
        self.shapes: ShapeMatrix | None = None
        self.shape_lock = asyncio.Lock()
        self.revision = time.time_ns() // 1000
        self.cache = OrderedDict()
        self.task: asyncio.Task | None = None
        self.closed = False

    def seed(self, key, rows):
        # O(1) on the scoring path. The last exchange bar is still forming.
        self.seeds[key] = rows

    def _needed(self, key, end):
        return (self.insufficient.get(key, 0) < end and self.failed.get(key, 0) <= time.monotonic()
                and not (self.matrix and self.matrix.as_of == end and key in self.matrix.index))

    async def snapshot(self, requested: list[str], since: int, *, shapes: bool = False):
        keys = tuple(dict.fromkeys(k for k in requested if re.fullmatch(r"(spot|usdm):[\w-]{1,40}USDT", k)))
        end = int(time.time() * 1000) // STEP * STEP
        now = time.monotonic()
        wanted = tuple(dict.fromkeys((BTC, *keys))) if keys else ()
        for key in wanted:
            self.demand[key] = now + 35
        waiting = {k for k in wanted if self._needed(k, end)}
        if waiting and not self.closed and (self.task is None or self.task.done()):
            self.task = asyncio.create_task(self._run(end), name="binance-market-linkage")
        matrix, revision = self.matrix, self.revision
        failed = [k for k in wanted if self.failed.get(k, 0) > now]
        short = [k for k in wanted if self.insufficient.get(k, 0) >= end]
        if BTC in failed or BTC in short:
            failed, waiting = list(keys), set()
        items = None
        if matrix and matrix.as_of == end:
            if since != revision:
                cache_key = (revision, keys, shapes)
                if cache_key not in self.cache:
                    result = await run_compute(lambda: matrix.select(keys))
                    if shapes and len(result[0]) > 1:
                        await self._attach_shapes(matrix, result[0])
                    self.cache[cache_key] = result
                    if len(self.cache) > 6:
                        self.cache.popitem(last=False)
                items, flat = self.cache[cache_key]
                short.extend(flat)
        else:
            # Keep the previous snapshot on the client until the new BTC
            # benchmark is ready. Its timestamp remains visible there.
            revision = 0
        return BinanceLinkageResponse(revision=revision, as_of=end, items=items, insufficient=short,
                                      failed=failed, pending=len(waiting))

    async def _attach_shapes(self, matrix, items):
        # Only the focus projection opts in. Reuse its closed prices, even
        # when the global matrix is republished as unrelated names arrive.
        keys = [row["key"] for row in items]
        async with self.shape_lock:
            previous = self.shapes
            if previous and previous.as_of == matrix.as_of and previous.keys == tuple(sorted(keys)):
                current = previous
            else:
                current = await run_compute(lambda: ShapeMatrix(matrix, keys, previous))
                if not previous or current.as_of >= previous.as_of:
                    self.shapes = current
        for row in items:
            row["shapes"] = current.matches[row["key"]]

    async def _fetch(self, key: str, start: int, stop: int):
        venue, _, symbol = key.partition(":")
        budget = self.budgets[venue]
        limit = min(1000, (stop - start) // STEP)
        cost = kline_weight(venue, limit)
        # Leave headroom for the next normal quote/score refresh.
        while self.busy() or budget.delay(cost + budget.capacity // 4):
            await asyncio.sleep(.25)
            if self.demand.get(key, 0) < time.monotonic():
                return []
        await budget.acquire(cost)
        path = "/api/v3/klines" if venue == "spot" else "/fapi/v1/klines"
        params = dict(symbol=symbol, interval="5m", endTime=stop - 1, limit=limit)
        try:
            async with asyncio.timeout(12):
                return await self.clients[venue].client.get_json(path, params=params, use_cache=False)
        except BinanceRateLimited as exc:
            budget.pause(exc.retry_after)
            raise

    async def _load(self, key: str, end: int):
        start = end - (WEEK + 1) * STEP
        cached = self.windows.get(key)
        if cached is None and self.store:
            try:
                saved = await run_database(lambda: self.store.read("link:" + key, start - STEP))
                if saved:
                    cached = Window(**saved)
            except Exception as exc:
                logger.debug("Linkage cache read %s: %s", key, type(exc).__name__)
        seed = self.seeds.get(key, [])
        window = _merge(cached, seed[:-1], end)
        read_history = getattr(self.store, "read_history", None)
        if read_history and len(window.closes) < WEEK + 1:
            # Ask the chart store only for the missing part. This read never
            # requests remote history or writes synthesized bars to the chart.
            venue, _, symbol = key.partition(":")
            storage = crypto_storage_symbol("binance", venue, symbol, "USDT", default_exchange_id=settings.EXCHANGE_ID)
            left = start if window.first > start else window.end
            right = window.first if window.end == end else end
            try:
                local = await run_database(lambda: read_history(storage, "5m", left, right - 1))
                if local:
                    window = _merge(window, local, end)
            except Exception as exc:
                logger.debug("Linkage chart cache %s: %s", key, type(exc).__name__)
        if not window.closes or window.end < end:
            rows = await self._fetch(key, window.end, end)
            window = _merge(window, rows, end)
            if window.end != end or not window.closes:
                raise ValueError("Missing latest closed bar")
        while window.first > start:
            stop = window.first
            rows = await self._fetch(key, start, stop)
            window = _merge(window, rows, end)
            if window.first >= stop:
                if not rows and self.demand.get(key, 0) >= time.monotonic():
                    self.insufficient[key] = window.first + (WEEK + 1) * STEP - STEP
                    break
                raise ValueError("Non-contiguous linkage data")
        self.windows[key] = window
        if self.seeds.get(key) is seed:
            self.seeds.pop(key, None)
        self.failed.pop(key, None)
        if self.store and (not cached or cached.end < end or cached.first > window.first):
            try:
                await run_database(lambda: self.store.save("link:" + key, end - STEP, vars(window)))
            except Exception as exc:
                logger.debug("Linkage cache write %s: %s", key, type(exc).__name__)

    async def _safe_load(self, key, end):
        try:
            await self._load(key, end)
        except Exception as exc:
            self.failed[key] = time.monotonic() + 30
            logger.debug("Linkage data unavailable for %s: %s", key, type(exc).__name__)

    async def _run(self, end):
        # One writer across all views. Publish batches, with focus rows first.
        last_publish = time.monotonic()
        dirty = False
        while int(time.time() * 1000) // STEP * STEP == end:
            now = time.monotonic()
            self.demand = {k: until for k, until in self.demand.items() if until >= now}
            if not self.demand or self.failed.get(BTC, 0) > now or self.insufficient.get(BTC, 0) >= end:
                return
            if self.busy():
                await asyncio.sleep(.15)
                continue
            todo = [k for k in self.demand if self._needed(k, end)
                    and (k not in self.windows or self.windows[k].end != end)]
            if todo:
                await asyncio.gather(*(self._safe_load(k, end) for k in todo[:4]))
                dirty = True
                if len(todo) > 4 and time.monotonic() - last_publish < 1:
                    continue
            ready = {k: w.closes for k, w in self.windows.items()
                     if w.end == end and len(w.closes) == WEEK + 1}
            if BTC in ready and (dirty or not self.matrix or self.matrix.as_of != end):
                self.matrix = await run_compute(lambda: LinkageMatrix(end, ready, self.matrix))
                self.revision += 1
                self.cache.clear()
                last_publish, dirty = time.monotonic(), False
            if not todo:
                return

    async def shutdown(self):
        self.closed = True
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        self.seeds.clear()
        self.windows.clear()
        self.cache.clear()
        self.matrix = None
        self.shapes = None
