from __future__ import annotations

import asyncio
import time
from collections import Counter
from types import SimpleNamespace

import pytest

from app.contracts.dto.binance.common import BinanceTickerStatsResponse
from app.contracts.dto.binance.page import BinanceMarketPairResponse, BinanceMarketPairsResponse
from app.contracts.dto.binance.usdm import BinanceMarkPriceResponse, BinanceOpenInterestStatsResponse
from app.services.market import binance_contract_oi_enricher as oi_enricher_module
from app.services.market.binance_market_intel_service import BinanceMarketIntelService
from app.services.market.binance_market_pairs import coarse_tick, price_tick, quote_rates
from app.services.market.binance_market_scores import BinanceMarketScores, frequent_gaps, frequent_narrow_bars, score_windows
from app.services.market.binance_turnover import DAY_MS, TurnoverHistory
from app.infra.persistence.market.binance_market_research_store import BinanceMarketResearchStore
from app.infra.persistence.market.binance_window_store import BinanceWindowStore


def make_market_intel_service(installed_database_runtime) -> BinanceMarketIntelService:
    return BinanceMarketIntelService(
        research_store=BinanceMarketResearchStore(database_runtime=installed_database_runtime),
    )


def make_breakout_klines(start_price: float, bars: int = 80, *, interval="15m", start=None) -> list[dict]:
    rows: list[dict] = []
    price = start_price
    step = {"1h": 3600000, "5m": 300000}.get(interval, 900000)
    start = start if start is not None else int(time.time() * 1000) // step * step - (bars - 1) * step
    for index in range(bars):
        open_price = price
        change = 0.0038 if index % 6 else 0.0014
        close_price = open_price * (1.0 + change)
        high_price = close_price * 1.002
        low_price = open_price * 0.998
        rows.append(
            {
                "open_time": start + index * step,
                "open": open_price,
                "high": high_price,
                "low": low_price,
                "close": close_price,
                "volume": 1_000_000 + index * 1000,
                "close_time": start + (index + 1) * step - 1,
            }
        )
        price = close_price
    return rows


def test_market_quote_conversions_prefer_direct_rates_and_support_fiat_crosses():
    prices = {("BTC", "USDT"): 50_000, ("BTC", "JPY"): 7_500_000,
              ("USDT", "TRY"): 40, ("BTC", "TRY"): 2_100_000}
    listings = {a + b: {"baseAsset": a, "quoteAsset": b} for a, b in prices}
    rates = quote_rates(listings, [{"symbol": a + b, "last_price": p} for (a, b), p in prices.items()])
    assert rates["JPY"] == pytest.approx(1 / 150)
    assert rates["BTC"] == 50_000 and rates["TRY"] == 1 / 40


def test_turnover_history_excludes_overlap_and_applies_even_to_large_markets():
    end = 100 * DAY_MS
    bars = [[end - i * DAY_MS, 0, 0, 0, 0, 0, 0, "8"] for i in range(1, 31)]
    bars[-1][-1] = "9000"
    overlap = [end, 0, 0, 0, 0, 0, 0, 1000]
    assert TurnoverHistory.from_bars([*bars[:6], bars[1], overlap], end).median_volume is None
    history = TurnoverHistory.from_bars([*bars, overlap], end)
    assert history.days == 30 and history.median_volume == 8
    pair = BinanceMarketPairResponse(market="spot", symbol="TESTBTC", quote_asset="BTC",
                                     quote_volume=3, volume_usdt=300_000)
    comparison = history.compare(pair)
    assert comparison.ratio == 0.375 and comparison.below_normal
    assert comparison.threshold_usdt == 400_000
    assert TurnoverHistory(end, 7, 1).compare(pair).threshold_usdt == 200_000
    active = pair.model_copy(update={"quote_volume": 5, "volume_usdt": 500_000})
    reduced = TurnoverHistory(end, 30, 100).compare(active)
    assert reduced.threshold_usdt == 5_000_000 and reduced.below_normal


@pytest.mark.asyncio
async def test_market_score_turnover_reuses_history_and_resumes_when_volume_recovers():
    calls = Counter()

    async def get_json(path, *, params, **kwargs):
        interval = params["interval"]
        calls[path, interval] += 1
        if interval == "1d":
            end = params["endTime"] + 1
            amount = 800_000 if path.startswith("/api") else 300_000
            return [[end - (i + 1) * DAY_MS, 0, 0, 0, 0, 0, 0, amount] for i in range(params["limit"])]
        return [[i * 300_000, 100, 101, 99, 100, 1] for i in range(960)]

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(service, service)
    scores.queue.START_INTERVAL = 0
    spot = BinanceMarketPairResponse(market="spot", symbol="TESTUSDT", quote_asset="USDT",
                                     price_change_pct=-9, quote_volume=300_000, volume_usdt=300_000)
    future = spot.model_copy(update={"market": "usdm", "symbol": "OTHERUSDT", "price_change_pct": 8})
    try:
        scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[spot, future]))
        start = scores.changes(0)
        async with asyncio.timeout(2):
            while (result := scores.changes(start.revision)).pending:
                await asyncio.sleep(0.01)
        assert result.turnover_comparisons["spot:TESTUSDT"].below_normal
        assert not result.turnover_comparisons["usdm:OTHERUSDT"].below_normal
        assert calls == {("/api/v3/klines", "1d"): 1, ("/fapi/v1/klines", "1d"): 1,
                         ("/fapi/v1/klines", "5m"): 1}
        recovered = spot.model_copy(update={"quote_volume": 400_000, "volume_usdt": 400_000})
        scores.update_pairs(BinanceMarketPairsResponse(updated_at=2, items=[recovered, future]))
        assert not recovered.turnover_comparison.below_normal
        async with asyncio.timeout(2):
            while (update := scores.changes(result.revision)).pending:
                await asyncio.sleep(0.01)
        assert update.turnover_comparisons["spot:TESTUSDT"].ratio == 0.5
        assert calls["/api/v3/klines", "5m"] == 1 and sum(calls.values()) == 4
    finally:
        await scores.shutdown()


