"""Exchange candle windows shared by chart previews and the market monitor."""
from __future__ import annotations

import asyncio
import time
from dataclasses import asdict, dataclass

from app.domain.market.binance_score_windows import (
    FIVE_MINUTES, FULL_REQUEST, HISTORY_BARS, HOUR, PREVIEW_BARS, WINDOW_BARS, score_windows,
)
from app.domain.market.candles import current_candle_open_ms
from app.infra.executor import run_database
from app.infra.market_data.binance_api import BinanceRateLimited
from app.infra.market_data.exchange import MarketDataError
from utils.logger import logger

from .binance_turnover import HISTORY_DAYS, TurnoverHistory, history_end_ms
from .history_range_coordinator import merge_ohlcv_rows


@dataclass(slots=True)
class ScoreHistory:
    # Keep Binance trade counts for gap checks, but not all 960 raw rows.
    recent: list
    hourly: list[dict]
    preview: list

    def request_limit(self, current_open: int) -> int:
        elapsed = (current_open - int(self.recent[-1][0])) // FIVE_MINUTES
        # Re-read the forming candle and one closed candle. The extra row
        # also covers a 5m boundary crossed while the request is in flight.
        if elapsed < 0:
            return FULL_REQUEST
        # Older disk snapshots kept only 287 closed candles. Fill the
        # additional history once without reloading the entire 80 hours.
        if len(self.preview) + elapsed < HISTORY_BARS:
            return HISTORY_BARS
        return min(elapsed + 2, FULL_REQUEST)

    def extend(self, tail: list, current_open: int) -> list:
        if not tail or int(tail[0][0]) > int(self.recent[-1][0]) or int(tail[-1][0]) < current_open:
            raise ValueError("Incomplete 5m update")
        # Never fill a hole with an old, unconfirmed close.
        return merge_ohlcv_rows(self.recent[:-1], tail)[-FULL_REQUEST:]


class BinanceMonitorWindows:
    def __init__(self, store=None):
        self.store = store
        self.turnover: dict[str, TurnoverHistory] = {}
        self.series: dict[str, ScoreHistory] = {}

    def forget(self, key):
        self.series.pop(key, None)
        self.turnover.pop(key, None)

    def clear(self):
        self.series.clear()
        self.turnover.clear()

    async def load_history(self, key: str, pair, client, path: str, read_bars, eligible) -> None:
        end_ms = history_end_ms()
        cached = self.turnover.get(key)
        if cached and cached.end_ms == end_ms:
            return
        try:
            async with asyncio.timeout(4):
                bars = await read_bars(
                    key, client, path, params={"symbol": pair.symbol, "interval": "1d", "limit": HISTORY_DAYS,
                                  "endTime": end_ms - 1}, ttl=86_400,
                )
            if isinstance(bars, list) and eligible(key):
                sample = TurnoverHistory.from_bars(bars, end_ms)
                # A successful empty range is possible for a new listing.
                # Treat a malformed non-empty response as a failed read.
                if not bars or sample.days:
                    self.turnover[key] = sample
        except BinanceRateLimited:
            raise
        except (TimeoutError, MarketDataError, ValueError) as exc:
            logger.debug("Daily turnover unavailable for %s: %s", key, type(exc).__name__)

    async def load_window(
        self, key: str, pair, client, path: str, read_bars, eligible,
    ) -> tuple[list, dict, dict] | None:
        async def fetch(limit: int) -> list:
            return await read_bars(
                key, client, path, params={"symbol": pair.symbol, "interval": "5m", "limit": limit}, use_cache=False,
            )

        previous = self.series.get(key)
        current_open = current_candle_open_ms(int(time.time() * 1000), "5m")
        if previous and (limit := previous.request_limit(current_open)) < FULL_REQUEST:
            tail = await fetch(limit)
            try:
                rows = previous.extend(tail, current_open)
                short, hourly = score_windows(rows, previous.hourly)
                return rows, short, hourly
            except (IndexError, TypeError, ValueError):
                # A missing or malformed overlap needs a fresh window. Network
                # errors and rate limits still go through the normal retry path.
                if not eligible(key):
                    return None
        rows = await fetch(FULL_REQUEST)
        short, hourly = score_windows(rows)
        return rows, short, hourly

    async def restore(self, key: str, listed) -> None:
        now = int(time.time() * 1000)
        try:
            data = await run_database(lambda: self.store.read(key, now - FULL_REQUEST * FIVE_MINUTES))
            if not data or not listed(key):
                return
            preview, hourly = data["bars"], data["hours"]
            if len(preview) < WINDOW_BARS or not hourly or preview[-1][0] >= current_candle_open_ms(now, "5m"):
                return
            if any(b[0] - a[0] != FIVE_MINUTES for a, b in zip(preview, preview[1:])):
                return
            if data["turnover"]:
                history = TurnoverHistory(**data["turnover"])
                if history.end_ms == history_end_ms():
                    self.turnover[key] = history
            self.series[key] = ScoreHistory(preview[-WINDOW_BARS:], hourly, preview)
        except Exception as exc:
            logger.debug("Binance window read failed for %s: %s", key, type(exc).__name__)

    async def remember(self, key: str, raw: list, hourly: list[dict]) -> None:
        previous = self.series.get(key)
        preview = raw[-HISTORY_BARS:]
        if previous and len(preview) < HISTORY_BARS:
            preview = merge_ohlcv_rows(previous.preview, preview)[-HISTORY_BARS:]
        self.series[key] = ScoreHistory(raw[-WINDOW_BARS:], hourly, preview)
        if not self.store:
            return
        # Neither the current 5m candle nor its hour is final. Rebuild both
        # from the overlapping tail after a process restart.
        history = self.turnover.get(key)
        live = int(raw[-1][0])
        payload = {"bars": preview[:-1], "hours": [r for r in hourly if r["open_time"] + HOUR <= live],
                   "turnover": asdict(history) if history else None}
        try:
            await run_database(lambda: self.store.save(key, int(preview[-2][0]), payload))
        except Exception as exc:
            logger.debug("Binance window write failed for %s: %s", key, type(exc).__name__)

    def chart_history(self, market: str, symbol: str, current_open: int, limit: int) -> list:
        """Only return a complete closed prefix for this exact venue's live chart."""
        cached = self.series.get(f"{market}:{symbol}")
        if not cached or not 1 < limit <= PREVIEW_BARS or len(cached.preview) < limit:
            return []
        rows = cached.preview[-limit:-1]
        if int(rows[-1][0]) != current_open - FIVE_MINUTES:
            return []
        return [[int(r[0]), *map(float, r[1:6])] for r in rows]
