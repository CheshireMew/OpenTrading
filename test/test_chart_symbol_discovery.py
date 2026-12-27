"""Discover new exchange listings through the same catalog and chart adapters."""
from __future__ import annotations

import asyncio
import json
import time
from collections import Counter
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.infra.market_data.binance_api import BinanceApiSupport
from app.routers.chart_workspace import router, services
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.services.market.binance_market_pairs import load_market_pairs
from app.services.market.binance_market_scores import BinanceMarketScores
from app.services.market.binance_spot_market import BinanceSpotMarketService
from app.services.market.binance_usdm_market import BinanceUsdmMarketService
from app.services.market.equity_catalog_service import EquityCatalogService


def listing(base, *, contract="TRADIFI_PERPETUAL", status="TRADING", quote="USDT"):
    return {"symbol": base + quote, "baseAsset": base, "quoteAsset": quote,
            "status": status, "contractType": contract,
            "filters": [{"filterType": "PRICE_FILTER", "tickSize": "0.01"},
                        {"filterType": "LOT_SIZE", "stepSize": "0.01"}]}


@pytest_asyncio.fixture
async def exchange_market(monkeypatch):
    state = {"futures": [listing("BTC", contract="PERPETUAL"), listing("QQQ"),
                          listing("UNITREE"), listing("XAU"),
                          listing("DELIVERY", contract="CURRENT_QUARTER"),
                          listing("PAUSED", status="HALT"), listing("OTHERQUOTE", quote="USDC")],
             "spot": [listing("BTC")],
             "calls": Counter(), "gate": None, "started": asyncio.Event(), "fail": False}

    async def respond(request):
        state["calls"][(request.url.host, request.url.path)] += 1
        futures = request.url.host == "fapi.binance.com"
        if request.url.path.endswith("exchangeInfo"):
            if futures:
                state["started"].set()
                if state["gate"] is not None:
                    await state["gate"].wait()
                if state["fail"]:
                    raise httpx.ReadTimeout("catalog temporarily unavailable", request=request)
            return httpx.Response(200, json={"symbols": state["futures"] if futures else state["spot"]})
        if request.url.path.endswith("premiumIndex"):
            return httpx.Response(200, json=[{"symbol": "BTCUSDT", "markPrice": "102", "lastFundingRate": "-0.0002"}])
        if request.url.path.endswith("klines"):
            return httpx.Response(200, json=[
                [stamp, "100", "103", "99", "101", "10", stamp + 59999, "0", 1, "0", "0", "0"]
                for stamp in (0, 60000)
            ])
        if request.url.path.endswith("ticker/24hr"):
            bases = state["futures"] if futures else state["spot"]
            return httpx.Response(200, json=[{"symbol": row["symbol"], "lastPrice": "101",
                "priceChange": "1", "priceChangePercent": row.get("change", "1"), "closeTime": 120000}
                for row in bases if row.get("hasTicker", True)])
        raise AssertionError(f"Unexpected exchange endpoint: {request.url}")

    clients = [BinanceApiSupport(base_url=url, cache_namespace="discovery-test")
               for url in ("https://api.binance.com", "https://fapi.binance.com")]
    for client in clients:
        client.max_retries = 1
        client._client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    store = SimpleNamespace(save_items=lambda **kwargs: None, list_items=lambda **kwargs: [])
    market = ChartWorkspaceMarket(SimpleNamespace(
        spot=BinanceSpotMarketService(clients[0], research_store=store),
        usdm=BinanceUsdmMarketService(clients[1], research_store=store)), None)

    async def okx(*args):
        return {"tickSz": "0.01", "lotSz": "1"}

    monkeypatch.setattr(market.http, "okx_symbol", okx)
    monkeypatch.setattr("app.services.chart_workspace_market.settings.PUBLIC_SITE", False)
    try:
        yield market, state
    finally:
        await market.close()
        await asyncio.gather(*(client.aclose() for client in clients))