def test_score_windows_match_hour_boundaries_and_ignore_empty_opening_bars():
    step = 300_000
    bars = [[i * step, 10, 11, 9, 10, 1] for i in range(960)]
    bars[0] = [0, 8, 8, 8, 8, 0]
    bars[-12] = [948 * step, 12, 14, 9, 13, 1]
    for partial in range(1, 13):
        short, hour = score_windows(bars[:948 + partial])
        assert len(short["items"]) == len(hour["items"]) == 80
        assert hour["items"][0] == dict(open_time=0, open=10, high=11, low=9, close=10)
        assert hour["items"][-1] == dict(open_time=948 * step, open=12, high=14, low=9,
                                        close=13 if partial == 1 else 10)
    with pytest.raises(ValueError, match="Missing"):
        score_windows(bars[:3] + bars[4:])


@pytest.mark.asyncio
async def test_market_score_incremental_refresh_matches_full_windows_and_scores(monkeypatch):
    from app.services.market.binance_breakout_monitor import BinanceBreakoutMonitor

    step = 300_000
    now = 20_000 * DAY_MS + 11 * step
    monkeypatch.setattr(time, "time", lambda: (now + 1_000) / 1000)
    calls = []

    def candles(limit):
        rows = []
        for i in range(now // step - limit + 1, now // step + 1):
            price = 100 + i % 37 / 100
            close = price + (0.08 if i * step == now else 0.01)
            rows.append([i * step, price, close, price - 0.02, close, 1, 0, 0, int(i % 36 != 0)])
        return rows

    async def get_json(path, *, params, use_cache):
        assert path == "/fapi/v1/klines" and not use_cache and params["interval"] == "5m"
        calls.append(params["limit"])
        return candles(params["limit"])

    scores = BinanceMarketScores(None, SimpleNamespace(client=SimpleNamespace(get_json=get_json)))
    scores.queue.START_INTERVAL = scores.REFRESH_SECONDS = 0
    pair = BinanceMarketPairResponse(market="usdm", symbol="TESTUSDT", quote_asset="USDT", price_change_pct=-9)
    pairs = BinanceMarketPairsResponse(updated_at=1, items=[pair])
    try:
        # Same candle, next hour, missed refreshes, more than a short window,
        # then a sleep longer than the entire 80-hour history.
        for advance in (0, 0, 1, 3, 12, 85, 960):
            now += advance * step
            scores.update_pairs(pairs)
            start = scores.changes(0)
            async with asyncio.timeout(2):
                while (update := scores.changes(start.revision)).pending:
                    await asyncio.sleep(0.001)
            complete = candles(960)
            short, hours = score_windows(complete)
            saved = scores.windows.series["usdm:TESTUSDT"]
            assert saved.recent == complete[-80:] and saved.hourly == hours["items"]
            expected = dict(price_change_pct=-9)
            BinanceBreakoutMonitor.apply_klines(expected, short, hours, interval="5m")
            assert update.items[0].model_dump(include=set(expected)) == expected
        assert calls == [960, 2, 3, 5, 14, 87, 960]
        scores.update_pairs(BinanceMarketPairsResponse(updated_at=2, items=[]))
        assert not scores.windows.series
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_score_restores_closed_windows_and_shares_only_confirmed_chart_bars(monkeypatch, tmp_path, installed_database_runtime):
    from app.services.chart_crypto_history import ChartCryptoHistory

    step = 300_000
    now = 20_000 * DAY_MS + 11 * step
    monkeypatch.setattr(time, "time", lambda: (now + 1_000) / 1000)
    calls = []

    def candles(limit):
        return [[t, 10, 11, 9, 10.5 if t == now else 10, 1, 0, 0, 1]
                for t in range(now - (limit - 1) * step, now + step, step)]

    async def get_json(path, *, params, **kwargs):
        calls.append((params["interval"], params["limit"]))
        if params["interval"] == "1d":
            end = params["endTime"] + 1
            return [[end - i * DAY_MS, 0, 0, 0, 0, 0, 0, 300_000] for i in range(1, 31)]
        return candles(params["limit"])

    pair = BinanceMarketPairResponse(market="usdm", symbol="TESTUSDT", quote_asset="USDT", price_change_pct=-9,
                                     quote_volume=300_000, volume_usdt=300_000)
    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    key = "usdm:TESTUSDT"
    for advance in (0, 1):
        now += advance * step
        store = BinanceWindowStore(tmp_path / "windows.sqlite3")
        scores = BinanceMarketScores(None, service, store=store)
        try:
            scores.update_pairs(BinanceMarketPairsResponse(updated_at=now, items=[pair.model_copy()]))
            update = scores.changes(0)
            async with asyncio.timeout(3):
                while (result := scores.changes(update.revision)).pending:
                    await asyncio.sleep(0.005)
            assert len(result.items) == 1
            assert scores._results[key].refresh_at - time.monotonic() == pytest.approx(299, abs=1)
            assert store.read(key, 0)["bars"][-1][0] == now - step
            assert scores.windows.series[key].hourly == score_windows(candles(960))[1]["items"]
            assert not scores.windows.chart_history("spot", pair.symbol, now, 288)
            assert not scores.windows.chart_history("usdm", pair.symbol, now + step, 288)
            assert not scores.windows.chart_history("usdm", pair.symbol, now, 289)

            async def live(info, timeframe, limit, start, end):
                assert (timeframe, limit, start) == ("5m", 1, now)
                return [[now, 10, 11, 9, 10.9, 2]]

            info = SimpleNamespace(exchange="binance", market="usdm", symbol=pair.symbol)
            chart = SimpleNamespace(feeds=SimpleNamespace(monitor_windows=scores.windows),
                                    fetch_rows=live)
            rows = await ChartCryptoHistory.shared_bars(chart, info, "5m", 288, None, now + 1000, now + 1000)
            assert rows[:-1] == [bar[:6] for bar in candles(288)[:-1]]
            assert rows[-1][4:] == [10.9, 2]
        finally:
            await scores.shutdown()
    assert calls == [("1d", 30), ("5m", 960), ("5m", 4)]


@pytest.mark.asyncio
async def test_market_score_retries_missing_turnover_and_streams_open_interest(monkeypatch):
    monkeypatch.setattr(time, "time", lambda: (959 * 300_000 + 1000) / 1000)
    calls = []
    release = asyncio.Event()

    async def get_json(path, *, params, **kwargs):
        calls.append(params["interval"])
        if len(calls) == 1:
            raise TimeoutError
        if params["interval"] == "1d":
            end = params["endTime"] + 1
            return [[end - i * DAY_MS, 0, 0, 0, 0, 0, 0, 300_000] for i in range(1, 31)]
        return [[i * 300_000, 100, 101, 99, 100, 1] for i in range(960)]

    async def monitor_change(symbol):
        calls.append(symbol)
        await release.wait()
        return -2.5

    pair = BinanceMarketPairResponse(market="usdm", symbol="TESTUSDT", quote_asset="USDT", price_change_pct=-9,
                                     quote_volume=300_000, volume_usdt=300_000)
    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(None, service, oi=SimpleNamespace(monitor_change=monitor_change))
    try:
        scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[
            pair, pair.model_copy(update={"market": "spot"}), pair.model_copy(update={"symbol": "LOWUSDT", "low_volume": True}),
        ]))
        start = scores.changes(0)
        async with asyncio.timeout(3):
            while (first := scores.changes(start.revision)).pending:
                await asyncio.sleep(0.005)
            assert not first.items and not first.oi_pending and calls == ["1d"]
            assert scores.changes(first.revision).unverified == ["usdm:TESTUSDT"]
            scores._results["usdm:TESTUSDT"].refresh_at = 0
            while (second := scores.changes(first.revision)).pending:
                await asyncio.sleep(0.005)
            assert not second.unverified and len(second.items) == second.oi_pending == 1
            release.set()
            while (last := scores.changes(second.revision)).oi_pending:
                await asyncio.sleep(0.005)
            assert not last.items and last.oi_changes == {"TESTUSDT": -2.5}
            assert calls == ["1d", "1d", "5m", "TESTUSDT"]
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_score_sparse_open_interest_requires_exact_fresh_day(monkeypatch):
    now = 20_000 * DAY_MS
    monkeypatch.setattr(time, "time", lambda: now / 1000)
    points = [(0, 100), (-5, 95), (-15, 90), (-1445, 50), (-1455, 25)]

    async def get_json(path, *, params, **kwargs):
        assert params["symbol"] == "TESTUSDT"
        return [{"timestamp": now + minute * 60_000, "sumOpenInterest": amount}
                for minute, amount in points if params["period"] == "5m" or minute % 60 == 0]

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    oi = oi_enricher_module.BinanceContractOpenInterestEnricher(service)
    assert await oi.monitor_change("TESTUSDT") is None
    assert await oi.monitor_intrahour_change("TESTUSDT") == pytest.approx(90)
    points[:] = [(0, 100), (-1445, 50), (-70, 95), (-1510, 40)]
    assert await oi.monitor_intrahour_change("TESTUSDT") is None


