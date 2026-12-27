"""Share a bounded stock-token snapshot across screeners and browser Pine runs."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
from collections import OrderedDict
from datetime import datetime, timezone
from urllib.error import HTTPError

from app.contracts.dto.equity_catalog import (
    EquityCatalogResponse, EquityFinancialBatchResponse, EquityFinancialResponse,
    EquityScreenResponse, EquityScreenRowResponse,
)
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.equity_financials import equity_financials
from app.domain.market.equity_screen import token_candles, token_metrics
from app.infra.executor import run_external_io
from app.infra.market_data.pine_data import NoCompanyFilings
from app.services.shared_requests import SharedRequests
from utils.logger import logger


class _CapacityReached(RuntimeError):
    """Bound the wait list without dropping other symbols in the same response."""


def _keys(query: str, maximum: int) -> list[str]:
    keys = list(dict.fromkeys(query.split(",")))
    if "" in keys or len(keys) > maximum:
        raise ValueError(f"每次可查询 1 到 {maximum} 个标的")
    return keys


def _store(cache, key, value, ttl, limit):
    cache[key] = (time.monotonic() + ttl, value)
    cache.move_to_end(key)
    while len(cache) > limit:
        cache.popitem(last=False)


def _cached(cache, key):
    entry = cache.get(key)
    if entry and entry[0] > time.monotonic():
        cache.move_to_end(key)
        return entry[1]
    return None


class EquityScreenerService:
    def __init__(self, history, filings):
        self.history = history
        self.filings = filings
        self._prices = OrderedDict()
        self._reports = OrderedDict()
        self._quotes = SharedRequests()
        self._companies = SharedRequests()
        self._market_slots = asyncio.Semaphore(6)
        self._report_slot = asyncio.Semaphore(1)
        self._next_read = 0.0
        self._pause_sec_until = 0.0

    async def close(self):
        await asyncio.gather(self._quotes.close(), self._companies.close())
        self._prices.clear()
        self._reports.clear()

    async def screen(self, catalog: EquityCatalogResponse, symbols: str, timeframe: str, close_time=None, bars=False):
        ids = _keys(symbols, 16)
        allowed = {token.chart_id for token in catalog.tokens}
        step = timeframe_to_milliseconds(timeframe)
        # Allow the feed to publish a just-closed bar. All batches use the same boundary.
        latest = (int(time.time() * 1000) - 3000) // step * step
        cutoff = latest if close_time is None else close_time
        if cutoff not in {latest, latest - step}:
            raise ValueError("本轮筛选的收盘时间已过期，请刷新行情")

        async def item(key):
            if key not in allowed:
                # A product can be removed between fetching the directory and the last batch.
                return EquityScreenRowResponse(chart_id=key, status="unavailable")
            identity = (key, timeframe, cutoff)
            entry = _cached(self._prices, identity)
            if entry is None:
                try:
                    entry = await self._quotes.run(identity, lambda: self._quote(identity), limit=128, busy=_CapacityReached)
                except _CapacityReached:
                    return EquityScreenRowResponse(chart_id=key, status="unavailable")
            summary, candles = entry
            return summary.model_copy(update={"bars": candles}) if bars else summary

        return EquityScreenResponse(
            timeframe=timeframe, close_time=cutoff, items=await asyncio.gather(*(item(key) for key in ids))
        )

    async def _quote(self, identity):
        key, timeframe, cutoff = identity
        try:
            async with self._market_slots:
                scheduled = max(time.monotonic(), self._next_read)
                self._next_read = scheduled + 0.1
                await asyncio.sleep(max(0.0, scheduled - time.monotonic()))
                async with asyncio.timeout(20):
                    info, rows = await self.history.token_history(key, timeframe, cutoff)
            candles, truncated = token_candles(rows, timeframe, cutoff)
            # A later Pine request can reach a different process or a refreshed
            # cache. An upstream revision may leave the last few metrics unchanged.
            history_id = hashlib.sha256(json.dumps(candles, separators=(",", ":")).encode()).hexdigest() if candles else None
            summary = EquityScreenRowResponse(
                chart_id=key, truncated=truncated, history_id=history_id, **token_metrics(candles, timeframe, cutoff),
                mintick=info.metadata.get("mintick"), mincontract=info.metadata.get("mincontract"),
            )
            ttl = 86400 if summary.status == "ok" else 60
        except Exception as exc:
            logger.warning("Equity token history unavailable for %s: %s", key, type(exc).__name__)
            summary, candles, ttl = EquityScreenRowResponse(chart_id=key, status="unavailable"), [], 20
        entry = summary, candles
        _store(self._prices, identity, entry, ttl, 256)
        return entry

    async def financials(self, catalog: EquityCatalogResponse, tickers: str):
        keys = _keys(tickers, 5)
        eligible = {token.ticker for token in catalog.tokens}
        eligible.intersection_update(item.ticker for item in catalog.items if item.asset_type == "stock")
        today = datetime.now(timezone.utc).date()

        async def item(ticker):
            if ticker not in eligible:
                return EquityFinancialResponse(ticker=ticker, status="unsupported")
            identity = ticker, today
            cached = _cached(self._reports, identity)
            if cached:
                return cached
            try:
                return await self._companies.run(identity, lambda: self._report(identity), limit=64, busy=_CapacityReached)
            except _CapacityReached:
                return EquityFinancialResponse(ticker=ticker, status="unavailable")

        return EquityFinancialBatchResponse(items=await asyncio.gather(*(item(key) for key in keys)))

    async def _report(self, identity):
        ticker, today = identity

        def project():
            payload, url = self.filings.company(ticker)
            return EquityFinancialResponse(ticker=ticker, source=url, **equity_financials(payload, ticker, today))

        async with self._report_slot:
            if time.monotonic() < self._pause_sec_until:
                return EquityFinancialResponse(ticker=ticker, status="unavailable")
            try:
                async with asyncio.timeout(25):
                    summary = await run_external_io(project)
            except Exception as exc:
                if isinstance(exc, NoCompanyFilings) or isinstance(exc, HTTPError) and exc.code == 404:
                    summary = EquityFinancialResponse(ticker=ticker, status="unsupported")
                else:
                    if isinstance(exc, HTTPError) and exc.code in {403, 429}:
                        self._pause_sec_until = time.monotonic() + 600
                    logger.warning("Equity filing unavailable for %s: %s", ticker, type(exc).__name__)
                    summary = EquityFinancialResponse(ticker=ticker, status="unavailable")
        # Only small summaries survive across visitors. The SEC ledger advances at midnight UTC.
        _store(self._reports, identity, summary, 120 if summary.status == "unavailable" else 86400, 512)
        return summary
