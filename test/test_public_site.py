"""The anonymous deployment must not expose the local application's powers."""
from types import SimpleNamespace

import httpx
import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import create_app
from config import settings


@pytest.fixture
def public_app(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    return create_app("api")


@pytest.mark.asyncio
async def test_public_site_rejects_private_endpoints_even_with_loopback_forwarding(public_app):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        for method, path in [
            ("GET", "/api/v1/llm-config"), ("PUT", "/api/v1/llm-config"),
            ("GET", "/api/v1/fred-api-config"), ("PUT", "/api/v1/fred-api-config"),
            ("GET", "/api/v1/fred-api-config/check"),
            ("GET", "/api/v1/binance-account"), ("PUT", "/api/v1/binance-account"),
            ("GET", "/api/v1/binance-account/check"), ("GET", "/api/v1/binance-trades?symbol=BTCUSDT"),
            ("GET", "/api/v1/research/workbench"), ("GET", "/api/v1/research/events"),
            ("POST", "/api/v1/research/alerts"), ("POST", "/api/v1/research/alerts/evaluate"),
            ("GET", "/api/v1/research/signals"), ("GET", "/api/v1/research/screeners"),
            ("GET", "/api/v1/chart-workspace/scripts"), ("PUT", "/api/v1/chart-workspace/scripts/attacker"),
            ("GET", "/api/v1/chart-workspace/pine-runs"), ("POST", "/api/v1/chart-workspace/pine-runs"),
            ("POST", "/api/v1/data-health/repair"), ("POST", "/api/v1/signal-lab/liquidity/refresh"),
            ("GET", "/docs"), ("GET", "/openapi.json"),
        ]:
            result = await client.request(method, path, headers={"X-Forwarded-For": "127.0.0.1"}, json={})
            assert result.status_code in {404, 405}, (method, path, result.status_code)


@pytest.mark.asyncio
async def test_public_tools_pages_can_read_their_initial_configuration(public_app):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        response = await client.get("/api/v1/tools/contract")
        assert response.status_code == 200
        contract = response.json()
        assert contract["dca_defaults"]["symbol"] == "BTC/USDT"
        assert "standard" in contract["dca_strategies"]
        assert contract["compare_defaults"]["symbol_a"] == "BTC"
        assert contract["compare_defaults"]["symbol_b"] == "ETH"
        assert contract["dca_max_days"] > 0


@pytest.mark.asyncio
async def test_public_symbol_search_reaches_the_market_without_private_document_access(public_app):
    from app.routers.chart_workspace import services
    from app.contracts.chart_workspace import ChartSymbol

    async def search(query):
        assert query == "AAPL"
        return [ChartSymbol(id="yahoo:stock:AAPL", symbol="AAPL", name="Apple", exchange="NASDAQ", market="stock", currency="USD", timeframes=["1d"])]

    public_app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(search_symbols=search))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        response = await client.get("/api/v1/chart-workspace/symbols/search?query=AAPL")
        assert response.status_code == 200 and response.json()[0]["symbol"] == "AAPL"
        assert (await client.get("/api/v1/chart-workspace/symbols/search?query=")).status_code == 422


@pytest.mark.asyncio
async def test_public_minute_history_reads_bounded_closed_pages_and_preserves_gaps(public_app, monkeypatch):
    from app.routers.chart_workspace import services
    from app.contracts.chart_workspace import ChartSymbol
    from app.services.chart_workspace_market import ChartWorkspaceMarket

    minute = 60_000
    key = "binance:spot:BTCUSDT"
    symbol = ChartSymbol(id=key, symbol="BTCUSDT", name=key, exchange="binance", market="spot",
                         currency="USDT", timeframes=["1m"])
    calls = []
    rows = [[i * minute, 100, 102, 99, 101, 10] for i in range(2002)]

    def cached(storage, tf, start, end):
        calls.append((storage, tf, start, end))
        return rows[:1500] + rows[1501:]

    async def resolve(value):
        assert value == key
        return symbol

    async def gap(info, tf, limit, start, end):
        assert (info, tf, limit, start, end) == (symbol, "1m", 1000, 1500 * minute, 1501 * minute - 1)
        return []

    market = ChartWorkspaceMarket(None, None, kline_store=SimpleNamespace(get_range=cached))
    monkeypatch.setattr(market, "resolve", resolve)
    monkeypatch.setattr(market.history.crypto, "fetch_rows", gap)
    public_app.dependency_overrides[services] = lambda: SimpleNamespace(market=market)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
            path = "/api/v1/chart-workspace/minute-history"
            params = {"symbol": key, "start": minute, "end": 2001 * minute}
            response = await client.get(path, params=params)
            assert response.status_code == 200
            assert response.json()["rows"] == rows[1:1500] + rows[1501:2001]
            for end in (minute, 2 * minute + 1, 20_002 * minute):
                assert (await client.get(path, params={**params, "end": end})).status_code == 422
            assert calls == [("BTC/USDT", "1m", minute, 2001 * minute - 1)]
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_public_symbol_icons_are_readable_and_keep_browser_cache_headers(public_app):
    from app.routers.chart_workspace import services

    async def get_icon(asset):
        assert asset == "BTC"
        return SimpleNamespace(content=b"public-logo", media_type="image/png", etag='"logo-v1"')

    public_app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(icons=SimpleNamespace(get=get_icon)))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        response = await client.get("/api/v1/chart-workspace/symbol-icons/BTC")
        assert response.status_code == 200 and response.content == b"public-logo"
        assert response.headers["content-type"] == "image/png"
        assert "max-age=86400" in response.headers["cache-control"]
        assert "no-store" not in response.headers["cache-control"]
        cached = await client.get("/api/v1/chart-workspace/symbol-icons/BTC", headers={"If-None-Match": response.headers["etag"]})
        assert cached.status_code == 304 and not cached.content
        assert (await client.post("/api/v1/chart-workspace/symbol-icons/BTC")).status_code in {404, 405}