@pytest.mark.asyncio
async def test_market_score_repairs_missing_increment_and_keeps_zero_trade_filter(monkeypatch):
    step = 300_000
    now = 20_000 * DAY_MS
    monkeypatch.setattr(time, "time", lambda: (now + 1_000) / 1000)
    calls = []

    async def get_json(path, *, params, use_cache):
        limit = params["limit"]
        calls.append(limit)
        rows = [[now - i * step, 100, 101, 99, 100, 1, 0, 0, 1] for i in reversed(range(limit))]
        if len(calls) == 2:
            # Without a final close for the old live candle, merging the old
            # live row would conceal the gap.
            return [rows[0], rows[-1]]
        if len(calls) == 3:
            for row in rows[-7:-1]:
                row[8] = 0
        return rows

    scores = BinanceMarketScores(SimpleNamespace(client=SimpleNamespace(get_json=get_json)), None)
    pair = BinanceMarketPairResponse(market="spot", symbol="ONLYUSDT", quote_asset="USDT", price_change_pct=9)
    scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[pair]))
    try:
        assert (await scores._score("spot:ONLYUSDT")).symbol == "ONLYUSDT"
        now += step
        assert await scores._score("spot:ONLYUSDT") == "illiquid"
        now += 61 * step
        assert (await scores._score("spot:ONLYUSDT")).symbol == "ONLYUSDT"
        assert calls == [960, 3, 960, 63]
    finally:
        await scores.shutdown()


def test_liquidity_tick_fraction_uses_the_latest_price_and_strict_cutoff():
    assert coarse_tick(0.00001, 0.01101)
    assert not coarse_tick(0.00001, 0.0125)
    assert not coarse_tick(0.00001, 0.01251)
    assert not coarse_tick(None, 0.001)
    assert not coarse_tick(0.01, None)
    assert price_tick({"filters": [{"filterType": "LOT_SIZE", "stepSize": "1"}]}) is None
    assert price_tick({"filters": [{"filterType": "PRICE_FILTER", "tickSize": "0"}]}) is None


@pytest.mark.asyncio
async def test_one_tick_candles_use_288_closed_bars_and_expire_incrementally(monkeypatch):
    step = 300_000
    now = 20_000 * DAY_MS
    monkeypatch.setattr(time, "time", lambda: (now + 1000) / 1000)
    narrow = {now - i * step for i in range(245, 289)}
    calls = []

    async def get_json(path, *, params, **kwargs):
        calls.append(params["limit"])
        return [[t, "1.0000", "1.0001" if t in narrow else "1.0002", "1.0000", "1.0000", 5]
                for t in range(now - (params["limit"] - 1) * step, now + step, step)]

    bars = await get_json("", params={"limit": 289})
    calls.clear()
    assert frequent_narrow_bars(bars, now, 0.0001)
    assert not frequent_narrow_bars(bars[1:], now, 0.0001)
    assert not frequent_narrow_bars(bars, now, None)
    bars[0][2], bars[-1][2] = "1.0002", "1.0000"
    assert not frequent_narrow_bars(bars, now, 0.0001)
    bars[0][2] = "1.0000"
    assert frequent_narrow_bars(bars, now, 0.0001)

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(None, service)
    pair = BinanceMarketPairResponse(market="usdm", symbol="SMALLUSDT", quote_asset="USDT",
                                     price_change_pct=-8, tick_size=0.0001, last_price=1)
    scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[pair]))
    try:
        assert await scores._score("usdm:SMALLUSDT") == "illiquid"
        now += step
        assert (await scores._score("usdm:SMALLUSDT")).symbol == "SMALLUSDT"
        assert calls == [960, 3]
    finally:
        await scores.shutdown()


