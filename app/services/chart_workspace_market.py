from __future__ import annotations

import asyncio
import json
import time
import math
from collections import OrderedDict
from datetime import datetime, timezone, timedelta
import numpy as np
from app.infra.async_cleanup import AsyncCleanup
from app.infra.market_data.chart import ChartMarketClient
from app.infra.market_data.symbol_icons import SymbolIconClient

from app.contracts.chart_workspace import (
    ChartBar,
    ChartBars,
    ChartQuote,
    ChartSymbol,
    ReplayCoverage,
    FundingSettlement,
    FundingSettlements,
)
from app.domain.market.index_catalog import INDEX_CATALOG
from app.services.chart_daily_history import daily_chart_symbols
from app.services.chart_currency_rates import ChartCurrencyRates
from app.services.chart_pine_data import ChartPineData
from app.services.chart_pine_seeds import ChartPineSeeds
from app.domain.market.candles import candle_end_ms, current_candle_open_ms, utc_datetime
from app.domain.market.chart_intervals import has_trading_sessions
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.symbol_catalog import build_market_symbol_source
from app.domain.market.web3_chains import web3_storage_symbol
from app.infra.executor import run_database, run_external_io
from app.services.chart_custom_intervals import (
    interval_symbol,
    custom_source,
    load_custom_bars,
    with_session_bounds,
    pump_custom_bars,
)
from app.services.market.history_range_coordinator import HistoryRangeCoordinator, merge_ohlcv_rows
from config import settings
from app.infra.market_data.exchange import normalize_ohlcv
from utils.logger import logger
from app.services.chart_index_market import ChartIndexMarket
from app.services.chart_index_catalog import index_symbol
from app.services.chart_gold_reference import ChartGoldReference, GOLD_REFERENCE_ID, gold_reference_symbol
from app.services.market.stream_metrics import StreamMetrics
from app.services.chart_tick_market import ChartTickMarket
from app.services.chart_order_book import ChartOrderBookMarket
from app.services.chart_derivatives_market import ChartDerivativesMarket
from app.services.chart_equity_market import ChartEquityMarket, equity_key
from app.services.chart_cross_asset_market import ChartCrossAssetMarket
from app.domain.market.web3_chains import WEB3_CHAIN_BY_PLATFORM, is_web3_address

TIMEFRAMES = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"]


def close_boundary(open_time: int, timeframe: str) -> int:
    from app.domain.market.chart_intervals import interval_bounds

    return interval_bounds(open_time, timeframe)[1]


