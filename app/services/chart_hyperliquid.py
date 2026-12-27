"""Hyperliquid spot pairs, native perpetuals and builder-deployed perpetuals."""
from __future__ import annotations

import asyncio
import json
import math
import time

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartQuote, ChartSymbol
from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.hyperliquid import HyperliquidClient
from app.services.shared_requests import SharedRequests


TIMEFRAMES = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w", "1M"]


def _symbol(coin, market, base, quote, decimals):
    # Keep the exchange's exact wire identifier. Spot pair numbers need not be
    # consecutive, and two builders can list contracts with the same base.
    spot = market == "spot"
    scale = 10 ** max(0, (8 if spot else 6) - decimals)
    ticker = base + quote if spot else coin
    return ChartSymbol(
        id=f"hyperliquid:{market}:{coin}", exchange="hyperliquid", market=market,
        name=f"{base if spot else coin}/{quote}", symbol=ticker, currency=quote,
        timeframes=TIMEFRAMES,
        aliases=[coin, f"{base}/{quote}"],
        metadata={
            "coin": coin, "basecurrency": base, "mincontract": 10 ** -decimals,
            "pricescale": scale, "mintick": 1 / scale, "minmove": 1, "pointvalue": 1,
            "candle_offset_ms": {"1w": 3 * 86400000},
        },
    )


def _bar(row, coin, timeframe, now):
    try:
        if row["s"] != coin or row["i"] != timeframe:
            raise ValueError()
        start, end = int(row["t"]), int(row["T"]) + 1
        o, h, low, c, volume = (float(row[k]) for k in ("o", "h", "l", "c", "v"))
        if (end - start != timeframe_to_milliseconds(timeframe) or not all(math.isfinite(x) for x in (o, h, low, c, volume))
                or not 0 < low <= min(o, c) <= max(o, c) <= h or volume < 0):
            raise ValueError()
    except (KeyError, ValueError, TypeError, OverflowError) as exc:
        raise MarketDataError("Hyperliquid K 线数据无效或品种不匹配") from exc
    return ChartBar(time=start, closeTime=end, open=o, high=h, low=low, close=c,
                    volume=volume, closed=end <= now)


class ChartHyperliquidMarket:
    stream_url = "wss://api.hyperliquid.xyz/ws"

    def __init__(self, client=None):
        self.client = client or HyperliquidClient()
        self.reads = SharedRequests()

    async def close(self):
        await self.reads.close()
        await self.client.aclose()

    async def catalog(self, market):
        spot = await self.reads.run("spotMeta", lambda: self.client.info("spotMeta"))
        tokens = {row["index"]: row for row in spot["tokens"]}
        result = {}
        if market == "spot":
            for pair in spot["universe"]:
                if pair.get("isDelisted") or any(idx not in tokens for idx in pair["tokens"]):
                    continue
                base, quote = (tokens[idx] for idx in pair["tokens"])
                info = _symbol(pair["name"], market, base["name"], quote["name"], base["szDecimals"])
                result[info.id] = info
        else:
            for dex in await self.client.info("allPerpMetas"):
                collateral = tokens.get(dex["collateralToken"])
                if not collateral:
                    continue
                for asset in dex["universe"]:
                    if asset.get("isDelisted"):
                        continue
                    coin = asset["name"]
                    info = _symbol(coin, market, coin.split(":")[-1], collateral["name"], asset["szDecimals"])
                    result[info.id] = info
        if not result:
            raise MarketDataError("Hyperliquid 品种目录为空")
        return result

    async def bars(self, info, timeframe, limit, start, end, now):
        coin = info.metadata["coin"]
        step = timeframe_to_milliseconds(timeframe)
        # The exchange anchors weekly and 30-day candles at the Unix epoch.
        # Keep the actual close timestamps from the response for both REST and WS.
        lower = max(0, end // step * step - (limit - 1) * step if start is None else start)
        upper = min(end, lower + limit * step - 1)
        rows = {}
        if lower <= upper:
            request = {
                "coin": coin, "interval": timeframe, "startTime": lower, "endTime": upper,
            }
            payload = await self.client.info("candleSnapshot", req=request)
            # An inactive listing may have traded long before the requested
            # number of wall-clock intervals. The exchange caps snapshots at
            # the last 5,000 candles. Only widen an empty latest page, never
            # a bounded historical range or a stream's two-bar bootstrap.
            if payload == [] and start is None and lower and end >= now - 2000 and limit > 2:
                lower = 0
                payload = await self.client.info("candleSnapshot", req={**request, "startTime": lower})
            if not isinstance(payload, list):
                raise MarketDataError("Hyperliquid K 线格式无效")
            for row in payload:
                bar = _bar(row, coin, timeframe, now)
                if lower <= bar.time <= upper:
                    rows[bar.time] = bar
        times = sorted(rows)
        return ChartBars(symbol=info, timeframe=timeframe, source="hyperliquid", observed_at=now,
                         bars=[rows[t] for t in (times[-limit:] if start is None else times[:limit])])

    async def quote(self, info):
        coin = info.metadata["coin"]
        spot = info.market == "spot"
        dex = coin.partition(":")[0] if ":" in coin else ""

        async def contexts():
            if spot:
                _, rows = await self.client.info("spotMetaAndAssetCtxs")
                return {row["coin"]: row for row in rows}
            meta, rows = await self.client.info("metaAndAssetCtxs", dex=dex)
            return {item["name"]: row for item, row in zip(meta["universe"], rows, strict=True)}

        data = await self.reads.run((info.market, dex), contexts)
        row = data[coin]
        price = float(row.get("midPx") or row["markPx"])
        prior = float(row["prevDayPx"])
        if not math.isfinite(price) or price <= 0 or not math.isfinite(prior):
            raise MarketDataError("Hyperliquid 报价无效")
        return ChartQuote(id=info.id, price=price, updated_at=int(time.time() * 1000),
                          change=price - prior if prior > 0 else None,
                          change_pct=(price / prior - 1) * 100 if prior > 0 else None)

    async def candles(self, stream, info, timeframe):
        coin = info.metadata["coin"]
        subscription = {"type": "candle", "coin": coin, "interval": timeframe}
        await stream.send(json.dumps({"method": "subscribe", "subscription": subscription}))
        while True:
            try:
                message = json.loads(await asyncio.wait_for(stream.recv(), timeout=35))
            except TimeoutError:
                # Quiet markets can go for minutes without a trade.
                await stream.send('{"method":"ping"}')
                continue
            if message.get("channel") == "error":
                raise MarketDataError("Hyperliquid 行情订阅失败")
            if message.get("channel") == "subscriptionResponse":
                ack = message["data"]
                if ack.get("method") != "subscribe" or ack.get("subscription") != subscription:
                    raise MarketDataError("Hyperliquid 行情订阅不匹配")
                # A successful subscription can precede the first trade by minutes.
                yield None, None
            if message.get("channel") == "candle":
                now = int(time.time() * 1000)
                yield _bar(message["data"], coin, timeframe, now), now