def test_frequent_gaps_use_only_completed_5m_bars_and_distinguish_missing_data():
    bars = [[i * 300_000, 100, 102, 99, 100, 1] for i in range(62)]
    for i in (10, 20, 30, 40, 50, 61):
        bars[i][1] = 101 if i % 20 else 99
    now = 61 * 300_000 + 50_000
    assert not frequent_gaps(bars, now)
    bars[60][1] = 101
    assert frequent_gaps(bars, now)
    for row in bars:
        row[1] = 100
    for row in bars[1:7]:
        row[5] = 0
    assert frequent_gaps(bars, now)
    assert not frequent_gaps(bars[:25] + bars[26:], now)


@pytest.mark.asyncio
async def test_market_score_preserves_daily_zero_trades_on_incremental_refresh(monkeypatch):
    step = 300_000
    now = 20_000 * DAY_MS
    monkeypatch.setattr(time, "time", lambda: (now + 1000) / 1000)
    zeros = {now - i * step for i in range(260, 289)}
    calls = []

    async def get_json(path, *, params, **kwargs):
        calls.append(params["limit"])
        return [[t, 100, 100, 100, 100, 1, 0, 0, int(t not in zeros)]
                for t in range(now - (params["limit"] - 1) * step, now + step, step)]

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(None, service)
    pair = BinanceMarketPairResponse(market="usdm", asset_class="tradfi", symbol="RIVNUSDT",
                                     quote_asset="USDT", price_change_pct=8)
    scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[pair]))
    try:
        assert await scores._score("usdm:RIVNUSDT") == "illiquid"
        assert await scores._score("usdm:RIVNUSDT") == "illiquid"
        now += step
        assert (await scores._score("usdm:RIVNUSDT")).symbol == "RIVNUSDT"
        assert calls == [960, 2, 3]
    finally:
        await scores.shutdown()


def test_frequent_gaps_daily_cutoff_counts_gaps_and_empty_bars_separately():
    step = 300_000
    bars = [[i * step, 100, 101, 99, 100, 1] for i in range(290)]
    for row in bars[2:30]:
        row[1] = 101
    for row in bars[40:68]:
        row[5] = 0
    bars[-1][5] = 0
    now = bars[-1][0] + 1000
    assert not frequent_gaps(bars, now)
    bars[1][1] = 101
    assert frequent_gaps(bars, now)
    assert not frequent_gaps(bars[:100] + bars[101:], now)


