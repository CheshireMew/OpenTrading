"""Paced scoring of USDT perpetuals and spot-only instruments."""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Literal

from app.contracts.dto.binance.page import (
    BinanceBreakoutMonitorItemResponse,
    BinanceMarketPairResponse,
    BinanceMarketPairsResponse,
    BinanceMarketScoresResponse,
)
from app.domain.market.binance_score_windows import (
    FIVE_MINUTES, WINDOW_BARS, frequent_gaps, frequent_narrow_bars, score_windows as score_windows,
)
from app.infra.market_data.binance_api import BinanceRateLimited
from utils.logger import logger

from .binance_breakout_monitor import BinanceBreakoutMonitor
from .binance_market_linkage import BinanceMarketLinkage
from .binance_monitor_oi import MonitorOpenInterest
from .binance_monitor_pairs import eligible, monitor_pairs
from .binance_monitor_windows import BinanceMonitorWindows
from .binance_score_queue import ScoreQueue
from .binance_spot_market import BinanceSpotMarketService
from .binance_turnover import history_end_ms
from .binance_usdm_market import BinanceUsdmMarketService

ScoreResult = BinanceBreakoutMonitorItemResponse | Literal["illiquid", "below_normal", "unverified"] | None


@dataclass(slots=True)
class ScoreEntry:
    revision: int
    refresh_at: float
    item: ScoreResult


