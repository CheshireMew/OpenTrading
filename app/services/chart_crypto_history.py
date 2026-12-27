"""Venue-specific reads, token coverage and finalization of cached crypto candles."""
from __future__ import annotations

import time
from collections import Counter
from datetime import datetime, timezone

from app.domain.market.candles import candle_end_ms, current_candle_open_ms
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.equity_screen import token_history_tail
from app.domain.market.symbol_catalog import crypto_storage_symbol
from app.domain.market.web3_chains import web3_storage_symbol
from app.infra.executor import run_database
from app.infra.market_data.exchange import normalize_ohlcv
from app.services.market.binance_market_pairs import BINANCE_API_PREFIX
from app.services.market.history_range_coordinator import HistoryRangeCoordinator, merge_ohlcv_rows
from config import settings


class ChartCryptoHistory:
    def __init__(self, feeds, resolve):
        self.feeds = feeds
        self.resolve = resolve
        store = feeds.kline_store
        self.history_ranges = HistoryRangeCoordinator(store, storage_runner=run_database) if store else None

    async def web3_bars(self, info, timeframe, limit, start, end, now):
        # Chain candles can be sparse. A request for the latest N trades must
        # not become a request for N consecutive periods ending at the clock.
        storage = self.storage_symbol(info)
        cached = await self._complete_token_page(storage, timeframe, limit, start, end, now)
        if cached is not None:
            return cached, False
        # N cached rows do not prove completeness for a sparse source. The
        # upstream client caches exact historical pages, including their gaps.
        # Stock tokens can contain a bad old print inside an otherwise usable
        # chart. Keep an explicit boundary. Exact forward range reads stay strict.
        truncated = False
        if start is None and info.metadata.get("stock_token") and timeframe in {"5m", "15m", "1h", "4h", "1d"}:
            raw = await self.feeds.onchain.history_rows(info, timeframe, limit, start, end)
            rows, truncated = token_history_tail((r for r in raw if r[0] <= end), timeframe, limit)
        else:
            rows = await self.feeds.onchain.history(info, timeframe, limit, start, end)
        confirmed = [row for row in rows if candle_end_ms(int(row[0]), timeframe) <= now]
        if confirmed and self.feeds.kline_store is not None:
            await run_database(lambda: self.feeds.kline_store.save(storage, timeframe, confirmed))
        return rows, truncated

    async def _complete_token_page(self, storage, timeframe, limit, start, end, now):
        # Only a full grid proves that no trades can be missing. Never infer
        # completeness from a count of older trades on a sparse chain.
        store = self.feeds.kline_store
        if not store or timeframe.endswith("M") or limit < 1:
            return None
        step = timeframe_to_milliseconds(timeframe)
        last = current_candle_open_ms(end, timeframe)
        first = last - (limit - 1) * step if start is None else ((start + step - 1) // step) * step
        last = min(last, first + (limit - 1) * step)
        if first > last or last + step > now or start is not None and start != first:
            return None
        rows = await run_database(lambda: store.get_range(storage, timeframe, first, last))
        return rows if [row[0] for row in rows] == list(range(first, last + 1, step)) else None

    async def token_history(self, key: str, timeframe: str, cutoff: int):
        """Share closed token history between the stock screener, Pine and charts."""
        info = await self.resolve(key)
        if info.id != key or info.market not in {"spot", "web3"} or timeframe not in info.timeframes:
            raise ValueError("股票代币与行情来源不匹配")
        now = int(time.time() * 1000)
        if info.market == "spot" and self.history_ranges is not None:
            rows = await self.shared_bars(info, timeframe, 500, None, cutoff - 1, now)
        elif info.market == "web3":
            storage = self.storage_symbol(info)
            rows = await self._complete_token_page(storage, timeframe, 500, None, cutoff - 1, now)
            if rows is None:
                rows = await self.feeds.onchain.history_rows(info, timeframe, 500, None, cutoff - 1)
                # Keep the original response for the screener's truncation flag.
                valid, _ = token_history_tail(
                    (r for r in rows if candle_end_ms(r[0], timeframe) <= min(now, cutoff)), timeframe, 500)
                if valid and self.feeds.kline_store:
                    await run_database(lambda: self.feeds.kline_store.save(storage, timeframe, valid))
        else:
            rows = await self.fetch_rows(info, timeframe, 500, None, cutoff - 1)
        return info, rows

    async def fetch_rows(self, info, timeframe, limit, start, end):
        rows = []
        if info.market in {"alpha", "web3"}:
            return await self.feeds.onchain.history(info, timeframe, limit, start, end)
        if info.exchange == "binance":
            client = self.feeds.binance_client(info.market)
            prefix = BINANCE_API_PREFIX[info.market]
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
                await client.get_json(prefix + "/klines", params=params, use_cache=not changing)
            )
        else:
            rows = await self.feeds.http.okx_history(info.symbol, timeframe, limit, start, end)
        return rows

    @staticmethod
    def storage_symbol(info):
        if info.market == "alpha":
            return info.id
        if info.market == "web3":
            return web3_storage_symbol(info.symbol, info.metadata["platform"])
        return crypto_storage_symbol(info.exchange, info.market, info.symbol, getattr(info, "currency", ""),
                                     default_exchange_id=settings.EXCHANGE_ID)


    async def shared_bars(self, info, timeframe, limit, start, end, now, *, history=None):
        if limit < 1:
            return []
        store = getattr(self.feeds, "kline_store", None)
        reader = getattr(store, "range_with_sources", None)
        async def cached_page(left, right):
            result = await run_database(lambda: reader(self.storage_symbol(info), timeframe, left, right - 1))
            if history is not None:
                history.update(sources=dict(result.sources), issues=sorted(result.issues), missing=[])
            return result.rows

        final_open = current_candle_open_ms(end, timeframe)
        if (info.exchange == "binance" and info.market in {"spot", "usdm"} and timeframe == "5m"
                and start is None and final_open == current_candle_open_ms(now, timeframe)):
            windows = getattr(self.feeds, "monitor_windows", None)
            if windows is not None:
                closed = windows.chart_history(info.market, info.symbol, final_open, limit)
                if closed:
                    cached = []
                    if store:
                        cached = (await cached_page(closed[0][0], final_open) if reader else
                                  await run_database(lambda: store.get_range(
                                      self.storage_symbol(info), timeframe, closed[0][0], final_open - 1)))
                        closed = merge_ohlcv_rows(closed, cached, start_ts=closed[0][0], end_ts_exclusive=final_open)
                    live = await self.fetch_rows(info, timeframe, 1, final_open, end)
                    if history is not None and reader:
                        sources = Counter(history["sources"])
                        if len(closed) > len(cached):
                            sources["binance.window"] += len(closed) - len(cached)
                        if live:
                            sources[info.exchange] += len(live)
                        history.update(sources=dict(sources))
                    return merge_ohlcv_rows(closed, live, end_ts_exclusive=end + 1)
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
        if timeframe.endswith("M"):
            upper = start
            for _ in range(limit):
                upper = candle_end_ms(upper, timeframe)
        else:
            upper = start + limit * timeframe_to_milliseconds(timeframe)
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
                batch = await self.fetch_rows(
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

        if self.history_ranges is None:
            return merge_ohlcv_rows(await fetch_gap(start, closed_upper))
        result = await self.history_ranges.load_async(
            storage_symbol=self.storage_symbol(info),
            timeframe=timeframe,
            start_ts=start,
            end_ts_exclusive=closed_upper,
            fetch_gap=fetch_gap,
            cached_rows=await cached_page(start, closed_upper) if reader and start < closed_upper else None,
        )
        if needs_live and live is None:
            live = await self.fetch_rows(info, timeframe, 1, current_open, end)
        if history is not None and (reader or result.missing_ranges):
            sources = Counter(history.get("sources", {}))
            fetched = len(result.fetched_rows) + len(unconfirmed) + len(live or [])
            if fetched:
                sources[info.exchange] += fetched
            history.update(sources=dict(sources), missing=result.missing_ranges)
        return merge_ohlcv_rows(
            result.rows, list(unconfirmed.values()), live or [], start_ts=start, end_ts_exclusive=min(upper, end + 1)
        )
