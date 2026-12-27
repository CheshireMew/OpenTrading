import asyncio
import copy
import threading
from datetime import datetime, timezone
from types import SimpleNamespace

import httpx
import pytest

from app.infra.market_calendar import chart_session_windows, equity_periods
from app.infra.market_data.equity_chart import EquityChartClient
from app.infra.market_data.exchange import MarketDataError
from app.services.chart_equity_catalog import equity_symbol
from app.services.chart_equity_market import ChartEquityMarket, equity_bars, equity_key
from app.services.chart_custom_intervals import aggregate_source, interval_symbol, interval_window
from app.services.chart_pattern_search import discontinuities
from app.services.chart_replay_coverage import daily_replay_coverage, index_replay_coverage
from app.services.chart_workspace_market import ChartWorkspaceMarket


def stamp(text):
    return int(datetime.fromisoformat(text).replace(tzinfo=timezone.utc).timestamp() * 1000)


def meta(ticker="AAPL", venue="NMS", kind="EQUITY"):
    zone, currency = {
        "NMS": ("America/New_York", "USD"),
        "PCX": ("America/New_York", "USD"),
        "SHH": ("Asia/Shanghai", "CNY"),
        "HKG": ("Asia/Hong_Kong", "HKD"),
    }[venue]
    return {
        "symbol": ticker,
        "instrumentType": kind,
        "exchangeName": venue,
        "exchangeTimezoneName": zone,
        "currency": currency,
        "priceHint": 2,
        "longName": "Fixture company",
    }


