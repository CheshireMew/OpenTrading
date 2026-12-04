import asyncio
import copy
import threading
from datetime import datetime, timezone

import pytest

from app.infra.market_calendar import chart_session_windows
from app.infra.market_data.exchange import MarketDataError
from app.infra.persistence.market.kline_store import KlineStore
from app.services.chart_cross_asset_market import ChartCrossAssetMarket, parse_source
from app.services.chart_custom_intervals import aggregate_source, interval_symbol, interval_window
from app.services.chart_daily_history import daily_chart_symbols
from app.services.chart_replay_coverage import index_replay_coverage
from app.services.chart_pattern_search import discontinuities
from app.services.chart_workspace_market import ChartWorkspaceMarket


def stamp(text):
    return int(datetime.fromisoformat(text).replace(tzinfo=timezone.utc).timestamp() * 1000)


def symbol(code):
    return next(info for info in daily_chart_symbols() if info.symbol == code)


def payload(info, times, interval="15m"):
    return {
        "meta": {
            "symbol": info.metadata["provider_symbol"],
            "instrumentType": "CURRENCY" if info.market == "fx" else "FUTURE",
            "currency": info.metadata["source_currency"],
            "exchangeName": {"COMEX": "CMX", "NYMEX": "NYM", "CBOT": "CBT", "OTC": "CCY"}[info.exchange],
            "exchangeTimezoneName": "Europe/London" if info.market == "fx" else "America/New_York",
            "dataGranularity": interval,
        },
        "timestamp": [value // 1000 for value in times],
        "indicators": {
            "quote": [
                {
                    "open": [100 + i for i in range(len(times))],
                    "high": [102 + i for i in range(len(times))],
                    "low": [99 + i for i in range(len(times))],
                    "close": [101 + i for i in range(len(times))],
                    "volume": [10 * (i + 1) for i in range(len(times))],
                }
            ]
        },
    }


@pytest.mark.asyncio
async def test_short_grain_candle_persists_at_actual_session_close(monkeypatch, installed_database_runtime):
    from app.contracts.chart_workspace import ChartBar
    import app.services.chart_cross_asset_market as module

    info = symbol("ZC1.CBOT")
    opening, closing = stamp("2026-12-01T18:30"), stamp("2026-12-01T19:20")
    monkeypatch.setattr(module.time, "time", lambda: stamp("2026-12-01T19:40") / 1000)
    store = KlineStore(database_runtime=installed_database_runtime)
    market = ChartCrossAssetMarket(store)
    try:
        bar = ChartBar(time=opening, closeTime=closing, open=450, high=452, low=449, close=451, volume=100, closed=True)
        await market._save(info, "4h", [bar])
        assert store.get_before(info.id, "4h", closing + 1, 10) == [[opening, 450, 452, 449, 451, 100]]
    finally:
        await market.close()


def test_all_cross_assets_have_real_intraday_sources_and_settlement_units():
    infos = daily_chart_symbols()
    assert len(infos) == 15 and all(
        {"1m", "5m", "15m", "30m", "1h", "4h", "1d"} <= set(info.timeframes) for info in infos
    )
    corn = symbol("ZC1.CBOT")
    gold = symbol("GC1.COMEX")
    fx = symbol("USD/JPY")
    assert corn.currency == "USD" and corn.metadata["source_currency"] == "USX"
    assert corn.metadata["pointvalue"] * 0.25 == 12.5 and corn.metadata["mincontract"] == 1
    assert gold.metadata["pointvalue"] * gold.metadata["mintick"] == 10
    assert fx.metadata["mintick"] == 0.001 and not fx.metadata["has_volume"]
    assert corn.metadata["intraday_retention_days"]["1h"] == 59
    assert gold.metadata["intraday_retention_days"]["1h"] == 729
    assert "h" in interval_symbol(corn).metadata["custom_timeframes"]


@pytest.mark.parametrize(
    "day,opening,closing",
    [
        ("2026-12-01", "2026-11-30T23:00", "2026-12-01T22:00"),
        ("2026-07-01", "2026-06-30T22:00", "2026-07-01T21:00"),
        ("2026-11-26", "2026-11-25T23:00", "2026-11-26T19:30"),
    ],
)
def test_metals_use_dst_maintenance_and_actual_holiday_close(day, opening, closing):
    info = symbol("GC1.COMEX")
    left, right = stamp(opening), stamp(closing)
    windows = chart_session_windows(info, stamp(day), stamp(day))
    assert (left, right) in windows
    assert interval_window(info, "1h", right) == {
        "time": next(a for a, b in windows if a > right),
        "closeTime": next(a for a, b in windows if a > right) + 3600000,
    }
    bars = parse_source(payload(info, [right - 900000, right], "15m"), info, "15m", right + DAY)
    assert len(bars) == 1 and bars[0].closeTime == right and bars[0].close == 102 and bars[0].volume == 20


DAY = 86400000


def test_grain_breaks_close_and_missing_observations_are_not_invented():
    info = symbol("ZC1.CBOT")
    start = stamp("2026-12-01T13:30")
    end = stamp("2026-12-01T15:30")
    times = [start, stamp("2026-12-01T13:45"), *[stamp("2026-12-01T14:30") + i * 900000 for i in range(4)]]
    bars = parse_source(payload(info, times), info, "15m", end + DAY)
    assert [bar.time for bar in bars] == [times[0], *times[2:]]
    assert bars[0].closeTime == stamp("2026-12-01T13:45")
    coverage = index_replay_coverage(info, start, end, bars, 100)
    assert coverage.complete and any(
        row.start == stamp("2026-12-01T13:45") and row.end == times[2] for row in coverage.non_trading_ranges
    )
    assert not index_replay_coverage(info, start, end, [bars[0], *bars[2:]], 100).complete
    hours = aggregate_source(bars, "1h", end + DAY, session_market=True)
    # A 13:30 observation alone cannot invent the 13:00–13:45 hour.
    assert [(bar.time, bar.closeTime) for bar in hours] == [(times[2], end)]
    assert hours[-1].volume == sum(bar.volume for bar in bars[1:])
    window = interval_window(info, "1h", stamp("2026-12-01T14:00"))
    assert window == {"time": times[2], "closeTime": end}
    assert discontinuities(bars, info, "15m") == [False] * (len(bars) - 1)
    holiday = chart_session_windows(info, stamp("2026-11-27"), stamp("2026-11-27T20:00"))
    assert (stamp("2026-11-27T14:30"), stamp("2026-11-27T18:05")) in holiday
    assert not any(left <= stamp("2026-11-27T08:00") < right for left, right in holiday)


def test_fx_reference_calendar_declares_publication_scope_and_never_claims_volume():
    info = symbol("EUR/USD")
    opening = stamp("2026-11-30")
    closing = stamp("2026-12-04T22:00")
    windows = chart_session_windows(info, opening - DAY, closing)
    assert not any(a <= opening - 3600000 < b for a, b in windows)
    assert any(b == closing for a, b in windows)
    assert info.metadata["session_scope"] == "provider_publication" and info.metadata["calendar_note"]
    bars = parse_source(payload(info, [opening, opening + 900000]), info, "15m", opening + DAY)
    assert all(bar.volume == 0 for bar in bars)
    assert index_replay_coverage(info, opening - 3600000, opening + 1800000, bars, 100).complete


def test_source_identity_columns_and_irregular_quotes_cannot_fabricate_candles():
    info = symbol("GC1.COMEX")
    opening = stamp("2026-12-01T12:00")
    now = opening + 600000
    data = payload(info, [opening, now])
    result = parse_source(data, info, "15m", now)
    assert len(result) == 1 and not result[0].closed and result[0].close == 102 and result[0].volume == 20
    assert parse_source(payload(info, [now]), info, "15m", now) == []
    for field, value in [
        ("currency", "CNY"),
        ("symbol", "SI=F"),
        ("instrumentType", "EQUITY"),
        ("dataGranularity", "1d"),
    ]:
        bad = copy.deepcopy(data)
        bad["meta"][field] = value
        with pytest.raises((ValueError, MarketDataError)):
            parse_source(bad, info, "15m", now)
    bad = copy.deepcopy(data)
    bad["indicators"]["quote"][0]["close"].pop()
    with pytest.raises(MarketDataError, match="列不完整"):
        parse_source(bad, info, "15m", now)


@pytest.mark.asyncio
async def test_hourly_grains_persist_actual_source_and_survive_rolling_retention(
    monkeypatch, installed_database_runtime
):
    import app.services.chart_cross_asset_market as module

    info = symbol("ZC1.CBOT")
    opening = stamp("2026-12-01T14:30")
    end = stamp("2026-12-01T15:30")
    now = end + DAY
    monkeypatch.setattr(module.time, "time", lambda: now / 1000)
    data = payload(info, [opening + i * 900000 for i in range(4)])

    class Client:
        def __init__(self):
            self.calls = []
            self.bounds = []

        def chart(self, ticker, interval, start, end):
            self.calls.append((ticker, interval))
            self.bounds.append((start, end))
            return data

        def close(self):
            pass

    client = Client()
    store = KlineStore(database_runtime=installed_database_runtime)
    market = ChartCrossAssetMarket(store, client)
    try:
        result = await market.bars(info, "1h", 10, opening, end)
        assert len(result.bars) == 1 and result.bars[0].closeTime == end and result.bars[0].volume == 100
        assert client.calls == [("ZC=F", "15m")]
        assert client.bounds == [(opening, end)]
        assert (
            len(store.get_range(info.id, "15m", opening, end)) == 4
            and len(store.get_range(info.id, "1h", opening, end)) == 1
        )
        now += 80 * DAY
        old = await market.bars(info, "1h", 10, None, end)
        assert old.source == "cache" and old.bars == result.bars and len(client.calls) == 1
        assert old.symbol.metadata["cached_history_start"] == opening
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_shared_fetch_survives_one_cancelled_subscriber_and_closes_owned_io():
    info = symbol("EUR/USD")
    started = threading.Event()
    release = threading.Event()
    calls = []
    closed = []

    class Client:
        def chart(self, *args):
            calls.append(args)
            started.set()
            release.wait(5)
            return payload(info, [], interval="1d")

        def close(self):
            closed.append(True)

    market = ChartCrossAssetMarket(client=Client())
    first = asyncio.create_task(market._read(info, "1d"))
    second = asyncio.create_task(market._read(info, "1d"))
    await asyncio.to_thread(started.wait, 2)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    release.set()
    await second
    await market.close()
    assert len(calls) == 1 and closed == [True] and not market.requests


@pytest.mark.asyncio
async def test_futures_quote_keeps_source_cents_and_previous_actual_session():
    info = symbol("ZC1.CBOT")
    opening = stamp("2026-12-01T14:30")
    data = payload(info, [stamp("2026-11-30T05:00"), stamp("2026-12-01T05:00")], "1d")
    data["meta"].update(regularMarketPrice=432.25, regularMarketTime=opening // 1000)
    data["indicators"]["quote"][0]["close"] = [430, 432]

    class Client:
        def chart(self, *args):
            return data

        def close(self):
            pass

    market = ChartCrossAssetMarket(client=Client())
    try:
        quote = await market.quote(info)
        assert quote.price == 432.25 and quote.change == 2.25 and quote.updated_at == opening
        assert "延迟" in quote.basis
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_workspace_routes_native_hours_and_replay_coverage_without_reading_daily_archives(monkeypatch):
    import app.services.chart_cross_asset_market as module

    info = symbol("GC1.COMEX")
    opening = stamp("2026-12-01T12:00")
    end = opening + 3600000
    monkeypatch.setattr(module.time, "time", lambda: (end + DAY) / 1000)
    data = payload(info, [opening], "60m")

    class Client:
        def chart(self, *args):
            return data

        def close(self):
            pass

    market = ChartWorkspaceMarket(None, None)
    market.catalog = {info.id: info}
    market.catalog_at = module.time.time()
    market.cross_assets.client = Client()
    try:
        result = await market.replay_bars(info.id, "1h", 10, opening, end)
        assert result.source == "yahoo-finance:raw" and len(result.bars) == 1
        assert result.bars[0].sessionStart == stamp("2026-11-30T23:00")
        assert result.replay_coverage.complete and result.symbol.metadata["pointvalue"] == 100
    finally:
        await market.close()