@pytest.mark.asyncio
async def test_market_monitor_only_scores_usdt_spot_and_perpetuals(exchange_market):
    market, state = exchange_market
    state["futures"][1]["filters"][0]["tickSize"] = "0.10000000"
    state["spot"].extend([listing("BTC", quote="TRY"), listing("BTC", quote="USDC")])
    binance = market.feeds.binance
    result = await load_market_pairs(binance.spot, binance.usdm, usdt_monitor=True)
    assert [(p.symbol, p.tick_size) for p in result.items if p.coarse_tick] == [("QQQUSDT", 0.1)]
    assert {row.symbol for row in result.items if row.asset_class == "tradfi"} == {"QQQUSDT", "UNITREEUSDT", "XAUUSDT"}
    assert {row.symbol for row in result.items if row.asset_class == "crypto"} == {"BTCUSDT"}
    assert {(row.market, row.symbol) for row in result.items} == {
        ("spot", "BTCUSDT"), ("usdm", "BTCUSDT"), ("usdm", "QQQUSDT"),
        ("usdm", "UNITREEUSDT"), ("usdm", "XAUUSDT"),
    }


@pytest.mark.asyncio
async def test_bstocks_merge_only_with_the_matching_equity_perpetual(exchange_market):
    market, state = exchange_market
    binance = market.feeds.binance
    aliases = {"MUB": "MU", "SNDKB": "SNDK", "SKHYB": "SKHY", "BBB": "BBX",
               "QNTB": "QNTX", "STXB": "STXX", "USDEB": "USDEX", "TENCENTB": "TENCENT"}
    # BNB and BB are crypto despite the suffix. NEXTB has no equity future.
    spots = [*aliases, "NEXTB", "BNB", "BB"]
    state["spot"] = [listing(base) for base in spots]
    state["futures"] = [
        {**listing(base), "underlyingType": "HK_EQUITY" if base == "TENCENT" else "EQUITY"}
        for base in [*aliases.values(), "SKHYNIX", "BN"]
    ] + [listing("BB", contract="PERPETUAL"), listing("QNT", contract="PERPETUAL"),
         {**listing("NEXT"), "underlyingType": "COMMODITY"}]
    calls = []

    def products(request):
        calls.append(request.url.path)
        if len(calls) > 1:
            return httpx.Response(503)
        return httpx.Response(200, json={"data": [
            {"s": base + "USDT", "q": "USDT", "b": base, "st": "TRADING",
             "tags": ["bStocks"] if base in aliases or base == "NEXTB" else []}
            for base in spots
        ]})

    catalog = EquityCatalogService(transport=httpx.MockTransport(products))
    scores = BinanceMarketScores(binance.spot, binance.usdm)
    try:
        result = await load_market_pairs(binance.spot, binance.usdm, usdt_monitor=True, equity_catalog=catalog)
        scores.update_pairs(result)
        assert result.load_errors == []
        assert {p.symbol for p in result.items if p.market == "spot" and p.asset_class == "crypto"} == {
            "BNBUSDT", "BBUSDT"}
        assert result.contract_by_spot == {s + "USDT": f + "USDT" for s, f in aliases.items()} | {"BBUSDT": "BBUSDT"}
        assert {k for k in scores._pairs if k.startswith("spot:")} == {"spot:NEXTBUSDT", "spot:BNBUSDT"}
        assert "usdm:SKHYUSDT" in scores._pairs and "usdm:SKHYNIXUSDT" in scores._pairs
        assert (await catalog.get_binance_bstock_tickers())["MUBUSDT"] == "MU"
        assert len(calls) == 1 and calls[0].endswith("/get-products")
        catalog._bstocks_refresh_at = 0
        state["fail"] = True
        stale = await load_market_pairs(binance.spot, binance.usdm, usdt_monitor=True, equity_catalog=catalog)
        scores.update_pairs(stale)
        assert len(calls) == 2 and stale.load_errors == ["usdmListings"]
        assert stale.contract_by_spot == result.contract_by_spot
        assert "spot:MUBUSDT" not in scores._pairs
        state["fail"] = False
        state["futures"] = [r for r in state["futures"] if r["symbol"] != "MUUSDT"]
        after = await load_market_pairs(binance.spot, binance.usdm, usdt_monitor=True, equity_catalog=catalog)
        scores.update_pairs(after)
        assert "MUBUSDT" not in after.contract_by_spot
        assert scores._pairs["spot:MUBUSDT"].asset_class == "tradfi"
    finally:
        await scores.shutdown()
        await catalog.aclose()


