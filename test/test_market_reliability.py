"""Regressions for stale observations, source finality and mixed-source latency."""
import asyncio
import time
from datetime import date, datetime, timezone
from types import SimpleNamespace

import httpx
import pytest

from app.contracts.chart_workspace import ChartQuote, ChartSymbol
from app.domain.market.candles import recent_candles
from app.domain.market.history.coverage import expected_dates
from app.domain.market.history.models import Instrument, PriceBar, PriceSnapshot
from app.infra.market_data.chart import ChartMarketClient
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.services.market.binance_breakout_monitor import BinanceBreakoutMonitor
from app.services.market.binance_contract_oi_enricher import BinanceContractOpenInterestEnricher
from app.services.market.history.prices import PriceService
from app.services.market.history_query_service import MarketHistoryQueryService
from app.services.market.realtime_service import RealtimeService
from config import settings


@pytest.mark.asyncio
async def test_old_stored_oi_does_not_short_circuit_refresh_and_windows_use_timestamps():
    now = int(time.time() * 1000)
    old = [{"timestamp": now - 7 * 86400000 + i * 3600000, "sum_open_interest": 100 + i} for i in range(25)]
    calls = []

    class Usdm:
        def get_cached_open_interest_stats(self, **kwargs):
            return {"items": old}

        async def get_open_interest_stats(self, **kwargs):
            calls.append(kwargs)
            return {"items": [{"timestamp": now - 4 * 3600000, "sum_open_interest": 100},
                              {"timestamp": now, "sum_open_interest": 110}]}

    for _ in range(2):
        value = (await BinanceContractOpenInterestEnricher(Usdm()).load_changes([{"symbol": "BTCUSDT"}]))["BTCUSDT"]
        assert value["open_interest"] == 110
        assert value["oi_change_1h_pct"] is None
        assert value["oi_change_4h_pct"] == pytest.approx(10)
    assert len(calls) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("stale,gap", [(True, False), (False, True), (False, False)])
async def test_breakout_scores_only_current_contiguous_candles(stale, gap):
    now = int(time.time() * 1000)

    async def klines(market, symbol, timeframe, limit):
        step = 900000 if timeframe == "15m" else 3600000
        last = now // step * step - (7 * 86400000 if stale else 0)
        return {"items": [{"open_time": last - (79 - i) * step, "open": 100 + i,
                           "high": 102 + i, "low": 99 + i, "close": 101 + i}
                          for i in range(80) if not (gap and i == 50)]}

    item = {"market": "spot", "symbol": "BTCUSDT", "price_change_pct": 8}
    await BinanceBreakoutMonitor(klines)._enrich_candidate(item)
    if stale or gap:
        assert item["follow_status"] == "数据不足"
        assert not item["structure_ok"] and item.get("rsi_15m") is None
    else:
        assert item["rsi_15m"] is not None