@pytest.mark.asyncio
async def test_market_scores_isolate_asset_classes_across_views(monkeypatch):
    scores = BinanceMarketScores(None, None)
    calls = []

    async def score(key):
        calls.append(key)
        return "illiquid"

    monkeypatch.setattr(scores, "_score", score)
    pair = BinanceMarketPairResponse(market="usdm", symbol="BTCUSDT", quote_asset="USDT", price_change_pct=-8)
    scores.update_pairs(BinanceMarketPairsResponse(updated_at=1, items=[
        pair, pair.model_copy(update={"symbol": "RIVNUSDT", "asset_class": "tradfi"}),
        pair.model_copy(update={"symbol": "XAUUSDT", "asset_class": "tradfi", "price_change_pct": 10}),
    ]))
    try:
        assert scores.changes(0, view_id="a", asset_class="crypto").pending == 1
        await asyncio.gather(*scores.queue.workers)
        assert calls == ["usdm:BTCUSDT"]
        assert scores.changes(0, view_id="b", asset_class="tradfi", min_change_pct=9).pending == 1
        await asyncio.gather(*scores.queue.workers)
        assert calls == ["usdm:BTCUSDT", "usdm:XAUUSDT"]
        assert scores.changes(0, view_id="a", asset_class="crypto").illiquid == ["usdm:BTCUSDT"]
        assert scores.changes(0, view_id="a", asset_class="tradfi").pending == 1
        await asyncio.gather(*scores.queue.workers)
        assert sorted(scores.changes(0, view_id="a", asset_class="all").illiquid) == sorted(calls)
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_scores_fill_only_above_threshold_for_both_directions_and_all_quotes(monkeypatch):
    gate = asyncio.Event()
    started = asyncio.Event()
    calls = Counter()
    monkeypatch.setattr("app.services.market.binance_score_queue.settings.BINANCE_BREAKOUT_MAX_CONCURRENCY", 1)

    async def get_json(path, *, params, use_cache):
        symbol, interval = params["symbol"], params["interval"]
        calls[path, symbol, interval] += 1
        assert not use_cache and interval == "5m" and params["limit"] == 960
        if symbol == "NEWUSDC":
            return []
        if path.startswith("/api") and symbol == "BTCUSDT":
            started.set()
            await gate.wait()
        sign = -1 if path.startswith("/fapi") else 1
        data = []
        price = 1000
        for i, row in enumerate(make_breakout_klines(100, bars=960, interval=interval)):
            close = price + sign * (0.35 if i % 4 else -0.3)
            data.append([row["open_time"], price, max(price, close) + 0.01, min(price, close) - 0.01,
                         close, 1, row["close_time"], 1, 1, 1, 1, 0])
            price = close
        if symbol == "GAPBTC":
            for row in data[-10:]:
                row[8] = 0
        return data

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(service, service)
    scores.queue.START_INTERVAL = 0
    pairs = BinanceMarketPairsResponse(updated_at=1, items=[
        BinanceMarketPairResponse(market="spot", symbol="BTCUSDT", quote_asset="USDT", price_change_pct=8),
        BinanceMarketPairResponse(market="usdm", symbol="ETHUSDT", quote_asset="USDT", price_change_pct=-10),
        BinanceMarketPairResponse(market="usdm", symbol="NEWUSDC", quote_asset="USDC", price_change_pct=-6),
        BinanceMarketPairResponse(market="spot", symbol="GAPBTC", quote_asset="BTC", price_change_pct=-7),
        BinanceMarketPairResponse(market="spot", symbol="THINBTC", quote_asset="BTC", price_change_pct=50, low_volume=True),
        BinanceMarketPairResponse(market="usdm", symbol="COARSEUSDT", quote_asset="USDT", price_change_pct=-20, coarse_tick=True),
        BinanceMarketPairResponse(market="spot", symbol="COARSEUSDT", quote_asset="USDT", price_change_pct=-20),
        *[BinanceMarketPairResponse(market="spot", symbol=f"S{i}BTC", quote_asset="BTC", price_change_pct=6 + i / 100)
          for i in range(40)],
        *[BinanceMarketPairResponse(market="spot", symbol=f"QUIET{i}BTC", quote_asset="BTC", price_change_pct=pct)
          for i, pct in enumerate((5, -5, 1, -1, 0, None))],
    ])
    try:
        scores.update_pairs(pairs)
        assert scores.changes(0, priority=("spot:QUIET0BTC", "spot:THINBTC")).pending == 44
        assert not calls
        await asyncio.wait_for(started.wait(), timeout=2)
        partial = scores.changes(0)
        assert partial.reset and partial.pending == 43 and len(partial.items) == 1
        down = partial.items[0]
        assert down.market == "usdm" and down.structure_ok and down.momentum_ok
        assert down.change_5m_pct < 0 and down.ema20_gap_1h_pct < 0 and down.rsi_5m < 50
        assert down.change_15m_pct is None
        assert down.follow_status == "继续下行" and down.verdict == "优先关注"
        assert "离低点不远，反弹较小" in down.reasons
        gate.set()
        async with asyncio.timeout(3):
            while scores.changes(partial.revision).pending:
                await asyncio.sleep(0.01)
        rest = scores.changes(partial.revision)
        assert not rest.reset and len(rest.items) == 41 and rest.unavailable == ["usdm:NEWUSDC"]
        assert rest.illiquid == ["spot:GAPBTC"]
        up = next(row for row in rest.items if row.symbol == "BTCUSDT")
        assert up.market == "spot" and up.follow_status == "继续上行"
        assert (up.natural_score, up.momentum_score) == (down.natural_score, down.momentum_score)
        assert "离高点不远，回撤不深" in up.reasons
        scores.update_pairs(pairs)
        current = scores.changes(rest.revision)
        assert current.pending == 0 and not current.items and not current.unavailable
        assert len(calls) == 44 and set(calls.values()) == {1}
        assert not any(symbol.startswith(("QUIET", "THIN")) for _, symbol, _ in calls)
        assert len(scores.changes(0).items) == 42
        # When an existing score becomes eligible again, the next delta must
        # include it even if the browser first opened while it was hidden.
        quiet = pairs.items[0].model_copy(update={"price_change_pct": 4.0})
        scores.update_pairs(pairs.model_copy(update={"items": [quiet, *pairs.items[1:]]}))
        hidden = scores.changes(0)
        assert len(hidden.items) == 41
        scores.update_pairs(pairs)
        returned = scores.changes(hidden.revision)
        assert returned.items == [up] and returned.pending == 0 and len(calls) == 44
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_scores_check_only_the_perpetual_until_it_delists(monkeypatch):
    from app.services.market.binance_breakout_monitor import BinanceBreakoutMonitor

    requests = Counter()
    scored = Counter()
    original = BinanceBreakoutMonitor.apply_klines

    def count_score(item, *args, **kwargs):
        scored[item["market"], item["symbol"]] += 1
        return original(item, *args, **kwargs)

    monkeypatch.setattr(BinanceBreakoutMonitor, "apply_klines", staticmethod(count_score))

    async def get_json(path, *, params, **kwargs):
        m = "spot" if path.startswith("/api") else "usdm"
        s, n = params["symbol"], params["limit"]
        requests[m, s, n] += 1
        if params["interval"] == "1d":
            end = params["endTime"] + 1
            volume = 2_000_000 if s == "SLOWUSDT" else 400_000
            return [[end - i * DAY_MS, 0, 0, 0, 0, 0, 0, volume] for i in range(1, n + 1)]
        assert params["interval"] == "5m"
        if m == "usdm" and s == "NEWUSDT":
            return []
        end = int(time.time() * 1000) // 300_000 * 300_000
        bars = [[end - i * 300_000, 100, 102, 98, 100, 1] for i in reversed(range(n))]
        bars[-1][4] = 102 if m == "spot" else 101
        if m == "usdm" and s == "GAPUSDT":
            for row in bars[-9:-1]:
                row[5] = 0
        return bars

    service = SimpleNamespace(client=SimpleNamespace(get_json=get_json))
    scores = BinanceMarketScores(service, service)
    scores.queue.START_INTERVAL = 0
    names = ("SAME", "GAP", "NEW", "SLOW", "THIN", "QUIET", "PEPE")
    spots = [BinanceMarketPairResponse(market="spot", symbol=name + "USDT", quote_asset="USDT",
                                       price_change_pct=-9, last_price=102, quote_volume=500_000,
                                       volume_usdt=500_000) for name in names]
    contracts = [spot.model_copy(update={
        "market": "usdm", "symbol": "1000PEPEUSDT" if name == "PEPE" else spot.symbol,
        "price_change_pct": 2 if name == "QUIET" else 8, "last_price": 101,
        "low_volume": name == "THIN", "funding_rate_pct": 0.02,
    }) for name, spot in zip(names, spots)]
    pairs = BinanceMarketPairsResponse(updated_at=1, items=spots + contracts)
    try:
        scores.update_pairs(pairs)
        first = scores.changes(0, priority=("spot:SAMEUSDT",))
        assert first.pending == 5
        assert pairs.contract_by_spot == {s.symbol: c.symbol for s, c in zip(spots, contracts)}
        async with asyncio.timeout(3):
            while (result := scores.changes(first.revision)).pending:
                await asyncio.sleep(0.01)
        by_key = {(i.market, i.symbol): i for i in result.items}
        assert set(by_key) == {("usdm", "SAMEUSDT"), ("usdm", "1000PEPEUSDT")}
        future = by_key["usdm", "SAMEUSDT"]
        assert (future.last_price, future.price_change_pct, future.funding_rate_pct) == (101, 8, 0.02)
        assert (future.change_5m_pct, future.change_1h_pct) == pytest.approx((1, 1))
        assert result.turnover_comparisons["usdm:SLOWUSDT"].below_normal
        assert result.illiquid == ["usdm:GAPUSDT"] and result.unavailable == ["usdm:NEWUSDT"]
        assert scored["usdm", "SAMEUSDT"] == 1
        assert sum(requests.values()) == 9 and all(m == "usdm" for m, _, _ in requests)
        # A failed catalog refresh is not a delisting.
        scores.update_pairs(BinanceMarketPairsResponse(updated_at=2, items=spots, load_errors=["usdmListings"]))
        assert scores.changes(0).pending == 0
        after = BinanceMarketPairsResponse(updated_at=3, items=spots + contracts[1:])
        scores.update_pairs(after)
        assert "SAMEUSDT" not in after.contract_by_spot
        async with asyncio.timeout(2):
            while (update := scores.changes(result.revision)).pending:
                await asyncio.sleep(0.01)
        assert scored["spot", "SAMEUSDT"] == 1
        assert requests["spot", "SAMEUSDT", 30] == requests["spot", "SAMEUSDT", 960] == 1
        assert [(i.market, i.symbol) for i in update.items] == [("spot", "SAMEUSDT")]
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_score_queue_reprioritizes_and_drops_work_on_threshold_change(monkeypatch):
    monkeypatch.setattr("app.services.market.binance_score_queue.settings.BINANCE_BREAKOUT_MAX_CONCURRENCY", 1)
    scores = BinanceMarketScores(None, None)
    scores.queue.START_INTERVAL = 0
    calls = []
    gate = asyncio.Event()
    started = asyncio.Event()

    async def compute(key):
        calls.append(key)
        started.set()
        await gate.wait()
        return None

    monkeypatch.setattr(scores, "_score", compute)
    pairs = BinanceMarketPairsResponse(updated_at=1, items=[
        BinanceMarketPairResponse(market="spot", symbol=symbol, quote_asset="BTC", price_change_pct=pct)
        for symbol, pct in [("A", 9), ("B", -6), ("C", 7), ("D", 4)]
    ])
    try:
        scores.update_pairs(pairs)
        initial = scores.changes(0, priority=("spot:B",))
        assert initial.pending == 3
        await asyncio.wait_for(started.wait(), timeout=1)
        assert calls == ["spot:B"]
        assert scores.changes(0, min_change_pct=8).pending == 1
        gate.set()
        async with asyncio.timeout(2):
            while scores.changes(initial.revision, min_change_pct=8).pending:
                await asyncio.sleep(0.01)
        assert calls == ["spot:B", "spot:A"]
        assert scores.changes(0, min_change_pct=8).unavailable == ["spot:A"]
        assert scores.changes(0, min_change_pct=3).pending == 3
    finally:
        await scores.shutdown()