@pytest.mark.asyncio
async def test_hyperliquid_outage_preserves_listings_and_does_not_replace_binance_quotes(exchange_market):
    from app.infra.market_data.hyperliquid import HyperliquidClient
    from app.services.chart_hyperliquid import ChartHyperliquidMarket

    market, _ = exchange_market
    offline = False
    spot = {"tokens": [{"index": 0, "name": "USDC"}, {"index": 5, "name": "HYPE", "szDecimals": 2}],
            "universe": [{"tokens": [5, 0], "name": "@107"}]}
    perp = {"collateralToken": 0, "universe": [{"name": "BTC", "szDecimals": 5}]}

    def respond(request):
        if offline:
            return httpx.Response(503)
        return httpx.Response(200, json={
            "spotMeta": spot, "allPerpMetas": [perp],
            "metaAndAssetCtxs": [perp, [{"midPx": "105", "prevDayPx": "102"}]],
        }[json.loads(request.content)["type"]])

    market.feeds.hyperliquid = ChartHyperliquidMarket(HyperliquidClient(httpx.MockTransport(respond)))
    keys = ["binance:usdm:BTCUSDT", "hyperliquid:usdm:BTC"]
    listed = await market.symbols(wait_for_refresh=True)
    assert set(keys).issubset({item.id for item in listed})
    assert [q.price for q in await market.quotes(keys)] == [101, 105]
    offline = True
    market.directory._catalog_checked["hyperliquid:usdm"] = (0, True)
    market.pricing.quote_cache.clear()
    refreshed = await market.symbols(wait_for_refresh=True)
    assert set(keys).issubset({item.id for item in refreshed})
    original, unavailable = await market.quotes(keys)
    assert original.price == 101 and not original.error
    assert unavailable.id == keys[1] and unavailable.price is None and unavailable.error


@pytest.mark.asyncio
async def test_binance_direct_chart_only_loads_its_venue(exchange_market):
    market, state = exchange_market
    assert (await market.resolve("binance:usdm:BTCUSDT")).market == "usdm"
    assert set(market.directory._catalog_checked) == {"binance:usdm"}
    assert not state["calls"][("api.binance.com", "/api/v3/exchangeInfo")]
    await market.symbols(wait_for_refresh=True)
    assert state["calls"][("api.binance.com", "/api/v3/exchangeInfo")] == 1
    assert state["calls"][("fapi.binance.com", "/fapi/v1/exchangeInfo")] == 1