@pytest.mark.asyncio
async def test_public_defaults_are_code_defaults_without_personal_repository_access(public_app):
    public_app.state.runtime_services = SimpleNamespace(require_api=lambda: pytest.fail("Defaults must not read personal storage"))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        scripts = (await client.get("/api/v1/chart-workspace/defaults/scripts")).json()
        assert len(scripts) == 2 and all(row["readonly"] for row in scripts)
        assert all("source" in row["data"] for row in scripts)
        assert (await client.get("/api/v1/chart-workspace/defaults/layouts")).json() == []
        assert (await client.get("/api/v1/chart-workspace/defaults/watchlists")).json()[0]["id"] == "default"


@pytest.mark.asyncio
async def test_public_pattern_search_can_create_poll_and_cancel_without_private_records(public_app):
    import asyncio
    from app.routers.chart_workspace import services
    from app.services.chart_pattern_search import ChartPatternSearch
    from test.test_chart_patterns import Market, dataset, SYMBOL, START, STEP

    market = Market(dataset())
    patterns = ChartPatternSearch(market)
    public_app.dependency_overrides[services] = lambda: SimpleNamespace(patterns=patterns)
    body = {"symbol": SYMBOL.id, "timeframe": "5m", "end": START + 2360 * STEP,
            "search_start": START, "bars": 60, "horizon": 20}
    base = "/api/v1/chart-workspace/pattern-searches"
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
            created = await client.post(base, json=body)
            assert created.status_code == 200, created.text
            key = created.json()["id"]
            await asyncio.gather(*list(patterns.tasks.values()))
            polled = await client.get(base + "/" + key)
            assert polled.status_code == 200
            result = polled.json()
            assert result["status"] == "completed" and result["result"]["matches"]
            second = await client.post(base, json=body)
            assert second.status_code == 200
            assert second.json()["id"] != key and second.json()["status"] == "completed"
            assert second.json()["result"] == result["result"]

            async def waiting_query(*args):
                await asyncio.Event().wait()

            market.replay_bars = waiting_query
            pending = await client.post(base, json={**body, "top_k": 3})
            assert pending.status_code == 200 and pending.json()["status"] in {"queued", "running"}
            cancelled = await client.post(base + "/" + pending.json()["id"] + "/cancel")
            assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
            assert (await client.get(base + "/missing")).status_code == 404
            assert (await client.get("/api/v1/chart-workspace/scripts")).status_code == 404
            assert (await client.post("/api/v1/chart-workspace/pine-runs", json={})).status_code in {404, 405}
    finally:
        await patterns.close()


@pytest.mark.asyncio
async def test_public_limits_actual_body_and_rejects_arbitrary_hosts(public_app):
    async def chunks():
        for _ in range(9):
            yield b"x" * 8192

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        assert (await client.post("/api/v1/tools/dca_simulate", content=chunks())).status_code == 413
        assert (await client.get("/api/v1/chart-workspace/defaults/scripts?" + "q=" + "x" * 8193)).status_code == 413
        assert (await client.get("/", headers={"Host": "attacker.invalid"})).status_code == 400


def test_cross_site_websockets_are_rejected_before_runtime_access(public_app):
    client = TestClient(public_app, base_url="https://trade.blacknico.com")
    for origin in ("https://attacker.invalid", "null", "http://trade.blacknico.com"):
        with pytest.raises(WebSocketDisconnect) as error:
            with client.websocket_connect("wss://trade.blacknico.com/api/v1/chart-workspace/stream", headers={"Origin": origin}):
                pytest.fail("Cross-site websocket was accepted")
        assert error.value.code == 1008


