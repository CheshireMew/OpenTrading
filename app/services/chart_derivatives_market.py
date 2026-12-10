"""Database-backed derivatives windows with on-demand official archive recovery."""
from __future__ import annotations

import asyncio
import time

from app.contracts.chart_derivatives import ChartDerivatives, DerivativesSource
from app.domain.market.derivatives import HOUR, calculate_derivatives, number
from app.domain.market.derivatives_archive import SERIES
from app.infra.executor import run_database
from app.services.binance_derivatives_history import BinanceDerivativesHistory, ENDPOINTS, scope, complete


class ChartDerivativesMarket:
    def __init__(self, resolve, binance):
        self.resolve = resolve
        self.history = BinanceDerivativesHistory(binance)
        self.requests = {}
        self.cache = {}

    async def instrument(self, key):
        info = await self.resolve(key)
        if info.exchange != "binance" or info.market not in {"spot", "usdm"}:
            raise ValueError("合约数据目前支持 Binance 现货与 U 本位品种")
        perp = await self.resolve(f"binance:usdm:{info.symbol}")
        if perp.market != "usdm" or perp.symbol != info.symbol:
            raise ValueError("该品种没有相同交易对的 Binance U 本位合约")
        return perp

    async def track(self, key):
        info = await self.instrument(key)
        await self.history.track(info.symbol, str(info.metadata.get("basecurrency") or info.symbol.removesuffix(info.currency)), info.currency)
        return await self.history.collection(info.symbol)

    async def get(self, key, hours=24, at=None):
        if hours not in {1, 4, 24, 168}:
            raise ValueError("观察窗口支持 1 小时、4 小时、24 小时和 7 天")
        info = await self.instrument(key)
        now = int(time.time() * 1000)
        end = min(at if at is not None else now, now) // HOUR * HOUR
        if end < 1_504_224_000_000:
            raise ValueError("查询日期早于 Binance 行情历史")
        start = end - 29 * 24 * HOUR
        identity = (info.symbol, end)
        cached = self.cache.get(identity)
        if cached is None or time.monotonic() - cached[0] > 60:
            task = self.requests.get(identity)
            if task is None:
                task = asyncio.create_task(self._load(info.symbol, start, end))
                self.requests[identity] = task
                task.add_done_callback(lambda done, identity=identity: self._finished(identity, done))
            raw, fetched = await asyncio.shield(task)
        else:
            _, raw, fetched = cached
        base = str(info.metadata.get("basecurrency") or info.symbol.removesuffix(info.currency))
        calculated = calculate_derivatives(raw=raw, end=end, hours=hours, base=base, quote=info.currency)
        def sources():
            result = []
            for id, rows in raw.items():
                times = [int(at) for row in rows if (at := number(row.get(SERIES[id][3]))) is not None]
                bounds = self.history.store.describe(**scope(id, info.symbol))
                result.append(DerivativesSource(id=id, endpoint=ENDPOINTS[id], records=len(rows),
                    state="stored" if complete(id, rows, start, end) else "partial" if rows else "unavailable",
                    first_time=min(times) if times else None, last_time=max(times) if times else None,
                    stored_first_time=bounds["first_time"], stored_last_time=bounds["last_time"]))
            return result
        return ChartDerivatives.model_validate({
            "symbol": info.symbol, "base_asset": base, "quote_asset": info.currency,
            "window_hours": hours, "as_of": end, "fetched_at": fetched,
            "window_start": end - hours * HOUR, "history_start": start,
            "sources": await run_database(sources), **calculated,
            "collection": await self.history.collection(info.symbol),
        })

    async def _load(self, symbol, start, end):
        raw = await self.history.load(symbol, start, end)
        fetched = int(time.time() * 1000)
        while len(self.cache) >= 8:
            self.cache.pop(next(iter(self.cache)))
        self.cache[(symbol, end)] = (time.monotonic(), raw, fetched)
        return raw, fetched

    def _finished(self, identity, task):
        if self.requests.get(identity) is task:
            self.requests.pop(identity, None)
        if not task.cancelled():
            task.exception()

    async def close(self):
        tasks = list(self.requests.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.requests.clear()
        self.cache.clear()
        await self.history.close()