@pytest.mark.asyncio
async def test_market_breakout_monitor_unifies_and_scores_candidates(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [
                {"symbol": "DOGEUSDT", "last_price": 0.164, "price_change_pct": 8.6, "quote_volume": 310_000_000.0},
                {"symbol": "XRPUPUSDT", "last_price": 0.42, "price_change_pct": 18.0, "quote_volume": 60_000_000.0},
                {"symbol": "BTCFDUSD", "last_price": 68000.0, "price_change_pct": 5.5, "quote_volume": 200_000_000.0},
            ],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "SUIUSDT", "last_price": 1.82, "price_change_pct": 6.2, "quote_volume": 180_000_000.0},
                {"symbol": "BTCUSDT_260626", "last_price": 70200.0, "price_change_pct": 7.0, "quote_volume": 90_000_000.0},
            ],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "SUIUSDT", "mark_price": 1.81, "last_funding_rate": 0.00012},
                {"symbol": "BTCUSDT_260626", "mark_price": 70180.0, "last_funding_rate": 0.00005},
            ],
        })

    async def fake_spot_klines(**kwargs):
        return {"exchange": "binance", "market": "spot", "symbol": "DOGEUSDT", "interval": "15m", "items": make_breakout_klines(0.12, interval=kwargs.get("interval", "15m"))}

    async def fake_usdm_klines(**kwargs):
        return {"exchange": "binance", "market": "usdm", "symbol": "SUIUSDT", "interval": "15m", "items": make_breakout_klines(1.35, interval=kwargs.get("interval", "15m"))}

    monkeypatch.setattr(service.spot, "get_ticker_24hr", fake_spot_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_ticker_24hr", fake_usdm_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_mark_price", fake_usdm_mark_price)
    monkeypatch.setattr(service.spot, "get_klines", fake_spot_klines)
    monkeypatch.setattr(service.usdm, "get_klines", fake_usdm_klines)

    page = (await service.page.refresh_page((5.0, 10, "USDT"))).model_dump()
    response = page["monitor"]

    assert response["summary"]["monitored_count"] == 2
    assert response["summary"]["spot_count"] == 1
    assert response["summary"]["contract_count"] == 1

    symbols = {item["symbol"] for item in response["items"]}
    assert symbols == {"DOGEUSDT", "SUIUSDT"}

    spot_item = next(item for item in response["items"] if item["symbol"] == "DOGEUSDT")
    assert spot_item["structure_ok"] is True
    assert spot_item["momentum_ok"] is True
    assert spot_item["verdict"] == "优先关注"
    assert spot_item["follow_status"] in {"继续上行", "高位蓄势"}
    assert spot_item["reasons"]


@pytest.mark.asyncio
async def test_market_page_payload_returns_partial_data_when_a_source_fails(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [
                {"symbol": "DOGEUSDT", "last_price": 0.164, "price_change_pct": 8.6, "quote_volume": 310_000_000.0},
            ],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        raise RuntimeError("upstream timeout")

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [],
        })

    async def fake_spot_klines(**kwargs):
        return {"exchange": "binance", "market": "spot", "symbol": "DOGEUSDT", "interval": "15m", "items": make_breakout_klines(0.12, interval=kwargs.get("interval", "15m"))}

    monkeypatch.setattr(service.spot, "get_ticker_24hr", fake_spot_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_ticker_24hr", fake_usdm_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_mark_price", fake_usdm_mark_price)
    monkeypatch.setattr(service.spot, "get_klines", fake_spot_klines)

    response = (await service.page.refresh_page((5.0, 24, "USDT"))).model_dump()

    assert response["load_errors"] == ["U本位24H"]
    assert response["spot_boards"]["price_change_pct_desc"]["items"]
    assert response["contract_boards"]["price_change_pct_desc"]["items"] == []
    assert response["monitor"]["summary"]["monitored_count"] == 1
    assert {item["symbol"] for item in response["monitor"]["items"]} == {"DOGEUSDT"}