@pytest.mark.asyncio
async def test_public_ai_factory_never_reads_credentials(monkeypatch):
    from app.infra.llm_client import LLMClientFactory

    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    config = SimpleNamespace(read_effective_config=lambda: pytest.fail("Public mode must never read model credentials"))
    factory = LLMClientFactory(config)
    try:
        assert factory() is None
    finally:
        await factory.aclose()


@pytest.mark.asyncio
async def test_public_quotes_reuse_the_shared_feed_and_bound_live_channels(monkeypatch):
    import asyncio
    from app.contracts.chart_workspace import ChartSymbol
    from app.services.chart_workspace_market import ChartWorkspaceMarket

    monkeypatch.setattr(settings, "PUBLIC_SITE", True)

    async def snapshot():
        return {"spot_ticker": {"items": [{"symbol": "BTCUSDT", "last_price": 100,
            "price_change": 5, "price_change_pct": 5.2, "close_time": 12345}]}}

    market = ChartWorkspaceMarket(SimpleNamespace(snapshot_service=SimpleNamespace(get_market_page_snapshot_data=snapshot)), None)
    info = ChartSymbol(id="binance:spot:BTCUSDT", symbol="BTCUSDT", name="BTC/USDT", exchange="binance",
        market="spot", currency="USDT", timeframes=["1m"])
    market.catalog[info.id] = info

    async def symbols():
        return [info]

    async def pump(*args):
        await asyncio.Event().wait()

    market.symbols, market.streams._pump = symbols, pump
    try:
        quote = (await market.quotes([info.id]))[0]
        assert quote.price == 100 and quote.updated_at == 12345 and quote.error is None
        for index in range(32):
            market.subscribe(str(index), "1m", asyncio.Queue())
        market.subscribe("0", "1m", asyncio.Queue())
        with pytest.raises(ValueError, match="实时行情连接已满"):
            market.subscribe("33", "1m", asyncio.Queue())
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_public_asset_response_does_not_read_research_or_signals(monkeypatch):
    from app.services.asset_research_service import AssetResearchService

    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    private = SimpleNamespace(get_workbench=lambda **_: pytest.fail("Private research was read"),
        list_signals=lambda **_: pytest.fail("Private signals were read"))
    service = AssetResearchService(research_repository=private, signal_repository=private,
        market_query_service=None, index_data_service=None, binance_market_service=None,
        binance_web3_heat_rank_service=None, binance_web3_token_service=None, pair_compare_service=None)

    async def market(*args):
        return {"currentPrice": 100, "indicators": None, "history": [], "marketContext": {}, "issues": []}

    service._load_market = market
    result = await service.get_asset(symbol="BTC/USDT", timeframe="1h", history_days=30)
    assert result.currentPrice == 100
    assert result.watchItems == result.notes == result.alerts == result.events == result.signals == []


@pytest.mark.asyncio
async def test_public_monitor_linkage_only_loads_listed_crypto(public_app):
    from unittest.mock import AsyncMock

    from app.contracts.dto.binance.page import BinanceLinkageResponse
    from app.dependencies import get_binance_market_intel_service
    from app.services.market.binance_market_page_service import BinanceMarketPageService

    page = BinanceMarketPageService(spot=None, usdm=None, snapshot_service=None)
    scores = page.scores
    scores.linkage.snapshot = AsyncMock(return_value=BinanceLinkageResponse(
        revision=1, as_of=2, items=[], insufficient=[], pending=0, failed=[],
    ))

    async def load_pairs():
        scores._pairs = {"spot:BTCUSDT": SimpleNamespace(asset_class="crypto"),
                         "usdm:STOCKUSDT": SimpleNamespace(asset_class="tradfi")}

    page.get_pairs = load_pairs
    public_app.dependency_overrides[get_binance_market_intel_service] = lambda: SimpleNamespace(page=page)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=public_app), base_url="https://trade.blacknico.com") as client:
        path = "/api/v1/binance/market/linkage"
        initial = await client.get("/api/v1/binance/market/scores", params={"priority": "spot:BTCUSDT", "asset_class": "crypto"})
        assert initial.status_code == 200
        assert initial.json()["items"] == []
        keys = ["spot:BTCUSDT", "spot:BTCUSDT", "usdm:STOCKUSDT", "spot:UNKNOWNUSDT"]
        result = await client.post(path, json={"keys": keys, "since": 8, "shapes": True})
        assert result.status_code == 200
        assert result.json()["insufficient"] == keys[2:]
        assert (await client.post(path, json={"keys": ["x"] * 2001})).status_code == 422
        assert (await client.post(path, json={"keys": ["x" * 65536]})).status_code == 413
        scores.linkage.snapshot.assert_awaited_once_with(keys[:1], 8, shapes=True)
