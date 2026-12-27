import asyncio
import json
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.hyperliquid import HyperliquidClient
from app.services.chart_custom_intervals import aggregate_source, custom_source, interval_window
from app.services.chart_hyperliquid import ChartHyperliquidMarket, _symbol
from app.services.chart_workspace_market import ChartWorkspaceMarket


@pytest.mark.asyncio
async def test_hyperliquid_chart_keeps_venue_identity_and_does_not_use_local_history():
    spot = {
        "tokens": [{"index": 0, "name": "USDC"}, {"index": 150, "name": "HYPE", "szDecimals": 2}],
        "universe": [{"tokens": [150, 0], "name": "@107"}],
    }
    builder = {"collateralToken": 0, "universe": [
        {"name": "xyz:XYZ100", "szDecimals": 3}, {"name": "xyz:OLD", "isDelisted": True},
    ]}
    calls = []

    def respond(request):
        body = json.loads(request.content)
        calls.append(body)
        if body["type"] == "candleSnapshot":
            return httpx.Response(200, json=[
                {"s": body["req"]["coin"], "i": "1m", "t": t, "T": t + 59999,
                 "o": "10", "h": "12", "l": "9", "c": "11", "v": "5"}
                for t in (120000, 60000)
            ])
        return httpx.Response(200, json={
            "spotMeta": spot,
            "allPerpMetas": [builder, {"collateralToken": 0, "universe": [{"name": "alt:XYZ100", "szDecimals": 2}]}],
            "metaAndAssetCtxs": [builder, [{"midPx": "11", "prevDayPx": "10"}, {}]],
            "spotMetaAndAssetCtxs": [spot, [{"coin": "@1"}, {"coin": "@107", "markPx": "9", "prevDayPx": "10"}]],
        }[body["type"]])

    store = Mock()
    adapter = ChartHyperliquidMarket(HyperliquidClient(httpx.MockTransport(respond)))
    market = ChartWorkspaceMarket(None, None, kline_store=store, hyperliquid=adapter)
    try:
        pair, contract = await asyncio.gather(
            market.resolve("hyperliquid:spot:@107"), market.resolve("hyperliquid:usdm:xyz:XYZ100"),
        )
        assert pair.name == "HYPE/USDC"
        assert contract.name == "xyz:XYZ100/USDC"
        assert "hyperliquid:usdm:alt:XYZ100" in market.catalog
        assert "hyperliquid:usdm:xyz:OLD" not in market.catalog
        quotes = await market.quotes([pair.id, contract.id])
        assert [q.price for q in quotes] == [9, 11]
        assert {"type": "metaAndAssetCtxs", "dex": "xyz"} in calls
        assert set(market.directory._catalog_checked) == {"hyperliquid:usdm", "hyperliquid:spot"}

        for info, coin in ((pair, "@107"), (contract, "xyz:XYZ100")):
            page = await market.bars(info.id, "1m", limit=2, end=179999)
            assert calls[-1]["req"] == {"coin": coin, "interval": "1m", "startTime": 60000, "endTime": 179999}
            assert [(bar.time, bar.closeTime) for bar in page.bars] == [(60000, 120000), (120000, 180000)]
            assert page.source == "hyperliquid" and page.symbol.id == info.id
        assert interval_window(contract, "1w", 86400000) == {"time": 0, "closeTime": 604800000}
        assert not store.mock_calls
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_quiet_market_recovers_only_the_latest_page_and_preserves_real_calendar_boundaries():
    info = _symbol("io:TSLA", "usdm", "TSLA", "USDC", 3)
    assert custom_source(info, "2w") == custom_source(info, "3M") == "1d"
    assert custom_source(info, "1w") is None and custom_source(info, "1M") is None
    day = 86400000
    assert interval_window(info, "1M", 33 * day) == {"time": 30 * day, "closeTime": 60 * day}
    # The source last traded two hours into a four-hour interval.
    hour = 3600000
    rows = [{"s": "io:TSLA", "i": "1h", "t": i * hour, "T": (i + 1) * hour - 1,
             "o": "10", "h": "13", "l": "9", "c": "12", "v": "1"} for i in range(8, 18)]
    client = AsyncMock()
    client.info.side_effect = [[], rows, [], []]
    adapter = ChartHyperliquidMarket(client)
    now = 100 * day
    try:
        page = await adapter.bars(info, "1h", 9, None, now, now)
        assert [b.time for b in page.bars] == [i * hour for i in range(9, 18)]
        assert client.info.await_args.kwargs["req"]["startTime"] == 0
        complete = aggregate_source(page.bars, "4h", now, info=info)
        assert [(b.time, b.volume, b.closed) for b in complete] == [(12 * hour, 4, True)]
        assert not (await adapter.bars(info, "1h", 9, now - day, now, now)).bars
        assert not (await adapter.bars(info, "1h", 9, None, now - day, now)).bars
        assert client.info.await_count == 4
    finally:
        await adapter.close()


@pytest.mark.asyncio
async def test_stream_accepts_confirmation_before_first_trade_and_rejects_cross_market_frames():
    info = _symbol("xyz:TSLA", "usdm", "TSLA", "USDC", 3)
    adapter = ChartHyperliquidMarket(AsyncMock())
    wire = AsyncMock()
    subscribe = {"method": "subscribe", "subscription": {"type": "candle", "coin": "xyz:TSLA", "interval": "1m"}}
    candle = {"s": "xyz:TSLA", "i": "1m", "t": 60000, "T": 119999,
              "o": "10", "h": "12", "l": "9", "c": "11", "v": "5"}
    wire.recv.side_effect = [
        json.dumps({"channel": "subscriptionResponse", "data": subscribe}),
        json.dumps({"channel": "candle", "data": candle}),
        json.dumps({"channel": "candle", "data": {**candle, "s": "io:TSLA"}}),
    ]
    feed = adapter.candles(wire, info, "1m")
    try:
        assert await anext(feed) == (None, None)
        assert json.loads(wire.send.await_args.args[0]) == subscribe
        bar, observed = await anext(feed)
        assert bar.close == 11 and bar.closeTime == 120000 and observed > bar.time
        with pytest.raises(MarketDataError):
            await anext(feed)
    finally:
        await feed.aclose()
        await adapter.close()


@pytest.mark.asyncio
async def test_upstream_failure_is_retryable_and_not_an_empty_chart():
    replies = iter([httpx.Response(429), httpx.Response(200, json=[])])
    client = HyperliquidClient(httpx.MockTransport(lambda _: next(replies)))
    try:
        with pytest.raises(MarketDataError):
            await client.info("candleSnapshot")
        assert await client.info("candleSnapshot") == []
    finally:
        await client.aclose()