@pytest.mark.asyncio
async def test_market_page_request_reads_snapshot_without_expensive_refresh(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [
                {"symbol": "DOGEUSDT", "last_price": 0.164, "price_change_pct": 8.6, "quote_volume": 310_000_000.0},
            ],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "SUIUSDT", "last_price": 1.82, "price_change_pct": 6.2, "quote_volume": 180_000_000.0},
            ],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "SUIUSDT", "mark_price": 1.81, "last_funding_rate": 0.00012},
            ],
        })

    async def fail_if_called(**kwargs):
        raise AssertionError("page request must not trigger expensive refresh work")

    await service.snapshot_service.seed(
        spot_ticker_loader=fake_spot_ticker_24hr,
        usdm_ticker_loader=fake_usdm_ticker_24hr,
        usdm_mark_loader=fake_usdm_mark_price,
    )
    monkeypatch.setattr(service.spot, "get_klines", fail_if_called)
    monkeypatch.setattr(service.usdm, "get_klines", fail_if_called)
    monkeypatch.setattr(service.usdm, "get_open_interest_stats", fail_if_called)

    response = (await asyncio.wait_for(
        service.page.get_page(min_rise_pct=5.0, limit=24, quote_asset="USDT"),
        timeout=0.2,
    )).model_dump()

    assert response["refresh_status"]["monitor_ready"] is False
    assert response["spot_boards"]["price_change_pct_desc"]["items"][0]["symbol"] == "DOGEUSDT"
    assert response["contract_boards"]["price_change_pct_desc"]["items"][0]["symbol"] == "SUIUSDT"
    assert response["contract_boards"]["price_change_pct_desc"]["items"][0]["oi_change_24h_pct"] is None


@pytest.mark.asyncio
async def test_market_page_request_is_not_blocked_by_background_oi_cache_reads(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)
    loop = asyncio.get_running_loop()
    cached_read_started = asyncio.Event()

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "last_price": 1.0, "price_change_pct": 8.0, "quote_volume": 20.0},
                {"symbol": "BUSDT", "last_price": 2.0, "price_change_pct": 7.0, "quote_volume": 10.0},
            ],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "mark_price": 1.01, "last_funding_rate": 0.0003},
                {"symbol": "BUSDT", "mark_price": 2.01, "last_funding_rate": -0.0002},
            ],
        })

    async def fake_klines(**kwargs):
        return {
            "exchange": "binance",
            "market": "usdm",
            "symbol": kwargs.get("symbol", "AUSDT"),
            "interval": kwargs.get("interval", "15m"),
            "items": make_breakout_klines(1.0, interval=kwargs.get("interval", "15m")),
        }

    def slow_cached_open_interest_stats(**kwargs):
        loop.call_soon_threadsafe(cached_read_started.set)
        time.sleep(0.5)
        return BinanceOpenInterestStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": kwargs["symbol"], "sum_open_interest": 100.0 + index, "sum_open_interest_value": 1000.0 + index, "timestamp": int(time.time() * 1000) // 3600000 * 3600000 - (24 - index) * 3600000}
                for index in range(25)
            ],
        })

    await service.snapshot_service.seed(
        spot_ticker_loader=fake_spot_ticker_24hr,
        usdm_ticker_loader=fake_usdm_ticker_24hr,
        usdm_mark_loader=fake_usdm_mark_price,
    )
    monkeypatch.setattr(service.usdm, "get_cached_open_interest_stats", slow_cached_open_interest_stats)
    monkeypatch.setattr(service.usdm, "get_klines", fake_klines)

    refresh_task = asyncio.create_task(service.page.refresh_page((5.0, 24, "USDT")))
    await asyncio.wait_for(cached_read_started.wait(), timeout=1.0)

    response = await asyncio.wait_for(
        service.page.get_page(min_rise_pct=7.0, limit=24, quote_asset="USDT"),
        timeout=0.2,
    )
    response = response.model_dump()

    await asyncio.wait_for(refresh_task, timeout=2.0)
    assert response["refresh_status"]["monitor_ready"] is False
    assert response["contract_boards"]["price_change_pct_desc"]["items"]


@pytest.mark.asyncio
async def test_market_page_payload_reuses_background_snapshot(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)
    kline_calls = 0

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [
                {"symbol": "DOGEUSDT", "last_price": 0.164, "price_change_pct": 8.6, "quote_volume": 310_000_000.0},
            ],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [],
        })

    async def fake_spot_klines(**kwargs):
        nonlocal kline_calls
        kline_calls += 1
        return {
            "exchange": "binance",
            "market": "spot",
            "symbol": "DOGEUSDT",
            "interval": kwargs.get("interval", "15m"),
            "items": make_breakout_klines(0.12, interval=kwargs.get("interval", "15m")),
        }

    monkeypatch.setattr(service.spot, "get_ticker_24hr", fake_spot_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_ticker_24hr", fake_usdm_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_mark_price", fake_usdm_mark_price)
    monkeypatch.setattr(service.spot, "get_klines", fake_spot_klines)

    await service.page.refresh_page((5.0, 24, "USDT"))
    first = (await service.page.get_page(min_rise_pct=5.0, limit=24, quote_asset="USDT")).model_dump()
    second = (await service.page.get_page(min_rise_pct=5.0, limit=24, quote_asset="USDT")).model_dump()

    assert kline_calls == 2
    assert first["updated_at"] == second["updated_at"]
    assert first["monitor"]["items"] == second["monitor"]["items"]


