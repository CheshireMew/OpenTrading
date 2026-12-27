"""Cache and hydrate chart history from the selected feed."""

from __future__ import annotations
import asyncio
import time
from collections import OrderedDict
from datetime import timedelta
import numpy as np
from app.services.shared_requests import SharedRequests
from app.contracts.chart_workspace import ChartBar, ChartBars, ChartMinuteHistory, ChartSymbol
from app.domain.market.candles import candle_end_ms, utc_datetime
from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.executor import run_database, run_external_io
from app.services.chart_custom_intervals import interval_symbol, custom_source, load_custom_bars, with_session_bounds
from app.services.chart_crypto_history import ChartCryptoHistory
from config import settings
from app.services.chart_gold_reference import GOLD_REFERENCE_ID
from app.services.chart_feeds import ChartFeeds
from app.services.chart_symbol_catalog import SymbolCatalog
from app.services.market.binance_market_pairs import BINANCE_API_PREFIX


def close_boundary(open_time: int, timeframe: str) -> int:
    from app.domain.market.chart_intervals import interval_bounds

    return interval_bounds(open_time, timeframe)[1]


class ChartBarService:
    def __init__(self, feeds: ChartFeeds, directory: SymbolCatalog, resolve):
        self.feeds = feeds
        self.directory = directory
        self.resolve = resolve
        self._closed = False
        self.reads = SharedRequests()
        self.bar_cache: OrderedDict[tuple, tuple[float, ChartBars]] = OrderedDict()
        self.crypto = ChartCryptoHistory(feeds, resolve)

    async def token_history(self, key: str, timeframe: str, cutoff: int):
        return await self.crypto.token_history(key, timeframe, cutoff)

    async def close(self):
        self._closed = True
        await self.reads.close()
        self.bar_cache.clear()

    async def bars(self, key: str, timeframe: str, limit=1000, start=None, end=None) -> ChartBars:
        """Share history reads across visitors; keep the changing tail short-lived."""
        if self._closed:
            raise RuntimeError("行情服务已关闭")
        now = int(time.time() * 1000)
        end = min(end if end is not None else now, now)
        latest = end >= now - 2000
        tail_window = 1000 if timeframe.endswith("s") else 60000
        identity = (key, timeframe, limit, start, ("latest", end // tail_window) if latest else end)
        cached = self.bar_cache.get(identity)
        if cached and cached[0] > time.monotonic():
            self.bar_cache.move_to_end(identity)
            return cached[1]

        async def load():
            async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                result = await self._load_bars(key, timeframe, limit, start, end)
            result = result.model_copy(update={"symbol": interval_symbol(result.symbol)})
            changing = (
                latest or not result.bars or any(not bar.closed or bar.closeTime > now for bar in result.bars)
            )
            if not changing and result.symbol.market in BINANCE_API_PREFIX:
                # A confirmed fragment with holes is still retryable.
                changing = any(a.closeTime != b.time for a, b in zip(result.bars, result.bars[1:]))
                history = result.symbol.metadata.get("history") or {}
                # Forward pages stop at the limit. A backward page is anchored
                # at the requested end even when the feed returned a full page.
                needs_tail = start is None or len(result.bars) < limit
                if history.get("missing") or (needs_tail and result.bars[-1].closeTime <= end):
                    changing = True
                if start is not None and result.bars[0].time > start:
                    changing = True
            if not self._closed:
                self.bar_cache[identity] = (
                    time.monotonic() + (min(2, tail_window / 1000) if changing else 1800),
                    result,
                )
                self.bar_cache.move_to_end(identity)
                bar_count = sum(len(value[1].bars) for value in self.bar_cache.values())
                while len(self.bar_cache) > 64 or bar_count > 32000:
                    _, expired = self.bar_cache.popitem(last=False)
                    bar_count -= len(expired[1].bars)
            return result

        return await self.reads.run(identity, load, name=f"chart-bars:{key}:{timeframe}")

    async def minute_history(self, key: str, start: int, end: int) -> ChartMinuteHistory:
        """Fetch one bounded page for long Pine lookbacks, preserving real gaps."""
        minute = 60_000
        now = int(time.time() * 1000)
        if start < 0 or start % minute or end % minute or not 0 < end - start <= 20_000 * minute:
            raise ValueError("分钟历史需按分钟对齐，每次最多读取 20000 根")
        if end > now:
            raise ValueError("分钟历史只能读取已收盘的 K 线")

        async def load():
            async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                info = await self.resolve(key)
                if info.exchange != "binance" or info.market not in BINANCE_API_PREFIX or "1m" not in info.timeframes:
                    raise ValueError("该品种不支持批量分钟历史")
                rows = await self.crypto.shared_bars(info, "1m", (end - start) // minute, start, end - 1, now)
                return ChartMinuteHistory(
                    symbol=info,
                    rows=[row[:6] for row in rows if getattr(row, "confirmed", None) is not False],
                )

        return await self.reads.run(("minute-history", key, start, end), load, name=f"minute-history:{key}")

    async def pattern_history(self, info: ChartSymbol, timeframe: str, start: int, end: int) -> np.ndarray | None:
        """Read confirmed search columns without retrying old exchange outages.

        A chart hydrates every missing candle on demand. A full-history scan
        must not repeat that network work for each historical gap. The search
        reports those gaps and never compares a window spanning one. Empty
        blocks still use the normal acquisition path in the search service.
        """
        if self.feeds.kline_store is None or info.exchange == "hyperliquid" or info.market not in {"spot", "usdm"}:
            return None

        def load():
            base = custom_source(info, timeframe)
            if base is not None:
                from app.services.chart_custom_intervals import SourceAggregator

                raw = self.feeds.kline_store.get_range(self.crypto.storage_symbol(info), base, start, end - 1)
                aggregator = SourceAggregator(timeframe)
                for row in raw or ():
                    close = candle_end_ms(int(row[0]), base)
                    if close <= end:
                        aggregator.add(
                            ChartBar(
                                time=int(row[0]),
                                closeTime=close,
                                open=row[1],
                                high=row[2],
                                low=row[3],
                                close=row[4],
                                volume=row[5],
                                closed=True,
                            )
                        )
                bars = aggregator.result(end, strict=False)
                return np.asarray(
                    [
                        [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.closeTime, bar.closeOnly]
                        for bar in bars
                        if bar.closed
                    ],
                    dtype=np.float64,
                ).reshape(-1, 8)
            raw = self.feeds.kline_store.get_range(self.crypto.storage_symbol(info), timeframe, start, end - 1)
            if not raw:
                return np.empty((0, 8), dtype=np.float64)
            values = np.asarray(raw, dtype=np.float64)[:, :6]
            if timeframe.endswith("M"):
                closes = np.fromiter((candle_end_ms(int(stamp), timeframe) for stamp in values[:, 0]), dtype=np.float64)
            else:
                closes = values[:, 0] + timeframe_to_milliseconds(timeframe)
            valid = (
                (values[:, 0] >= start)
                & (values[:, 0] < end)
                & (closes <= end)
                & np.isfinite(values[:, 1:5]).all(axis=1)
                & (values[:, 1:5] > 0).all(axis=1)
            )
            return np.column_stack((values[valid], closes[valid], np.zeros(int(valid.sum()))))

        return await run_database(load)

    async def _load_bars(self, key: str, timeframe: str, limit=1000, start=None, end=None) -> ChartBars:
        observed_at = int(time.time() * 1000)
        info = await self.resolve(key)
        if timeframe not in info.timeframes:
            return await load_custom_bars(self, info, timeframe, limit, start, end)
        if info.id == GOLD_REFERENCE_ID:
            return await self.feeds.gold_reference.bars(timeframe, limit, start, end)
        now = int(time.time() * 1000)
        end = min(end if end is not None else now, now)
        if info.exchange == "hyperliquid":
            return await self.feeds.hyperliquid.bars(info, timeframe, limit, start, end, now)
        if info.market == "index":
            result = await self.feeds.indices.bars(info.symbol, timeframe, limit, start, end)
            return await run_external_io(
                lambda: with_session_bounds(result.model_copy(update={"observed_at": observed_at}))
            )
        if info.market in {"stock", "etf"}:
            return await self.feeds.equities.bars(info.id, timeframe, limit, start, end)
        if info.market in {"fx", "commodity"} and timeframe.endswith(("m", "h")):
            return await self.feeds.cross_assets.bars(info, timeframe, limit, start, end)
        rows = []
        source = (
            "binance-alpha" if info.market == "alpha" else "binance-web3" if info.market == "web3" else info.exchange
        )
        if info.market in {"fx", "commodity"}:
            span = max(limit * 2, 14) * 86400000
            lower = start if start is not None else end - span
            upper = min(end, lower + span) if start is not None else end
            start_day = utc_datetime(lower).date()
            end_day = min(utc_datetime(upper).date(), utc_datetime(now).date() - timedelta(days=1))
            if start_day > end_day:
                return ChartBars(symbol=info, timeframe=timeframe, bars=[], source=source)
        if info.market in {"fx", "commodity"}:
            if self.feeds.daily_history is None:
                raise ValueError("日线行情服务尚未就绪")
            snapshot = await self.feeds.daily_history.snapshot(info.symbol, start_day, end_day)
            # Sina quotes COMEX copper in cents/lb; the chart's contract and
            # Yahoo intraday feed use dollars/lb. Project cached evidence too.
            price_scale = 0.01 if snapshot.provider == "akshare" and info.symbol == "HG1.COMEX" else 1.0
            rows = [
                [int(bar.observed_at.timestamp() * 1000), bar.open * price_scale, bar.high * price_scale,
                 bar.low * price_scale, bar.close * price_scale, bar.volume or 0.0]
                for bar in snapshot.bars
            ]
            source = snapshot.provider
            info = info.model_copy(
                update={
                    "close_only": False,
                    "metadata": {
                        **info.metadata,
                        "source": source,
                        "source_price_scale": price_scale,
                        "source_price_unit": "US¢/lb" if price_scale != 1 else info.metadata.get("quote_unit", info.currency),
                        "snapshot_hash": snapshot.snapshot_hash,
                        "history_status": snapshot.coverage_status,
                        "source_warnings": list(snapshot.metadata.get("provider_warnings", ())),
                    },
                }
            )
            self.directory.catalog[key] = info
        elif info.market == "web3":
            rows, truncated = await self.crypto.web3_bars(info, timeframe, limit, start, end, now)
            if truncated:
                info = info.model_copy(update={"metadata": {**info.metadata, "truncated_history": timeframe}})
        else:
            history = {}
            rows = (
                await self.crypto.shared_bars(info, timeframe, limit, start, end, now, history=history)
                if self.crypto.history_ranges is not None
                else await self.crypto.fetch_rows(info, timeframe, limit, start, end)
            )
            if history:
                info = info.model_copy(update={"metadata": {**info.metadata, "history": history}})
        unique = {int(r[0]): r for r in rows if r[0] <= end and (start is None or r[0] >= start)}
        ordered = sorted(unique.items())
        selected = ordered[:limit] if start is not None else ordered[-limit:]
        bars = [
            ChartBar(
                time=t,
                open=r[1],
                high=r[2],
                low=r[3],
                close=r[4],
                volume=r[5],
                closeTime=close_boundary(t, timeframe),
                closed=close_boundary(t, timeframe) <= now and getattr(r, "confirmed", None) is not False,
            )
            for t, r in selected
        ]
        return ChartBars(symbol=info, timeframe=timeframe, bars=bars, source=source, observed_at=observed_at)