def payload(metadata, times, tf="1d"):
    return {
        "meta": {**metadata, "dataGranularity": tf},
        "timestamp": [time // 1000 for time in times],
        "indicators": {
            "quote": [
                {
                    "open": [100 + i for i in range(len(times))],
                    "high": [103 + i for i in range(len(times))],
                    "low": [99 + i for i in range(len(times))],
                    "close": [102 + i for i in range(len(times))],
                    "volume": [10 * (i + 1) for i in range(len(times))],
                }
            ]
        },
    }


def test_stock_and_etf_identity_currency_aliases_and_calendar_are_verified():
    stock = equity_symbol(meta())
    etf = equity_symbol(meta("SPY", "PCX", "ETF"))
    assert stock.id == "yahoo:stock:AAPL" and stock.currency == "USD" and stock.metadata["calendar_market"] == "US"
    assert etf.id == "yahoo:etf:SPY" and etf.exchange == "NYSEARCA"
    assert stock.metadata["tick_size_estimated"] and stock.metadata["price_basis"] == "split_adjusted"
    assert "AAPL.US" in stock.aliases and "SSE:600519" in equity_symbol(meta("600519.SS", "SHH")).aliases
    assert equity_key("NASDAQ:BRK.B") == ("BRK-B", None, "NASDAQ")
    assert equity_key("HKEX:700") == ("0700.HK", None, "HKEX") and equity_key("aapl.us") == ("AAPL", None, "US")
    for invalid in [{**meta(), "currency": "CNY"}, {**meta(), "exchangeTimezoneName": "Etc/UTC"}, meta(kind="INDEX")]:
        with pytest.raises(ValueError):
            equity_symbol(invalid)
    with pytest.raises(ValueError):
        equity_symbol(meta(), expected_kind="etf")


def test_us_session_anchor_dst_and_early_close_preserve_real_volume():
    metadata = meta()
    info = equity_symbol(metadata)
    assert interval_window(info, "1h", stamp("2025-03-10T13:40")) == {
        "time": stamp("2025-03-10T13:30"),
        "closeTime": stamp("2025-03-10T14:30"),
    }
    opening = stamp("2025-11-28T14:30")
    end = stamp("2025-11-28T18:00")
    data = payload(metadata, [opening + i * 3600000 for i in range(4)], "60m")
    result = equity_bars(data, info, "4h", opening, end, stamp("2025-12-01"))
    assert len(result) == 1 and result[0].closeTime == end and result[0].volume == 100 and result[0].closed
    assert (result[0].open, result[0].high, result[0].low, result[0].close) == (100, 106, 99, 105)
    assert index_replay_coverage(info, opening, end, result, 10).complete
    assert not index_replay_coverage(info, opening, end, [], 10).complete
    data["timestamp"].pop(1)
    for column in data["indicators"]["quote"][0].values():
        column.pop(1)
    with pytest.raises(MarketDataError, match="完整源"):
        equity_bars(data, info, "4h", opening, end, stamp("2025-12-01"))


def test_china_lunch_and_hong_kong_auction_do_not_create_continuous_candles():
    metadata = meta("600519.SS", "SHH")
    info = equity_symbol(metadata)
    times = [stamp("2025-11-25T" + hour) for hour in ["01:30", "02:30", "05:00", "06:00"]]
    result = equity_bars(
        payload(metadata, times, "60m"), info, "4h", times[0], stamp("2025-11-25T07:00"), stamp("2025-11-26")
    )
    assert [(bar.time, bar.closeTime, bar.volume) for bar in result] == [
        (times[0], stamp("2025-11-25T03:30"), 30),
        (times[2], stamp("2025-11-25T07:00"), 70),
    ]
    assert discontinuities(result, info, "4h") == [False]
    hk = meta("0700.HK", "HKG")
    hk["currentTradingPeriod"] = {
        "regular": {"start": stamp("2025-11-25T01:30") // 1000, "end": stamp("2025-11-25T08:10") // 1000}
    }
    windows = chart_session_windows(equity_symbol(hk), times[0], times[-1])
    assert (stamp("2025-11-25T05:00"), stamp("2025-11-25T08:10")) in windows
    assert (stamp("2025-11-25T01:30"), stamp("2025-11-25T04:00")) in windows
    hk["currentTradingPeriod"]["regular"]["end"] += 3600
    with pytest.raises(ValueError, match="收市"):
        chart_session_windows(equity_symbol(hk), times[0], times[-1])


def test_weekly_history_uses_actual_half_day_close_and_rejects_missing_session():
    metadata = meta()
    info = equity_symbol(metadata)
    times = [stamp("2025-11-" + day + "T14:30") for day in ["24", "25", "26", "28"]]
    end = stamp("2025-11-28T18:00")
    start = stamp("2025-11-24")
    data = payload(metadata, times)
    bars = equity_bars(data, info, "1w", start, end, stamp("2025-12-01"))
    assert len(bars) == 1 and bars[0].closeTime == end and bars[0].volume == 100 and bars[0].time == start
    assert daily_replay_coverage(info, "1w", start, end, bars, 10).complete
    assert not daily_replay_coverage(info, "1w", start, end, [], 10).complete
    assert equity_bars(data, info, "1w", start, end - 1, stamp("2025-12-01")) == []
    daily = equity_bars(data, info, "1d", start, end, stamp("2025-12-01"))
    assert discontinuities(daily, info, "1d") == [False, False, False]
    assert discontinuities([daily[0], daily[2]], info, "1d") == [True]
    custom = aggregate_source(daily, "2w", stamp("2025-12-10"), info=info)
    assert all(bar.closeTime == equity_periods(info, "2w", bar.time, bar.time)[bar.time]["end"] for bar in custom)
    missing = copy.deepcopy(data)
    missing["timestamp"].pop(1)
    for column in missing["indicators"]["quote"][0].values():
        column.pop(1)
    with pytest.raises(MarketDataError, match="缺少实际交易日"):
        equity_bars(missing, info, "1w", start, end, stamp("2025-12-01"))


def test_repeated_source_tick_replaces_cumulative_volume_and_closed_cutoff_is_delayed():
    metadata = meta()
    info = equity_symbol(metadata)
    start = stamp("2025-11-25T14:30")
    data = payload(metadata, [start, start + 60000, start + 90000], "1m")
    rows = equity_bars(data, info, "1m", start, start + 5 * 60000, start + 16 * 60000 + 30000)
    assert len(rows) == 2 and rows[0].closed and not rows[1].closed
    assert rows[1].open == 101 and rows[1].close == 104 and rows[1].volume == 30
    data["meta"]["dataGranularity"] = "1d"
    with pytest.raises(MarketDataError, match="周期"):
        equity_bars(data, info, "1m", start, start + 5 * 60000, start + 20 * 60000)


def test_native_client_never_requests_news_or_adjusted_dividend_prices():
    calls = []

    def transport(request):
        calls.append(request)
        if request.url.path.endswith("/search"):
            return httpx.Response(200, json={"quotes": [{"symbol": "AAPL"}]})
        return httpx.Response(
            200, json={"chart": {"result": [payload(meta(), [stamp("2025-11-25T14:30")])], "error": None}}
        )

    client = EquityChartClient(httpx.MockTransport(transport))
    try:
        client.search("苹果")
        client.chart("AAPL", "1d", stamp("2025-11-25"), stamp("2025-11-26"))
        assert dict(calls[0].url.params)["newsCount"] == "0"
        assert dict(calls[1].url.params)["includePrePost"] == "false" and "events" not in calls[1].url.params
        assert all("news" not in request.url.path for request in calls)
    finally:
        client.close()


@pytest.mark.asyncio
async def test_shared_resolve_survives_a_cancelled_consumer_and_keeps_asset_identity():
    started = threading.Event()
    release = threading.Event()
    calls = []

    class Client:
        def chart(self, ticker, *args):
            calls.append(ticker)
            started.set()
            assert release.wait(3)
            return payload(meta(), [stamp("2025-11-25T14:30")])

        def close(self):
            pass

    market = ChartEquityMarket(Client())
    try:
        first = asyncio.create_task(market.resolve("NASDAQ:AAPL"))
        second = asyncio.create_task(market.resolve("yahoo:stock:AAPL"))
        await asyncio.to_thread(started.wait, 3)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        release.set()
        assert (await second).id == "yahoo:stock:AAPL" and calls == ["AAPL"]
        with pytest.raises(ValueError):
            await market.resolve("NYSE:AAPL")
        assert interval_symbol(await market.resolve("NASDAQ:AAPL")).metadata["custom_timeframes"]["h"] == 24
    finally:
        release.set()
        await market.close()


@pytest.mark.asyncio
async def test_stock_requests_route_through_price_feed_and_replay_proves_calendar(monkeypatch):
    now = stamp("2025-12-02")
    monkeypatch.setattr("app.services.chart_equity_market.time.time", lambda: now / 1000)
    metadata = meta()
    times = [stamp("2025-11-" + day + "T14:30") for day in ["24", "25", "26", "28"]]

    class Client:
        def chart(self, ticker, interval="1d", start=None, end=None):
            return payload(metadata, times, "1d")

        def search(self, query):
            return [{**meta("SPY", "PCX", "ETF"), "quoteType": "ETF"}]

        def close(self):
            pass

    market = ChartWorkspaceMarket(SimpleNamespace(usdm=object()), object())
    market.directory._refresh_catalogs = lambda: None
    await market.equities.close()
    market.equities = ChartEquityMarket(Client())
    try:
        found = await market.search_symbols("fund")
        assert len(found) == 1 and found[0].market == "etf"
        info = await market.resolve("NASDAQ:AAPL")
        assert info.id == "yahoo:stock:AAPL"
        bars = await market.replay_bars(info.id, "1w", 10, stamp("2025-11-24"), stamp("2025-12-01"))
        assert bars.replay_coverage.complete and bars.bars[0].closeTime == stamp("2025-11-28T18:00")
        closing = await market.replay_bars(info.id, "1w", 10, stamp("2025-11-24"), stamp("2025-11-28T18:00"))
        assert closing.replay_coverage.complete and len(closing.bars) == 1
        before = await market.replay_bars(info.id, "1w", 10, stamp("2025-11-24"), stamp("2025-11-28T17:59:59"))
        assert not before.bars
        older = await market.equities.bars(info.id, "1m", 10, stamp("2025-10-01"), stamp("2025-10-02"))
        assert not older.bars and older.source == "outside-source-history"
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_ipo_month_is_not_lost_when_the_listing_starts_after_the_period_label(monkeypatch):
    now = stamp("2025-12-02")
    monkeypatch.setattr("app.services.chart_equity_market.time.time", lambda: now / 1000)
    metadata = {**meta(), "firstTradeDate": stamp("2025-11-25T14:30") // 1000}
    times = [stamp("2025-11-" + day + "T14:30") for day in ["25", "26", "28"]]

    class Client:
        def chart(self, *args):
            return payload(metadata, times)

        def close(self):
            pass

    market = ChartEquityMarket(Client())
    try:
        data = await market.bars("NASDAQ:AAPL", "1M", 5, None, stamp("2025-11-30"))
        assert len(data.bars) == 1 and data.bars[0].time == stamp("2025-11-01")
        assert data.bars[0].closed and data.bars[0].closeTime == stamp("2025-11-28T18:00")
    finally:
        await market.close()