@pytest.mark.asyncio
async def test_market_page_payload_returns_prebuilt_sorted_boards(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [
                {"symbol": "LOWUSDT", "last_price": 1.0, "price_change_pct": -3.0, "quote_volume": 50.0},
                {"symbol": "HIGHUSDT", "last_price": 2.0, "price_change_pct": 12.0, "quote_volume": 20.0},
                {"symbol": "BTCFDUSD", "last_price": 68000.0, "price_change_pct": 30.0, "quote_volume": 1000.0},
            ],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "last_price": 1.0, "price_change_pct": 5.0, "quote_volume": 10.0},
                {"symbol": "BUSDT", "last_price": 2.0, "price_change_pct": 7.0, "quote_volume": 20.0},
            ],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "mark_price": 1.01, "last_funding_rate": 0.0003},
                {"symbol": "BUSDT", "mark_price": 2.01, "last_funding_rate": -0.0002},
            ],
        })

    async def fake_open_interest_stats(**kwargs):
        base = 100.0 if kwargs["symbol"] == "AUSDT" else 200.0
        change = 12.0 if kwargs["symbol"] == "AUSDT" else 5.0
        items = [
            {
                "symbol": kwargs["symbol"],
                "sum_open_interest": base + index * change,
                "sum_open_interest_value": (base + index * change) * 1000,
                "timestamp": int(time.time() * 1000) // 3600000 * 3600000 - (24 - index) * 3600000,
            }
            for index in range(25)
        ]
        return BinanceOpenInterestStatsResponse.model_validate({"exchange": "binance", "market": "usdm", "items": items})

    async def fake_klines(**kwargs):
        return {
            "exchange": "binance",
            "market": kwargs.get("market", "spot"),
            "symbol": kwargs.get("symbol", "HIGHUSDT"),
            "interval": kwargs.get("interval", "15m"),
            "items": make_breakout_klines(1.0, interval=kwargs.get("interval", "15m")),
        }

    monkeypatch.setattr(service.spot, "get_ticker_24hr", fake_spot_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_ticker_24hr", fake_usdm_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_mark_price", fake_usdm_mark_price)
    monkeypatch.setattr(service.usdm, "get_open_interest_stats", fake_open_interest_stats)
    monkeypatch.setattr(service.spot, "get_klines", fake_klines)
    monkeypatch.setattr(service.usdm, "get_klines", fake_klines)

    response = (await service.page.refresh_page((5.0, 2, "USDT"))).model_dump()

    assert [item["symbol"] for item in response["spot_boards"]["price_change_pct_desc"]["items"][:2]] == ["HIGHUSDT", "LOWUSDT"]
    assert [item["symbol"] for item in response["spot_boards"]["price_change_pct_asc"]["items"][:2]] == ["LOWUSDT", "HIGHUSDT"]
    assert [item["symbol"] for item in response["contract_boards"]["funding_rate_pct_desc"]["items"]] == ["AUSDT", "BUSDT"]
    assert response["contract_boards"]["funding_rate_pct_desc"]["items"][0]["funding_rate_pct"] == 0.03
    assert [item["symbol"] for item in response["contract_boards"]["oi_change_24h_pct_desc"]["items"]] == ["AUSDT", "BUSDT"]
    assert response["contract_boards"]["oi_change_24h_pct_desc"]["items"][0]["oi_change_24h_pct"] > 100


@pytest.mark.asyncio
async def test_market_page_payload_does_not_wait_unbounded_for_oi_enrichment(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)

    async def fake_spot_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "spot",
            "items": [],
        })

    async def fake_usdm_ticker_24hr(**kwargs):
        return BinanceTickerStatsResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "last_price": 1.0, "price_change_pct": 5.0, "quote_volume": 20.0},
                {"symbol": "BUSDT", "last_price": 2.0, "price_change_pct": 4.0, "quote_volume": 10.0},
            ],
        })

    async def fake_usdm_mark_price(**kwargs):
        return BinanceMarkPriceResponse.model_validate({
            "exchange": "binance",
            "market": "usdm",
            "items": [
                {"symbol": "AUSDT", "mark_price": 1.01, "last_funding_rate": 0.0003},
                {"symbol": "BUSDT", "mark_price": 2.01, "last_funding_rate": -0.0002},
            ],
        })

    async def slow_open_interest_stats(**kwargs):
        await asyncio.sleep(1)
        return BinanceOpenInterestStatsResponse.model_validate({"exchange": "binance", "market": "usdm", "items": []})

    monkeypatch.setattr(oi_enricher_module, "CONTRACT_OI_REQUEST_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(oi_enricher_module, "CONTRACT_OI_ENRICHMENT_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(service.spot, "get_ticker_24hr", fake_spot_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_ticker_24hr", fake_usdm_ticker_24hr)
    monkeypatch.setattr(service.usdm, "get_mark_price", fake_usdm_mark_price)
    monkeypatch.setattr(service.usdm, "get_open_interest_stats", slow_open_interest_stats)

    response = (await asyncio.wait_for(
        service.page.refresh_page((50.0, 2, "USDT")),
        timeout=0.5,
    )).model_dump()

    rows = response["contract_boards"]["price_change_pct_desc"]["items"]
    assert [item["symbol"] for item in rows] == ["AUSDT", "BUSDT"]
    assert [item["oi_change_24h_pct"] for item in rows] == [None, None]


@pytest.mark.asyncio
async def test_dynamic_binance_chart_uses_requested_market_and_maps_ohlcv(monkeypatch, installed_database_runtime):
    service = make_market_intel_service(installed_database_runtime)
    captured: dict[str, object] = {}

    async def fake_usdm_klines(**kwargs):
        captured.update(kwargs)
        return {
            "exchange": "binance",
            "market": "usdm",
            "symbol": kwargs["symbol"],
            "interval": kwargs["interval"],
            "items": make_breakout_klines(2.0, bars=2, start=1717000000000),
        }

    monkeypatch.setattr(service.usdm, "get_klines", fake_usdm_klines)
    response = await service.page.get_chart_klines(
        market="usdm",
        symbol="PROMUSDT",
        interval="15m",
        limit=2,
        end_time=1718000000000,
    )

    assert captured == {
        "symbol": "PROMUSDT",
        "interval": "15m",
        "limit": 2,
        "start_time": None,
        "end_time": 1718000000000,
    }
    assert response.symbol == "PROMUSDT"
    assert response.timeframe == "15m"
    assert [item.timestamp for item in response.items] == [1717000000000, 1717000900000]