@pytest.mark.asyncio
async def test_market_pairs_include_all_active_quotes_and_contracts_with_direct_charts(exchange_market):
    market, state = exchange_market
    state["spot"].extend(listing(f"S{i}") for i in range(100))
    state["spot"].extend([
        {**listing("ETH", quote="BTC"), "change": "-8.2"},
        {**listing("NEW"), "hasTicker": False},
        {**listing("NO"), "isSpotTradingAllowed": False},
    ])
    state["futures"].append({**listing("COIN", quote="USD"), "marginAsset": "COIN"})
    binance = market.feeds.binance
    result = await load_market_pairs(binance.spot, binance.usdm)
    assert not result.load_errors
    rows = {(r.market, r.symbol): r for r in result.items}
    assert len(rows) == len(result.items) == 103 + 6
    assert not {"NOUSDT", "PAUSEDUSDT", "COINUSD"} & {item.symbol for item in result.items}
    assert rows["spot", "BTCUSDT"].funding_rate_pct is None
    assert rows["usdm", "BTCUSDT"].funding_rate_pct == -0.02
    assert rows["spot", "ETHBTC"].price_change_pct == -8.2
    assert rows["spot", "NEWUSDT"].price_change_pct is None
    assert sum(state["calls"].values()) == 5
    for venue, symbol in (("spot", "ETHBTC"), ("usdm", "OTHERQUOTEUSDC"), ("usdm", "DELIVERYUSDT")):
        chart = await market.bars(f"binance:{venue}:{symbol}", "5m", limit=2, start=0, end=599999)
        assert chart.symbol.currency == rows[venue, symbol].quote_asset
        assert chart.symbol.symbol == symbol


@pytest.mark.asyncio
async def test_catalog_discovers_crypto_and_tradfi_without_a_symbol_allowlist(exchange_market):
    market, state = exchange_market
    # A new perpetual family must not appear in the ranking without its chart.
    state["futures"].append({**listing("NEW", contract="NEW_PERPETUAL"), "underlyingSubType": ["TradFi"]})
    catalog = {item.id: item for item in await market.symbols(wait_for_refresh=True)}
    binance = market.feeds.binance
    result = await load_market_pairs(binance.spot, binance.usdm, usdt_monitor=True)
    assert any(row.symbol == "NEWUSDT" and row.asset_class == "tradfi" for row in result.items)
    assert "binance:usdm:NEWUSDT" in catalog
    assert {"binance:spot:BTCUSDT", "binance:usdm:BTCUSDT", "binance:usdm:QQQUSDT",
            "binance:usdm:UNITREEUSDT", "binance:usdm:XAUUSDT"} <= catalog.keys()
    assert catalog["binance:usdm:OTHERQUOTEUSDC"].currency == "USDC"
    assert catalog["binance:usdm:DELIVERYUSDT"].metadata["is_delivery"]
    assert "binance:usdm:PAUSEDUSDT" not in catalog
    assert catalog["binance:usdm:QQQUSDT"].metadata["mincontract"] == 0.01


@pytest.mark.asyncio
async def test_watchlist_search_and_chart_keep_every_binance_quote_and_market_separate(exchange_market):
    market, state = exchange_market
    state["spot"].extend([listing("ETH", quote=q) for q in ("USDC", "BTC", "U", "TRY")])
    state["spot"][-1]["filters"][0]["tickSize"] = "10.0000"
    state["spot"].append({**listing("NO", quote="USDC"), "isSpotTradingAllowed": False})
    state["futures"].extend([
        listing("ETH", quote="USDC", contract="PERPETUAL"),
        {**listing("BTC", contract="NEXT_QUARTER"), "symbol": "BTCUSDT_270625"},
    ])
    keys = ["binance:spot:ETHUSDC", "binance:usdm:ETHUSDC"]
    for query in ("ethusdc", "ETH/USDC", "eth-usdc"):
        assert [item.id for item in await market.search_symbols(query)] == keys
    assert [item.id for item in await market.search_symbols("BINANCE:ETHUSDC.P")] == keys[1:]
    assert [item.id for item in await market.search_symbols("BINANCE:ETHUSDC")] == keys[:1]
    catalog = {s.id: s for s in await market.symbols(wait_for_refresh=True)}
    assert "binance:spot:NOUSDC" not in catalog
    meta = catalog["binance:spot:ETHTRY"].metadata
    assert meta["minmove"] / meta["pricescale"] == meta["mintick"] == 10
    for quote in ("BTC", "U", "TRY"):
        key = f"binance:spot:ETH{quote}"
        assert catalog[key].name == f"ETH/{quote}"
        keys.append(key)
    dated = "binance:usdm:BTCUSDT_270625"
    assert catalog[dated].name == "BTC/USDT 270625"
    keys.append(dated)
    for key in keys:
        history = await market.bars(key, "1m", limit=2, start=0, end=119999)
        assert history.symbol.id == key and history.bars
        assert market.storage_symbol(history.symbol) == (catalog[key].name if ":spot:" in key else key)
    assert [q.id for q in await market.quotes(keys) if q.price == 101 and not q.error] == keys