@pytest.mark.asyncio
async def test_okx_unconfirmed_past_candle_is_visible_but_never_finalized():
    stamp = int(time.time() * 1000) // 60000 * 60000 - 120000
    saved = []
    store = SimpleNamespace(get_range=lambda *args: [], save=lambda *args: saved.extend(args[2]))
    raw = [str(stamp), "100", "102", "99", "101", "10", "1000", "1000", "0"]
    market = ChartWorkspaceMarket(None, None, kline_store=store)
    await market.http.aclose()
    market.http = ChartMarketClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"code": "0", "data": [raw]})))
    info = ChartSymbol(id="okx:spot:OKB-USDT", symbol="OKB-USDT", name="OKB", exchange="okx", market="spot", currency="USDT", timeframes=["1m"])
    market.catalog[info.id] = info
    market.catalog_at = time.time()
    market.directory._static_catalog_ready = True
    try:
        result = await market.bars(info.id, "1m", limit=1, end=stamp + 59999)
        assert len(result.bars) == 1 and not result.bars[0].closed
        assert saved == []
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_slow_index_does_not_hold_crypto_quotes_and_background_result_is_reused(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    now = int(time.time() * 1000)
    snapshot = {"updated_at": now, "spot_ticker": {"items": [{"symbol": "BTCUSDT", "last_price": 100,
                "price_change": 1, "price_change_pct": 1, "close_time": now}]}}

    async def read_snapshot():
        return snapshot

    market = ChartWorkspaceMarket(SimpleNamespace(snapshot_service=SimpleNamespace(get_market_page_snapshot_data=read_snapshot)), None)
    btc = ChartSymbol(id="binance:spot:BTCUSDT", symbol="BTCUSDT", name="BTC", exchange="binance", market="spot", currency="USDT", timeframes=["5m"])
    index = ChartSymbol(id="index:index:US_VIX", symbol="US_VIX", name="VIX", exchange="CBOE", market="index", currency="PTS", timeframes=["1d"])
    market.catalog = {btc.id: btc, index.id: index}
    release, calls = asyncio.Event(), []

    async def symbols(**kwargs):
        return list(market.catalog.values())

    async def slow_quote(symbol):
        calls.append(symbol)
        await release.wait()
        return ChartQuote(id=index.id, price=20, updated_at=now)

    market.symbols = symbols
    market.indices.quote = slow_quote
    try:
        quotes = await asyncio.wait_for(market.quotes([btc.id, index.id]), 1)
        assert quotes[0].price == 100 and quotes[1].error
        assert not market.pricing.quote_tasks[index.id].done()
        release.set()
        await market.pricing.quote_tasks[index.id]
        await asyncio.sleep(0)
        quotes = await market.quotes([btc.id, index.id])
        assert quotes[1].price == 20 and quotes[1].updated_at == now
        assert len(calls) == 1
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_recent_internal_gap_is_reported_and_cannot_produce_live_indicators():
    now = int(time.time() * 1000) // 60000 * 60000
    rows = [[now - (299 - i) * 60000, 100 + i, 102 + i, 99 + i, 101 + i, 1] for i in range(300) if i != 150]
    candles = recent_candles(rows, now, "cached_history", "1m")
    data = SimpleNamespace(get_recent_candle_snapshot=lambda *args, **kwargs: candles)
    service = RealtimeService()
    snapshot = service.compute_market_snapshot(data, "BTC/USDT", "1m", 300)
    response = service.build_response("BTC/USDT", "1m", snapshot.kline_data, snapshot.indicators,
                                     observed_at_ms=snapshot.observed_at_ms, source=snapshot.source)
    assert not snapshot.fresh() and response.status != "fresh" and response.indicators.ema is None
    recent = await MarketHistoryQueryService(market_data_service=data).get_recent_klines(symbol="BTC/USDT", timeframe="1m", limit=300)
    assert not recent.coverage.complete and recent.coverage.missing_ranges


def test_adjusted_update_reacquires_full_basis_when_overlap_changes(monkeypatch):
    import app.services.market.history.prices as module
    instrument = Instrument("AUDIT.US", "Split", "stock", "US", "NASDAQ", "USD", "America/New_York", listed_on=date(2000, 1, 1))
    start, end, new_end = date(2026, 1, 2), date(2026, 1, 30), date(2026, 2, 3)

    def snapshot(first, last, adjusted):
        bars = tuple(PriceBar(datetime.combine(day, datetime.min.time(), timezone.utc), 100, 100, 100, 100, adjusted)
                     for day in expected_dates(instrument, first, last)[0])
        return PriceSnapshot(instrument, "1d", "fixture", first, last, datetime.now(timezone.utc), bars, str(adjusted))

    baseline, tail = snapshot(start, end, 100), snapshot(date(2026, 1, 17), new_end, 50)
    service, requests = PriceService.__new__(PriceService), []
    service._database = object()
    service._prices = SimpleNamespace(load_price_snapshot=lambda *args, **kwargs: baseline)
    service._obtain_snapshot = lambda *args, **kwargs: (tail, {}, [], [])

    def full_history(query, **kwargs):
        requests.append(kwargs)
        return {"status": "ok", "snapshot": snapshot(start, new_end, 50)}

    service.history = full_history
    monkeypatch.setattr(module, "resolve_instrument", lambda *args: [instrument])
    result = service.update(instrument.canonical_code, end=new_end)
    assert requests[0]["start"] == start and requests[0]["refresh"]
    assert result["snapshot"].bars[0].adjusted_close == result["snapshot"].bars[-1].adjusted_close == 50
