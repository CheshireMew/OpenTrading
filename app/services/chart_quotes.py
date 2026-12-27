"""Batch and cache quotes without mixing price freshness across venues."""

from __future__ import annotations
import asyncio
import json
import time
import math
from collections import OrderedDict
from app.contracts.chart_workspace import ChartQuote, FundingSettlement, FundingSettlements
from config import settings
from app.services.chart_gold_reference import GOLD_REFERENCE_ID
from app.services.chart_feeds import ChartFeeds
from app.services.chart_symbol_catalog import SymbolCatalog
from app.services.market.binance_market_pairs import BINANCE_API_PREFIX


class ChartQuoteService:
    def __init__(self, feeds: ChartFeeds, directory: SymbolCatalog, resolve, symbols, bars):
        self.feeds = feeds
        self.directory = directory
        self.resolve, self.symbols, self.bars = resolve, symbols, bars
        self.quote_tasks: dict[str, asyncio.Task] = {}
        self.quote_cache: OrderedDict[str, tuple[float, ChartQuote]] = OrderedDict()

    async def close(self):
        tasks = list(self.quote_tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.quote_cache.clear()

    async def funding(self, key: str, start: int, end: int):
        info = await self.resolve(key)
        if info.exchange != "binance" or info.market != "usdm" or info.metadata.get("is_delivery"):
            raise ValueError("只有 Binance U 本位合约提供资金费结算记录")
        payload = await self.feeds.binance.usdm.client.get_json(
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

    async def quotes(self, keys: list[str]) -> list[ChartQuote]:
        now = int(time.time() * 1000)
        if any(not key.startswith("hyperliquid:") for key in keys):
            await self.symbols()
        batches = {}
        if settings.PUBLIC_SITE and any(key.startswith(("binance:spot:", "binance:usdm:")) for key in keys):
            # Reuse the shared live market feed, independent of each visitor's
            # watchlist. Do not issue another exchange request per watchlist.
            snapshot = await self.feeds.binance.snapshot_service.get_market_page_snapshot_data()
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
            if market in batches:
                return
            # A different venue may have published the initial snapshot first.
            # Wait only for the requested market before constructing its batch.
            venue = f"binance:{market}"
            if not any(k.startswith(venue + ":") for k in keys):
                return
            if any(k.startswith(venue + ":") and k not in self.directory.catalog for k in keys):
                await self.directory.wait_for_listing(venue)
            requested = [
                self.directory.catalog[k].symbol
                for k in keys
                if k in self.directory.catalog and self.directory.catalog[k].exchange == "binance" and self.directory.catalog[k].market == market
            ]
            if not requested:
                return
            client = self.feeds.binance_client(market)
            prefix = BINANCE_API_PREFIX[market]
            try:
                params = {"symbols": json.dumps(requested, separators=(",", ":"), ensure_ascii=False)} if market == "spot" else {}
                payload = await client.get_json(prefix + "/ticker/24hr", params=params, ttl=5)
                batches[market] = {r["symbol"]: r for r in payload}
            except Exception as exc:
                batches[market] = exc

        await asyncio.gather(*(batch(market) for market in BINANCE_API_PREFIX))

        async def quote(key):
            try:
                info = await self.resolve(key)
                if info.id == GOLD_REFERENCE_ID:
                    return await self.feeds.gold_reference.quote()
                if info.market == "index":
                    return await self.feeds.indices.quote(info.symbol)
                if info.market in {"stock", "etf"}:
                    return await self.feeds.equities.quote(info.id)
                if info.market in {"fx", "commodity"}:
                    return await self.feeds.cross_assets.quote(info)
                if info.market in {"alpha", "web3"}:
                    return await self.feeds.onchain.quote(info)
                if info.exchange == "hyperliquid":
                    return await self.feeds.hyperliquid.quote(info)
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
                    data = await self.feeds.http.okx_ticker(info.symbol)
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
            info = self.directory.catalog.get(key)
            if info is not None and info.exchange == "binance" and info.market in BINANCE_API_PREFIX:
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