class BinanceMarketScores:
    REFRESH_SECONDS = 5 * 60
    RETRY_SECONDS = 60

    def __init__(self, spot: BinanceSpotMarketService, usdm: BinanceUsdmMarketService, *, store=None, oi=None, windows=None):
        self._spot = spot
        self._usdm = usdm
        self._pairs: dict[str, BinanceMarketPairResponse] = {}
        self._equity_contracts: dict[str, str] = {}
        self._views: dict[str, tuple[dict[str, float], float]] = {}
        self._thresholds = {"crypto": 5.0, "tradfi": 5.0}
        self._dirty = False
        self._results: dict[str, ScoreEntry] = {}
        self.windows = windows if windows is not None else BinanceMonitorWindows(store)
        self.queue = ScoreQueue(self._run_one, self._eligible)
        self.interest = MonitorOpenInterest(oi, self._eligible, lambda key: key in self._pairs)
        self.linkage = BinanceMarketLinkage(
            spot, usdm, self.queue.budgets, lambda: bool(self.queue.pending), self.windows.store
        )
        self._closed = False
        self._origin = self._revision = time.time_ns() // 1000

    def monitor_keys(self) -> set[str]:
        return {key for key, pair in self._pairs.items() if pair.asset_class == "crypto"}

    def update_pairs(self, response: BinanceMarketPairsResponse) -> None:
        if self._closed:
            return
        pairs, self._equity_contracts = monitor_pairs(response, self._pairs, self._equity_contracts)
        end_ms = history_end_ms()
        for key, pair in pairs.items():
            history = self.windows.turnover.get(key)
            if history and history.end_ms == end_ms:
                pair.turnover_comparison = history.compare(pair)
            elif history:
                self.windows.turnover.pop(key, None)
        thresholds = {value for limits, _ in self._views.values() for value in limits.values()}
        for key, old in self._pairs.items():
            if key not in pairs:
                self._results.pop(key, None)
                self.windows.forget(key)
                self.linkage.seeds.pop(key, None)
                self.interest.values.pop(key, None)
            elif pairs[key].tick_size != old.tick_size:
                # Recheck the cached bars if the exchange changes the tick.
                self._results.pop(key, None)
            elif key in self._results:
                pairs[key].frequent_gaps = self._results[key].item == "illiquid"
                # A view opened while the pair was below its threshold may
                # have advanced its cursor without ever receiving this result.
                before = abs(old.price_change_pct or 0)
                after = abs(pairs[key].price_change_pct or 0)
                recovered = (old.low_volume or old.coarse_tick) and not (pairs[key].low_volume or pairs[key].coarse_tick)
                if recovered or any(before <= threshold < after for threshold in thresholds):
                    self._revision += 1
                    self._results[key].revision = self._revision
        self._pairs = pairs
        self._dirty = True

    def _eligible(self, key: str, limits: dict[str, float] | None = None) -> bool:
        pair = self._pairs.get(key)
        thresholds = self._thresholds if limits is None else limits
        return eligible(pair, thresholds)

    def _schedule(self, thresholds: dict[str, float], priority: tuple[str, ...]) -> None:
        self._thresholds = thresholds
        self._dirty = False
        self.queue.reschedule(self._pairs, self._results, priority, self.interest.request)

    def changes(self, since: int, *, min_change_pct: float = 5.0, view_id: str = "", asset_class: str = "all",
                priority: tuple[str, ...] = ()) -> BinanceMarketScoresResponse:
        # Different tabs may use different thresholds. Share overlapping work
        # and only count results requested by this tab.
        now = time.monotonic()
        self._views = {key: view for key, view in self._views.items() if view[1] > now}
        requested = {kind: min_change_pct for kind in ("crypto", "tradfi") if asset_class in ("all", kind)}
        self._views[view_id] = (requested, now + 10)
        thresholds = {}
        for limits, _ in self._views.values():
            for kind, value in limits.items():
                thresholds[kind] = min(value, thresholds.get(kind, value))
        retry = any(entry.item == "unverified" and entry.refresh_at <= now and key not in self.queue.pending and self._eligible(key, thresholds)
                    for key, entry in self._results.items())
        if not self._closed and (self._dirty or thresholds != self._thresholds or not since or priority or retry):
            self._schedule(thresholds, priority)
        reset = not self._origin <= since <= self._revision
        items, unavailable, illiquid, unverified = [], [], [], []
        comparisons = {}
        for key, result in self._results.items():
            # These are current outstanding checks, even for a client whose
            # cursor has already advanced past the failed request.
            if result.item == "unverified" and self._eligible(key, requested):
                unverified.append(key)
                continue
            if not reset and result.revision <= since:
                continue
            if not self._eligible(key, requested):
                continue
            comparison = self._pairs[key].turnover_comparison
            if comparison:
                comparisons[key] = comparison
            if result.item == "below_normal":
                continue
            if result.item == "illiquid":
                illiquid.append(key)
            elif result.item is None:
                unavailable.append(key)
            else:
                items.append(result.item)
        return BinanceMarketScoresResponse(
            revision=self._revision, reset=reset,
            pending=sum(self._eligible(key, requested) for key in self.queue.pending),
            unverified=unverified,
            oi_changes={self._pairs[k].symbol: v for k, (_, v) in self.interest.values.items()
                        if v is not None and self._eligible(k, requested)},
            oi_pending=sum(self._eligible(k, requested) for k in self.interest.tasks),
            items=items, unavailable=unavailable, illiquid=illiquid, turnover_comparisons=comparisons,
        )

    async def _run_one(self, key: str) -> None:
        result = None
        started = time.time()
        try:
            if self._eligible(key):
                async with asyncio.timeout(12):
                    result = await self._score(key)
        except BinanceRateLimited as exc:
            self.queue.budgets[key.partition(":")[0]].pause(exc.retry_after)
        except Exception as exc:
            logger.debug("Binance scoring %s unavailable: %s", key, type(exc).__name__)
        if self._eligible(key):
            if result is None and self._pairs[key].frequent_gaps:
                result = "illiquid"
            self._pairs[key].frequent_gaps = result == "illiquid"
            self._revision += 1
            ttl = self.RETRY_SECONDS
            if result == "unverified":
                ttl = 10
            elif result:
                ttl = max(0.0, self.REFRESH_SECONDS - started % (FIVE_MINUTES // 1000) - (time.time() - started))
            self._results[key] = ScoreEntry(self._revision, time.monotonic() + ttl, result)
            if isinstance(result, BinanceBreakoutMonitorItemResponse):
                self.interest.request(key)

    async def _score(self, key: str) -> ScoreResult:
        if self.windows.store and key not in self.windows.series:
            await self.windows.restore(key, lambda identity: identity in self._pairs)
            if not self._eligible(key):
                return None
        pair = self._pairs[key]
        spot = pair.market == "spot"
        loader = self._spot if spot else self._usdm
        path = "/api/v3/klines" if spot else "/fapi/v1/klines"

        if pair.quote_volume and pair.volume_usdt is not None:
            await self.windows.load_history(key, pair, loader.client, path, self.queue.read_bars, self._eligible)
            if not self._eligible(key):
                return None
            latest = self._pairs[key]
            history = self.windows.turnover.get(key)
            if not history or history.end_ms != history_end_ms():
                return "unverified"
            latest.turnover_comparison = history.compare(latest)
            if latest.turnover_comparison and latest.turnover_comparison.below_normal:
                return "below_normal"

        window = await self.windows.load_window(key, pair, loader.client, path, self.queue.read_bars, self._eligible)
        if window is None or not self._eligible(key):
            return None
        latest = self._pairs[key]
        if latest.turnover_comparison and latest.turnover_comparison.below_normal:
            return "below_normal"
        raw, short, hourly = window
        source_rows = raw
        now_ms = int(time.time() * 1000)
        # A truncated initial response must not pin a short indicator history
        # in the cache. Such pairs can still be scored with the data available.
        if len(hourly["items"]) == WINDOW_BARS and 0 <= now_ms - int(raw[-1][0]) <= FIVE_MINUTES:
            await self.windows.remember(key, raw, hourly["items"])
            if not self._eligible(key):
                return None
            latest = self._pairs[key]
            raw = self.windows.series[key].preview
        if frequent_gaps(raw, now_ms) or frequent_narrow_bars(raw, now_ms, latest.tick_size):
            return "illiquid"
        item = {**latest.model_dump(), "market_label": "现货" if spot else "U 本位"}
        BinanceBreakoutMonitor.apply_klines(item, short, hourly, interval="5m")
        if item.get("follow_status") == "数据不足":
            return None
        if latest.asset_class == "crypto":
            self.linkage.seed(key, source_rows if len(source_rows) > len(raw) else raw)
        return BinanceBreakoutMonitorItemResponse.model_validate(item)

    async def shutdown(self) -> None:
        self._closed = True
        await self.linkage.shutdown()
        await asyncio.gather(self.queue.shutdown(), self.interest.shutdown())
        self.windows.clear()