@pytest.mark.asyncio
async def test_coin_margined_perpetual_and_delivery_use_their_own_market(exchange_market):
    market, _ = exchange_market
    calls = []
    symbols = ["BTCUSD_PERP", "BTCUSD_270326", "BTCUSD_270625"]

    async def request(path, **kwargs):
        calls.append(path)
        if path == "/dapi/v1/exchangeInfo":
            return {"symbols": [
                {**listing("BTC", quote="USD", contract="PERPETUAL" if i == 0 else "CURRENT_QUARTER"),
                 "symbol": symbol, "contractStatus": "TRADING" if i < 3 else "DELIVERED", "contractSize": 100}
                for i, symbol in enumerate([*symbols, "BTCUSD_251226"])]}
        if path == "/dapi/v1/klines":
            assert kwargs["params"]["symbol"] == symbols[0]
            return [[0, "100", "103", "99", "101", "10", 59999, "0", 1, "0", "0", "0"]]
        if path == "/dapi/v1/ticker/24hr":
            return [{"symbol": s, "lastPrice": str(300 + i), "priceChange": "1", "priceChangePercent": "1",
                     "closeTime": 60000} for i, s in enumerate(symbols)]
        raise AssertionError(path)

    market.binance.coinm_client = SimpleNamespace(get_json=request)
    listed = [s for s in await market.symbols(wait_for_refresh=True) if s.market == "coinm"]
    assert [s.symbol for s in listed] == symbols
    assert [s.name for s in listed] == ["BTC/USD", "BTC/USD 270326", "BTC/USD 270625"]
    assert [s.metadata["is_delivery"] for s in listed] == [False, True, True]
    assert [s.id for s in await market.search_symbols("BTCUSD.P")] == [listed[0].id]
    history = await market.bars(listed[0].id, "1m", limit=1, start=0, end=59999)
    assert history.bars[0].close == 101 and market.storage_symbol(history.symbol) == listed[0].id
    assert [q.price for q in await market.quotes([s.id for s in listed])] == [300, 301, 302]
    assert calls == ["/dapi/v1/exchangeInfo", "/dapi/v1/klines", "/dapi/v1/ticker/24hr"]


@pytest.mark.asyncio
async def test_new_listing_appears_after_expiry_and_failed_refresh_retains_the_last_catalog(exchange_market):
    market, state = exchange_market
    await market.symbols(wait_for_refresh=True)
    endpoint = ("fapi.binance.com", "/fapi/v1/exchangeInfo")
    state["futures"].append(listing("NEWLISTING"))
    assert "binance:usdm:NEWLISTINGUSDT" not in {s.id for s in await market.symbols(wait_for_refresh=True)}
    assert state["calls"][endpoint] == 1
    market.directory._catalog_checked["binance:usdm"] = (time.time() - 601, True)
    refreshed = await market.symbols(wait_for_refresh=True)
    assert "binance:usdm:NEWLISTINGUSDT" in {s.id for s in refreshed}
    assert state["calls"][endpoint] == 2
    state["fail"] = True
    market.directory._catalog_checked["binance:usdm"] = (0, True)
    assert {s.id for s in await market.symbols(wait_for_refresh=True)} == {s.id for s in refreshed}
    state["fail"] = False
    state["futures"] = [r for r in state["futures"] if r["baseAsset"] != "NEWLISTING"]
    market.directory._catalog_checked["binance:usdm"] = (0, False)
    assert "binance:usdm:NEWLISTINGUSDT" not in {s.id for s in await market.symbols(wait_for_refresh=True)}