class ChartWorkspaceMarket:
    def __init__(self, binance, index, *, kline_store=None, daily_history=None, onchain=None):
        self.binance = binance
        self.ticks = ChartTickMarket(
            self.resolve,
            getattr(getattr(binance, "spot", None), "client", None),
            websocket=lambda url: self.http.websocket(url),
        )
        self.index = index
        self.daily_history = daily_history
        self.currencies = ChartCurrencyRates(daily_history)
        self.pine_data = ChartPineData()
        self.seeds = ChartPineSeeds()
        self.onchain = onchain
        self.indices = ChartIndexMarket(index, kline_store)
        self.equities = ChartEquityMarket()
        self.cross_assets = ChartCrossAssetMarket(kline_store)
        self.gold_reference = ChartGoldReference(getattr(binance, "usdm", None))
        self.kline_store = kline_store
        self.http = ChartMarketClient()
        self.order_books = ChartOrderBookMarket(self.resolve, self.http.websocket)
        self.derivatives = ChartDerivativesMarket(self.resolve, binance)
        self.icons = SymbolIconClient()
        self.history_ranges = HistoryRangeCoordinator(kline_store, storage_runner=run_database) if kline_store else None
        self.catalog: dict[str, ChartSymbol] = {}
        self.catalog_at = 0.0
        self._static_catalog_ready = False
        self._catalog_checked: dict[str, tuple[float, bool]] = {}
        self._catalog_tasks: dict[str, asyncio.Task] = {}
        self._closed = False
        self.channels: dict[tuple[str, str], tuple[asyncio.Task, set[asyncio.Queue]]] = {}
        self.channel_status: dict[tuple[str, str], dict] = {}
        self.replay_requests: dict[tuple, asyncio.Task] = {}
        self.replay_waiters: dict[tuple, int] = {}
        self.bar_requests: dict[tuple, asyncio.Task] = {}
        self.bar_cache: OrderedDict[tuple, tuple[float, ChartBars]] = OrderedDict()
        self.bar_waiters: dict[tuple, int] = {}
        self.quote_tasks: dict[str, asyncio.Task] = {}
        self.quote_cache: OrderedDict[str, tuple[float, ChartQuote]] = OrderedDict()

    async def funding(self, key: str, start: int, end: int):
        info = await self.resolve(key)
        if info.exchange != "binance" or info.market != "usdm":
            raise ValueError("只有 Binance U 本位合约提供资金费结算记录")
        payload = await self.binance.usdm.client.get_json(
            "/fapi/v1/fundingRate",
            params={"symbol": info.symbol, "startTime": start, "endTime": end, "limit": 1000},
            ttl=60,
        )
        if not isinstance(payload, list):
            raise ValueError("资金费记录格式无效")
        rows = {}
        for item in payload:
            try:
                at, rate, price = int(item["fundingTime"]), float(item["fundingRate"]), float(item["markPrice"])
                if not math.isfinite(rate) or not math.isfinite(price) or price <= 0:
                    raise ValueError()
                if start <= at <= end:
                    rows[at] = FundingSettlement(time=at, rate=rate, markPrice=price)
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError("资金费记录缺少有效的结算价格或费率") from exc
        ordered = [rows[at] for at in sorted(rows)]
        if len(payload) >= 1000 and not ordered:
            raise ValueError("资金费记录未推进查询范围")
        cursor = ordered[-1].time + 1 if len(payload) >= 1000 and ordered[-1].time < end else None
        return FundingSettlements(items=ordered, next_start=cursor)

    async def replay_bars(self, key, timeframe, limit, start, end):
        """Share concurrent public history reads; personal replay stays in the browser."""
        identity = (key, timeframe, limit, start, end)
        task = self.replay_requests.get(identity)
        if task is None:

            async def load():
                # Equity sources validate the observation cutoff as well as the
                # candle label. Keep a candle that closes exactly at this clock.
                cutoff = end if equity_key(key) is not None else end - 1
                result = await self.bars(key, timeframe, limit, start, cutoff)
                bars = [bar for bar in result.bars if bar.closed and bar.closeTime <= end]
                coverage = None
                if start is not None and has_trading_sessions(result.symbol):
                    from app.services.chart_replay_coverage import index_replay_coverage, daily_replay_coverage
                    from app.infra.executor import run_external_io

                    coverage = await run_external_io(
                        lambda: (
                            daily_replay_coverage(result.symbol, timeframe, start, end, bars, limit)
                            if timeframe.endswith(("d", "w", "M"))
                            else index_replay_coverage(result.symbol, start, end, bars, limit)
                        )
                    )
                elif result.symbol.market in {"alpha", "web3"}:
                    # Absence of trades is a property of these source candles.
                    coverage = ReplayCoverage(complete=True, sparse=True)
                return result.model_copy(update={"bars": bars, "replay_coverage": coverage})

            async def acquire():
                async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                    return await load()

            task = asyncio.create_task(acquire(), name=f"chart-replay:{key}:{timeframe}")
            self.replay_requests[identity] = task

            def finished(completed):
                if self.replay_requests.get(identity) is completed:
                    self.replay_requests.pop(identity, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(finished)
        self.replay_waiters[identity] = self.replay_waiters.get(identity, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self.replay_waiters[identity] - 1
            if remaining:
                self.replay_waiters[identity] = remaining
            else:
                self.replay_waiters.pop(identity, None)
                if not task.done():
                    task.cancel()
                    if self.replay_requests.get(identity) is task:
                        self.replay_requests.pop(identity, None)

    def _static_symbols(self):
        if self._static_catalog_ready:
            return
        self._static_catalog_ready = True
        self.catalog.setdefault(GOLD_REFERENCE_ID, gold_reference_symbol())
        for info in self.equities.defaults():
            self.catalog.setdefault(info.id, info)
        for symbol in INDEX_CATALOG:
            info = index_symbol(symbol)
            self.catalog.setdefault(info.id, info)
        if self.daily_history is not None:
            for item in daily_chart_symbols():
                self.catalog.setdefault(item.id, item)

    def _refresh_catalogs(self):
        self._static_symbols()
        if self._closed:
            return
        now = time.time()
        # Explicitly injected verified catalogs retain the same TTL as before.
        if not self._catalog_checked and self.catalog_at and now - self.catalog_at < 600:
            return
        venues = ("binance:spot", "binance:usdm", "okx:spot") + (("binance:alpha", "web3") if self.onchain else ())
        for venue in venues:
            checked, success = self._catalog_checked.get(venue, (0, False))
            if venue in self._catalog_tasks or now - checked < (600 if success else 30):
                continue

            async def refresh(identity=venue):
                try:
                    async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                        await self._load_catalog(identity)
                except TimeoutError:
                    self._catalog_checked[identity] = (time.time(), False)
                    logger.warning("Chart symbol catalog %s timed out", identity)

            task = asyncio.create_task(refresh(), name=f"chart-symbols:{venue}")
            self._catalog_tasks[venue] = task

            def finished(completed, identity=venue):
                if self._catalog_tasks.get(identity) is completed:
                    self._catalog_tasks.pop(identity, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(finished)

    async def _load_catalog(self, venue):
        try:
            collected = {}
            if venue == "binance:alpha":
                collected = await self.onchain.alpha_catalog()
            elif venue == "web3":
                collected = await self.onchain.web3_catalog()
            elif venue.startswith("binance:"):
                market = venue.split(":")[1]
                loader = self.binance.spot if market == "spot" else self.binance.usdm
                prefix = "/api/v3" if market == "spot" else "/fapi/v1"
                payload = await loader.client.get_json(prefix + "/exchangeInfo", ttl=600)
                for row in payload["symbols"]:
                    if row.get("status") != "TRADING" or row.get("quoteAsset") != "USDT":
                        continue
                    if market == "usdm" and row.get("contractType") not in {"PERPETUAL", "TRADIFI_PERPETUAL"}:
                        continue
                    filters = {f["filterType"]: f for f in row.get("filters", [])}
                    tick = float(filters["PRICE_FILTER"]["tickSize"])
                    step = float(filters.get("LOT_SIZE", {}).get("stepSize", 1))
                    key = f"binance:{market}:{row['symbol']}"
                    collected[key] = ChartSymbol(
                        id=key,
                        symbol=row["symbol"],
                        name=f"{row['baseAsset']}/USDT",
                        exchange="binance",
                        market=market,
                        currency="USDT",
                        timeframes=["1s", *TIMEFRAMES] if market == "spot" else TIMEFRAMES,
                        metadata={
                            "mintick": tick,
                            "minmove": 1,
                            "pricescale": round(1 / tick),
                            "pointvalue": 1,
                            "mincontract": step,
                            "basecurrency": row["baseAsset"],
                            **(
                                {"tick_timeframes": ["1T", "10T", "100T", "1000T"], "tick_history_bars": 40000}
                                if market == "spot"
                                else {}
                            ),
                        },
                    )
            else:
                row = await self.http.okx_symbol("OKB-USDT")
                tick = float(row["tickSz"])
                key = "okx:spot:OKB-USDT"
                collected[key] = ChartSymbol(
                    id=key,
                    symbol="OKB-USDT",
                    name="OKB/USDT",
                    exchange="okx",
                    market="spot",
                    currency="USDT",
                    timeframes=TIMEFRAMES,
                    metadata={
                        "mintick": tick,
                        "minmove": 1,
                        "pricescale": round(1 / tick),
                        "pointvalue": 1,
                        "mincontract": float(row["lotSz"]),
                        "basecurrency": "OKB",
                    },
                )
            self.catalog = {
                **{key: info for key, info in self.catalog.items() if not key.startswith(venue + ":")},
                **collected,
            }
            self.catalog_at = time.time()
            self._catalog_checked[venue] = (self.catalog_at, True)
        except Exception as exc:
            # A failure retains only this venue's last verified metadata. Other
            # venues publish independently and never wait behind its timeout.
            self._catalog_checked[venue] = (time.time(), False)
            logger.warning("Chart symbol catalog %s unavailable: %s", venue, type(exc).__name__)

    async def symbols(self, *, wait_for_refresh: bool = False) -> list[ChartSymbol]:
        self._refresh_catalogs()
        pending = set(self._catalog_tasks.values())
        if wait_for_refresh:
            # Background browser refreshes need the completed snapshot. A
            # cancelled visitor must not cancel shared exchange acquisition.
            await asyncio.gather(*(asyncio.shield(task) for task in pending))
        while pending and not any(info.market in {"spot", "usdm", "alpha", "web3"} for info in self.catalog.values()):
            _, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
        return [interval_symbol(info) for info in self.catalog.values()]

    async def resolve(self, key: str) -> ChartSymbol:
        self._refresh_catalogs()
        if equity_key(key) is not None:
            info = await self.equities.resolve(key)
            self.catalog[info.id] = info
            return interval_symbol(info)
        if key not in self.catalog:
            venue = "web3" if key.startswith("web3:") else ":".join(key.split(":")[:2])
            task = self._catalog_tasks.get(venue)
            if task is not None:
                await asyncio.shield(task)
        if key not in self.catalog and self.onchain is not None and key.startswith("web3:"):
            info = await self.onchain.resolve_web3(key)
            self.catalog[info.id] = info
            return info
        if key not in self.catalog:
            raise ValueError("品种不可用或交易所元数据尚未加载，请重试")
        return interval_symbol(self.catalog[key])

    async def search_symbols(self, query: str) -> list[ChartSymbol]:
        parts = query.strip().split(":", 1)
        address = parts[-1]
        platforms = [parts[0].lower()] if len(parts) == 2 else list(WEB3_CHAIN_BY_PLATFORM)
        onchain = (len(parts) == 2 and parts[0].lower() in WEB3_CHAIN_BY_PLATFORM) or any(
            platform in WEB3_CHAIN_BY_PLATFORM and is_web3_address(address, platform) for platform in platforms
        )
        if onchain:
            if self.onchain is None:
                raise ValueError("链上行情服务尚未就绪")
            found = await self.onchain.search(query)
        else:
            found = await self.equities.search(query)
        self.catalog.update({info.id: info for info in found})
        return found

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
        task = self.bar_requests.get(identity)
        if task is None:

            async def load():
                async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                    result = await self._load_bars(key, timeframe, limit, start, end)
                result = result.model_copy(update={"symbol": interval_symbol(result.symbol)})
                changing = (
                    latest or not result.bars or any(not bar.closed or bar.closeTime > now for bar in result.bars)
                )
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

            task = asyncio.create_task(load(), name=f"chart-bars:{key}:{timeframe}")
            self.bar_requests[identity] = task

            def finished(completed):
                if self.bar_requests.get(identity) is completed:
                    self.bar_requests.pop(identity, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(finished)
        self.bar_waiters[identity] = self.bar_waiters.get(identity, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self.bar_waiters[identity] - 1
            if remaining:
                self.bar_waiters[identity] = remaining
            else:
                self.bar_waiters.pop(identity, None)
                if not task.done():
                    task.cancel()
                    if self.bar_requests.get(identity) is task:
                        self.bar_requests.pop(identity, None)

    async def pattern_history(self, info: ChartSymbol, timeframe: str, start: int, end: int) -> np.ndarray | None:
        """Read confirmed search columns without retrying old exchange outages.

        A chart hydrates every missing candle on demand. A full-history scan
        must not repeat that network work for each historical gap. The search
        reports those gaps and never compares a window spanning one. Empty
        blocks still use the normal acquisition path in the search service.
        """
        if self.kline_store is None or info.market not in {"spot", "usdm"}:
            return None

        def load():
            base = custom_source(info, timeframe)
            if base is not None:
                from app.services.chart_custom_intervals import SourceAggregator

                raw = self.kline_store.get_range(self._storage_symbol(info), base, start, end - 1)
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
            raw = self.kline_store.get_range(self._storage_symbol(info), timeframe, start, end - 1)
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
            return await self.gold_reference.bars(timeframe, limit, start, end)
        now = int(time.time() * 1000)
        end = min(end if end is not None else now, now)
        if info.market == "index":
            result = await self.indices.bars(info.symbol, timeframe, limit, start, end)
            return await run_external_io(
                lambda: with_session_bounds(result.model_copy(update={"observed_at": observed_at}))
            )
        if info.market in {"stock", "etf"}:
            return await self.equities.bars(info.id, timeframe, limit, start, end)
        if info.market in {"fx", "commodity"} and timeframe.endswith(("m", "h")):
            return await self.cross_assets.bars(info, timeframe, limit, start, end)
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
            if self.daily_history is None:
                raise ValueError("日线行情服务尚未就绪")
            snapshot = await self.daily_history.snapshot(info.symbol, start_day, end_day)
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
            self.catalog[key] = info
        elif info.market == "web3":
            rows = await self._web3_bars(info, timeframe, limit, start, end, now)
        else:
            rows = (
                await self._shared_crypto_bars(info, timeframe, limit, start, end, now)
                if self.history_ranges is not None
                else await self._fetch_crypto_rows(info, timeframe, limit, start, end)
            )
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

    async def _web3_bars(self, info, timeframe, limit, start, end, now):
        # Chain candles can be sparse. A request for the latest N trades must
        # not become a request for N consecutive periods ending at the clock.
        storage = self._storage_symbol(info)
        # N cached rows do not prove completeness for a sparse source. The
        # upstream client caches exact historical pages, including their gaps.
        rows = await self.onchain.history(info, timeframe, limit, start, end)
        confirmed = [row for row in rows if candle_end_ms(int(row[0]), timeframe) <= now]
        if confirmed and self.kline_store is not None:
            await run_database(lambda: self.kline_store.save(storage, timeframe, confirmed))
        return rows

    async def _fetch_crypto_rows(self, info, timeframe, limit, start, end):
        rows = []
        if info.market in {"alpha", "web3"}:
            return await self.onchain.history(info, timeframe, limit, start, end)
        if info.exchange == "binance":
            loader = self.binance.spot if info.market == "spot" else self.binance.usdm
            prefix = "/api/v3" if info.market == "spot" else "/fapi/v1"
            params = {"symbol": info.symbol, "interval": timeframe, "limit": min(limit, 1000)}
            if start is not None:
                params["startTime"] = start
            if end is not None:
                params["endTime"] = end
            # The chart range coordinator already owns persistence. Reading the
            # raw endpoint avoids a second normalized history copy and prevents
            # a partial research-store fallback from looking like empty history.
            changing = end is None or end >= current_candle_open_ms(int(time.time() * 1000), timeframe)
            rows = normalize_ohlcv(
                await loader.client.get_json(prefix + "/klines", params=params, use_cache=not changing)
            )
        else:
            rows = await self.http.okx_history(info.symbol, timeframe, limit, start, end)
        return rows

    @staticmethod
    def _storage_symbol(info):
        if info.market == "alpha":
            return info.id
        if info.market == "web3":
            return web3_storage_symbol(info.symbol, info.metadata["platform"])
        if info.market == "usdm":
            return f"{info.exchange}:usdm:{info.symbol}"
        pair = (
            info.symbol.replace("-", "/")
            if "-" in info.symbol
            else f"{info.symbol.removesuffix(info.currency)}/{info.currency}"
        )
        return build_market_symbol_source(pair, info.exchange, default_exchange_id=settings.EXCHANGE_ID).storage_symbol

    async def _shared_crypto_bars(self, info, timeframe, limit, start, end, now):
        if limit < 1:
            return []
        final_open = current_candle_open_ms(end, timeframe)
        if start is None:
            if timeframe.endswith("M"):
                anchor = datetime.fromtimestamp(final_open / 1000, timezone.utc)
                month = anchor.year * 12 + anchor.month - limit
                start = int(anchor.replace(year=month // 12, month=month % 12 + 1).timestamp() * 1000)
            else:
                start = final_open - (limit - 1) * timeframe_to_milliseconds(timeframe)
        else:
            aligned = current_candle_open_ms(start, timeframe)
            start = aligned if aligned == start else candle_end_ms(aligned, timeframe)
        upper = start
        for _ in range(limit):
            upper = candle_end_ms(upper, timeframe)
        upper = min(upper, candle_end_ms(final_open, timeframe))
        current_open = current_candle_open_ms(now, timeframe)
        closed_upper = min(upper, current_open)
        needs_live = start <= current_open < upper and current_open <= end
        live = None
        unconfirmed = {}

        async def fetch_gap(since, until):
            nonlocal live
            output = []
            while since < until:
                # A cold recent page includes its forming candle in the same
                # venue request. Only confirmed rows enter shared persistence.
                include_live = needs_live and until == current_open
                batch = await self._fetch_crypto_rows(
                    info, timeframe, min(limit, 1000), since, end if include_live else until - 1
                )
                if include_live:
                    live = [row for row in batch if int(row[0]) == current_open]
                batch = [row for row in batch if since <= int(row[0]) < until]
                unconfirmed.update({int(row[0]): row for row in batch if getattr(row, "confirmed", None) is False})
                if not batch:
                    break
                output.extend(batch)
                following = candle_end_ms(max(int(row[0]) for row in batch), timeframe)
                if following <= since:
                    break
                since = following
            return output

        result = await self.history_ranges.load_async(
            storage_symbol=self._storage_symbol(info),
            timeframe=timeframe,
            start_ts=start,
            end_ts_exclusive=closed_upper,
            fetch_gap=fetch_gap,
        )
        if needs_live and live is None:
            live = await self._fetch_crypto_rows(info, timeframe, 1, current_open, end)
        return merge_ohlcv_rows(
            result.rows, list(unconfirmed.values()), live or [], start_ts=start, end_ts_exclusive=min(upper, end + 1)
        )

    async def quotes(self, keys: list[str]) -> list[ChartQuote]:
        now = int(time.time() * 1000)
        await self.symbols()
        batches = {}
        if settings.PUBLIC_SITE:
            # Reuse the shared live market feed, independent of each visitor's
            # watchlist. Do not issue another exchange request per watchlist.
            snapshot = await self.binance.snapshot_service.get_market_page_snapshot_data()
            for market in ("spot", "usdm"):
                batches[market] = {
                    row["symbol"]: {
                        "symbol": row["symbol"],
                        "lastPrice": row.get("last_price"),
                        "priceChange": row.get("price_change"),
                        "priceChangePercent": row.get("price_change_pct"),
                        "closeTime": row.get("close_time") or snapshot.get("updated_at") or now,
                    }
                    for row in snapshot.get(market + "_ticker", {}).get("items", [])
                }

        async def batch(market):
            if settings.PUBLIC_SITE:
                return
            requested = [
                self.catalog[k].symbol
                for k in keys
                if k in self.catalog and self.catalog[k].exchange == "binance" and self.catalog[k].market == market
            ]
            if not requested:
                return
            loader = self.binance.spot if market == "spot" else self.binance.usdm
            prefix = "/api/v3" if market == "spot" else "/fapi/v1"
            try:
                params = {"symbols": json.dumps(requested, separators=(",", ":"))} if market == "spot" else {}
                payload = await loader.client.get_json(prefix + "/ticker/24hr", params=params, ttl=5)
                batches[market] = {r["symbol"]: r for r in payload}
            except Exception as exc:
                batches[market] = exc

        await asyncio.gather(batch("spot"), batch("usdm"))

        async def quote(key):
            try:
                info = await self.resolve(key)
                if info.id == GOLD_REFERENCE_ID:
                    return await self.gold_reference.quote()
                if info.market == "index":
                    return await self.indices.quote(info.symbol)
                if info.market in {"stock", "etf"}:
                    return await self.equities.quote(info.id)
                if info.market in {"fx", "commodity"}:
                    return await self.cross_assets.quote(info)
                if info.market in {"alpha", "web3"}:
                    return await self.onchain.quote(info)
                if info.exchange == "binance":
                    rows = batches[info.market]
                    if isinstance(rows, Exception):
                        raise rows
                    r = rows[info.symbol]
                    return ChartQuote(
                        id=key,
                        price=float(r["lastPrice"]),
                        change=float(r["priceChange"]),
                        change_pct=float(r["priceChangePercent"]),
                        updated_at=int(r["closeTime"]),
                    )
                if info.exchange == "okx":
                    data = await self.http.okx_ticker(info.symbol)
                    price, prior = float(data["last"]), float(data["open24h"])
                    return ChartQuote(
                        id=key,
                        price=price,
                        change=price - prior,
                        change_pct=(price / prior - 1) * 100,
                        updated_at=int(data["ts"]),
                    )
                data = (await self.bars(key, "1d", limit=2)).bars
                latest, prior = data[-1], data[-2] if len(data) > 1 else data[-1]
                return ChartQuote(
                    id=key,
                    price=latest.close,
                    change=latest.close - prior.close,
                    change_pct=(latest.close / prior.close - 1) * 100,
                    updated_at=latest.time,
                    basis="交易日",
                )
            except Exception as exc:
                return ChartQuote(id=key, updated_at=now, error=str(exc))

        # A slow index/on-chain source must not hold the shared crypto snapshot
        # behind its network timeout. Its acquisition survives the HTTP caller
        # and is reused on the next poll, with the original observation time.
        async def timed_quote(key):
            try:
                async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                    return await quote(key)
            except TimeoutError:
                return ChartQuote(id=key, updated_at=now, error="行情数据源查询超时，请稍后重试")

        fast, slow = {}, {}
        for key in keys:
            info = self.catalog.get(key)
            if info is not None and info.exchange == "binance" and info.market in {"spot", "usdm"}:
                fast[key] = asyncio.create_task(timed_quote(key))
                continue
            cached = self.quote_cache.get(key)
            task = self.quote_tasks.get(key)
            if (not cached or cached[0] <= time.monotonic()) and task is None and len(self.quote_tasks) < 128:
                task = asyncio.create_task(timed_quote(key), name=f"chart-quote:{key}")
                self.quote_tasks[key] = task

                def finished(completed, identity=key):
                    self.quote_tasks.pop(identity, None)
                    if not completed.cancelled() and completed.exception() is None:
                        result = completed.result()
                        self.quote_cache[identity] = (
                            time.monotonic() + (30 if identity.startswith("index:") else 5),
                            result,
                        )
                        self.quote_cache.move_to_end(identity)
                        while len(self.quote_cache) > 128:
                            self.quote_cache.popitem(last=False)

                task.add_done_callback(finished)
            if task is not None:
                slow[key] = task
        try:
            if slow:
                await asyncio.wait(set(slow.values()), timeout=0.25)
            if fast:
                await asyncio.gather(*fast.values())
            return [
                fast[key].result()
                if key in fast
                else slow[key].result()
                if key in slow and slow[key].done() and not slow[key].cancelled()
                else self.quote_cache[key][1]
                if key in self.quote_cache
                else ChartQuote(id=key, updated_at=now, error="行情源正在刷新，请稍后重试")
                for key in keys
            ]
        finally:
            for task in fast.values():
                if not task.done():
                    task.cancel()
            await asyncio.gather(*fast.values(), return_exceptions=True)

    def subscribe(self, key, timeframe, queue):
        identity = (key, timeframe)
        if identity not in self.channels:
            if settings.PUBLIC_SITE and len(self.channels) >= 32:
                raise ValueError("实时行情连接已满，请稍后重试")
            listeners = set()
            self.channels[identity] = (asyncio.create_task(self._pump(key, timeframe, listeners)), listeners)
        self.channels[identity][1].add(queue)
        if identity in self.channel_status:
            queue.put_nowait(self.channel_status[identity])

    def unsubscribe(self, key, timeframe, queue):
        entry = self.channels.get((key, timeframe))
        if entry:
            entry[1].discard(queue)
            if not entry[1]:
                entry[0].cancel()
                self.channels.pop((key, timeframe), None)
                self.channel_status.pop((key, timeframe), None)

    async def _pump(self, key, timeframe, listeners):
        sequence = 0
        last_open = None
        metrics = StreamMetrics("upstream_to_server", symbol=key, timeframe=timeframe)
        last_status = None

        def emit(kind, **payload):
            nonlocal sequence, last_status
            sequence += 1
            received_at = int(time.time() * 1000)
            message = {
                "type": kind,
                "symbol": key,
                "timeframe": timeframe,
                "sequence": sequence,
                "received_at": received_at,
                **payload,
            }
            if kind == "status":
                self.channel_status[(key, timeframe)] = message
                status = (payload.get("status"), bool(payload.get("error")))
                if status != last_status:
                    logger.info(
                        "market_stream_status symbol=%s timeframe=%s status=%s error=%s", key, timeframe, *status
                    )
                    last_status = status
            dropped = 0
            for q in list(listeners):
                if q.full():
                    q.get_nowait()
                    dropped += 1
                q.put_nowait(message)
            if kind == "bar" and payload.get("live") and payload.get("observed_at"):
                metrics.observe(received_at - payload["observed_at"], dropped=dropped)

        while True:
            try:
                info = await self.resolve(key)
                if timeframe in {"1T", "10T", "100T", "1000T"}:
                    await self.ticks.pump(key, timeframe, emit)
                    return
                if custom_source(info, timeframe) is not None:
                    await pump_custom_bars(self, info, timeframe, emit)
                    return
                if info.market in {"alpha", "web3"}:
                    stream_url = self.onchain.stream_url(info, timeframe)
                elif info.exchange == "binance" and info.market in {"spot", "usdm"}:
                    host = (
                        "wss://stream.binance.com:9443/ws"
                        if info.market == "spot"
                        else "wss://fstream.binance.com/market/ws"
                    )
                    stream_url = f"{host}/{info.symbol.lower()}@kline_{timeframe}"
                else:
                    stream_url = None
                emit(
                    "status",
                    status="connecting"
                    if stream_url
                    else "delayed"
                    if info.metadata.get("data_status") == "delayed"
                    else "polling",
                )
                # Heal from the last received bar before resuming native updates.
                cursor = last_open
                while True:
                    data = await self.bars(key, timeframe, limit=1000 if cursor else 2, start=cursor)
                    for bar in data.bars:
                        polling_quote = (
                            not stream_url and info.metadata.get("data_status") != "delayed" and bar is data.bars[-1]
                        )
                        observed_at = (
                            (bar.closeTime if bar.closed else bar.time)
                            if info.metadata.get("data_status") == "delayed"
                            else (
                                (bar.closeTime if bar.closed else data.observed_at)
                                if polling_quote
                                else data.observed_at
                            )
                        )
                        emit("bar", live=polling_quote, observed_at=observed_at, bar=bar.model_dump())
                        last_open = bar.time
                    if not cursor or len(data.bars) < 1000:
                        break
                    cursor = data.bars[-1].closeTime
                if not stream_url:
                    await asyncio.sleep(
                        5
                        if info.id == GOLD_REFERENCE_ID
                        else 60
                        if info.market in {"index", "fx", "commodity", "stock", "etf"}
                        else 5
                    )
                    continue
                # Binance moved USD-M klines to /market in April 2026. The old
                # socket can accept the connection without delivering any bars.
                async with self.http.websocket(stream_url) as stream:
                    if info.market in {"alpha", "web3"}:
                        await stream.send(
                            json.dumps(
                                {"method": "SUBSCRIBE", "params": [self.onchain.stream_name(info, timeframe)], "id": 1}
                            )
                        )
                    # A quiet pair can go longer than 30 seconds without a
                    # trade. Transport ping/pong detects broken connections;
                    # silence alone must not force another REST/bootstrap loop.
                    binance_klines = info.exchange == "binance" and info.market in {"spot", "usdm"}
                    live = binance_klines
                    if live:
                        emit("status", status="live")
                    while True:
                        raw = (
                            await stream.recv() if binance_klines else await asyncio.wait_for(stream.recv(), timeout=30)
                        )
                        event = json.loads(raw)
                        event = event.get("data", event)
                        row = event.get("k")
                        if row:
                            if not live:
                                emit("status", status="live")
                                live = True
                            last_open = int(row["ot"] if "ot" in row else row["t"])
                            close_time = int(row["ct"]) if "ct" in row else int(row["T"]) + 1
                            observed_at = int(event.get("E") or time.time() * 1000)
                            emit(
                                "bar",
                                live=True,
                                observed_at=observed_at,
                                bar=ChartBar(
                                    time=last_open,
                                    open=float(row["o"]),
                                    high=float(row["h"]),
                                    low=float(row["l"]),
                                    close=float(row["c"]),
                                    volume=float(row["v"]),
                                    closeTime=close_time,
                                    closed=bool(row.get("x", close_time <= observed_at)),
                                ).model_dump(),
                            )
            except asyncio.CancelledError:
                metrics.flush()
                raise
            except Exception as exc:
                logger.warning(
                    "market_stream_reconnect symbol=%s timeframe=%s cause=%s", key, timeframe, type(exc).__name__
                )
                emit("status", status="polling", error=str(exc))
                try:
                    for bar in (await self.bars(key, timeframe, limit=2)).bars:
                        emit("bar", bar=bar.model_dump())
                except Exception:
                    emit("status", status="offline")
                await asyncio.sleep(5)

    async def close(self):
        self._closed = True
        if not hasattr(self, "_cleanup"):
            actions = [("market.requests", self._close_requests)]
            for name in ("order_books", "derivatives", "ticks", "indices", "equities", "cross_assets", "pine_data", "seeds", "daily_history"):
                owner = getattr(self, name)
                if owner is not None:
                    actions.append((f"market.{name}", owner.close))
            if self.onchain is not None:
                actions.append(("market.onchain", self.onchain.aclose))
            actions.extend((("market.icons", self.icons.aclose), ("market.http", self.http.aclose)))
            self._cleanup = AsyncCleanup(actions)
        await self._cleanup.close()

    async def _close_requests(self):
        tasks = (
            [task for task, _ in self.channels.values()]
            + list(self.replay_requests.values())
            + list(self._catalog_tasks.values())
            + list(self.bar_requests.values())
            + list(self.quote_tasks.values())
        )
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.channels.clear()
        self.bar_cache.clear()