@pytest.mark.asyncio
async def test_completed_catalog_wait_is_shared_and_cancellation_keeps_exchange_refresh_alive(exchange_market):
    market, state = exchange_market
    state["gate"] = asyncio.Event()
    first = asyncio.create_task(market.symbols(wait_for_refresh=True))
    await asyncio.wait_for(state["started"].wait(), 1)
    second = asyncio.create_task(market.symbols(wait_for_refresh=True))
    await asyncio.sleep(0)
    assert not first.done() and not second.done()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert not market.directory._catalog_tasks["binance:usdm"].cancelled()
    state["gate"].set()
    catalog = await asyncio.wait_for(second, 1)
    assert "binance:usdm:QQQUSDT" in {s.id for s in catalog}
    assert state["calls"][("fapi.binance.com", "/fapi/v1/exchangeInfo")] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["binance:spot:BTCUSDT", "binance:usdm:BTCUSDT",
                                  "binance:usdm:QQQUSDT", "binance:usdm:UNITREEUSDT", "binance:usdm:XAUUSDT"])
async def test_discovered_products_load_history_replay_and_quotes_from_their_own_market(exchange_market, key):
    market, state = exchange_market
    await market.symbols(wait_for_refresh=True)
    history = await market.bars(key, "1m", limit=2, start=0, end=119999)
    assert [bar.time for bar in history.bars] == [0, 60000]
    assert all(bar.closed and bar.high == 103 and bar.volume == 10 for bar in history.bars)
    replay = await market.replay_bars(key, "1m", 2, 0, 120000)
    assert replay.bars == history.bars
    quote = (await market.quotes([key]))[0]
    assert quote.error is None and quote.price == 101 and quote.change_pct == 1
    spot = ":spot:" in key
    host, prefix = ("api.binance.com", "/api/v3") if spot else ("fapi.binance.com", "/fapi/v1")
    # Replay reuses the identical closed history page instead of downloading it again.
    assert state["calls"][(host, prefix + "/klines")] == 1
    assert state["calls"][(host, prefix + "/ticker/24hr")] == 1
    if not spot:
        assert market.storage_symbol(history.symbol) == key


@pytest.mark.asyncio
async def test_discovered_tradfi_product_receives_native_futures_kline_updates(exchange_market, monkeypatch):
    market, _ = exchange_market
    await market.symbols(wait_for_refresh=True)
    urls = []

    class Stream:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def recv(self):
            await asyncio.sleep(0)
            return json.dumps({"E": 60001, "k": {"t": 60000, "T": 119999, "o": "101",
                "h": "104", "l": "100", "c": "102", "v": "11", "x": False}})

    def websocket(url):
        urls.append(url)
        return Stream()

    monkeypatch.setattr(market.http, "websocket", websocket)
    queue = asyncio.Queue()
    key = "binance:usdm:QQQUSDT"
    market.subscribe(key, "1m", queue)
    try:
        while True:
            event = await asyncio.wait_for(queue.get(), 1)
            if event["type"] == "bar" and event.get("live"):
                break
        assert event["symbol"] == key and event["bar"]["close"] == 102
        assert event["bar"]["closed"] is False and event["observed_at"] == 60001
        assert urls == ["wss://fstream.binance.com/market/ws/qqqusdt@kline_1m"]
    finally:
        market.unsubscribe(key, "1m", queue)


def test_catalog_endpoint_passes_the_optional_completed_refresh_wait():
    waits = []

    class Market:
        async def symbols(self, *, wait_for_refresh=False):
            waits.append(wait_for_refresh)
            return []

    application = FastAPI()
    application.include_router(router)
    application.dependency_overrides[services] = lambda: SimpleNamespace(market=Market())
    with TestClient(application) as client:
        assert client.get("/chart-workspace/symbols").json() == []
        assert client.get("/chart-workspace/symbols?wait=true").json() == []
    assert waits == [False, True]
