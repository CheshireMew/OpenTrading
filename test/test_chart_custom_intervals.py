import time
import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
import pytest
from app.contracts.chart_workspace import ChartSymbol, ChartBar, ChartBars
from app.domain.market.chart_intervals import interval_bounds, shift_interval, interval_source, custom_interval
from app.services.chart_custom_intervals import load_custom_bars, interval_symbol, pump_custom_bars, interval_window
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.services.chart_index_catalog import index_symbol


def stamp(value):
    return int(datetime.fromisoformat(value).replace(tzinfo=timezone.utc).timestamp() * 1000)


class Source:
    def __init__(self, info, rows):
        self.info, self.rows, self.queries = info, rows, []

    async def bars(self, symbol, timeframe, limit, start, end):
        self.queries.append((timeframe, start, end, limit))
        rows = [row for row in self.rows if row.time <= end and (start is None or row.time >= start)]
        return ChartBars(
            symbol=self.info,
            timeframe=timeframe,
            source="fixture",
            bars=rows[:limit] if start is not None else rows[-limit:],
            observed_at=int(time.time() * 1000),
        )


def candle(time, duration=60000, price=100):
    return ChartBar(
        time=time,
        closeTime=time + duration,
        open=price,
        high=price + 2,
        low=price - 1,
        close=price + 1,
        volume=2,
        closed=True,
    )


def crypto():
    return ChartSymbol(
        id="binance:spot:TESTUSDT",
        symbol="TESTUSDT",
        name="Test",
        exchange="binance",
        market="spot",
        currency="USDT",
        timeframes=["1m", "1h", "1d", "1w", "1M"],
    )


def test_custom_intraday_boundaries_reset_at_midnight_and_calendar_months_are_exact():
    day = stamp("2025-01-01")
    late = day + 23 * 3600000 + 59 * 60000
    assert interval_bounds(late, "7m") == (day + 23 * 3600000 + 55 * 60000, day + 86400000)
    assert shift_interval(day + 86400000, "7m", -1) == day + 23 * 3600000 + 55 * 60000
    assert interval_bounds(stamp("2024-02-29"), "3M") == (stamp("2024-01-01"), stamp("2024-04-01"))
    assert interval_bounds(day + 86400000 - 1, "299s") == (day + 288 * 299000, day + 86400000)
    assert shift_interval(day + 86400000, "299s", -1) == day + 288 * 299000
    assert interval_source("299s", ["1s", "1m"]) == "1s"
    assert interval_source("120s", ["1s", "1m"]) == "1m"
    assert interval_source("7s", ["1m"]) is None and custom_interval("300s") is None


@pytest.mark.asyncio
async def test_only_binance_spot_advertises_native_seconds_from_its_actual_catalog():
    async def exchange_info(*args, **kwargs):
        return {
            "symbols": [
                {
                    "symbol": "TESTUSDT",
                    "baseAsset": "TEST",
                    "quoteAsset": "USDT",
                    "status": "TRADING",
                    "contractType": "PERPETUAL",
                    "filters": [{"filterType": "PRICE_FILTER", "tickSize": "0.01"}],
                }
            ]
        }

    loader = SimpleNamespace(client=SimpleNamespace(get_json=exchange_info))
    market = ChartWorkspaceMarket(SimpleNamespace(spot=loader, usdm=loader), object())
    try:
        await market.directory._load_catalog("binance:spot")
        await market.directory._load_catalog("binance:usdm")
        spot = interval_symbol(market.catalog["binance:spot:TESTUSDT"])
        futures = interval_symbol(market.catalog["binance:usdm:TESTUSDT"])
        assert "1s" in spot.timeframes and spot.metadata["custom_timeframes"]["s"] == 299
        assert "1s" not in futures.timeframes and "s" not in futures.metadata["custom_timeframes"]
        assert (
            spot.metadata["tick_timeframes"] == ["1T", "10T", "100T", "1000T"]
            and spot.metadata["tick_history_bars"] == 40000
        )
        assert "tick_timeframes" not in futures.metadata and "1T" not in spot.timeframes
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_seconds_aggregate_real_source_pages_and_reject_a_missing_second():
    start = stamp("2025-01-01")
    info = crypto()
    info.timeframes = ["1s"]
    source = Source(info, [candle(start + i * 1000, 1000, 100 + i) for i in range(2004)])
    result = await load_custom_bars(source, info, "7s", 200, None, start + 2003999)
    assert len(result.bars) == 200 and len(source.queries) == 2
    assert result.source.startswith("aggregate:1s:") and result.bars[-1].close == source.rows[-1].close
    assert all(right.time == left.closeTime for left, right in zip(result.bars, result.bars[1:]))
    source.rows.pop(1)
    with pytest.raises(ValueError, match="缺口"):
        await load_custom_bars(source, info, "7s", 2, start, start + 14000)


@pytest.mark.asyncio
async def test_second_history_cache_advances_on_each_new_source_second(monkeypatch):
    import app.services.chart_bar_service as module

    clock = [stamp("2025-01-01") + 100]
    monkeypatch.setattr(module.time, "time", lambda: clock[0] / 1000)
    info = crypto()
    info.timeframes = ["1s"]
    market = ChartWorkspaceMarket(SimpleNamespace(usdm=object()), object())
    calls = []

    async def load(*args):
        calls.append(args)
        return ChartBars(symbol=info, timeframe="1s", source="fixture", bars=[candle(clock[0] // 1000 * 1000, 1000)])

    market.history._load_bars = load
    try:
        first = await market.bars(info.id, "1s", 2)
        assert await market.bars(info.id, "1s", 2) is first
        clock[0] += 1000
        second = await market.bars(info.id, "1s", 2)
        assert second.bars[0].time == first.bars[0].time + 1000 and len(calls) == 2
    finally:
        await market.close()


def test_interval_window_uses_the_actual_next_session_and_truncated_bar():
    info = index_symbol("CN_CSI300")
    day = stamp("2025-11-25")
    assert interval_window(info, "45m", day + 190 * 60000) == {
        "time": day + 180 * 60000,
        "closeTime": day + 210 * 60000,
    }
    assert interval_window(info, "45m", day + 240 * 60000) == {
        "time": day + 300 * 60000,
        "closeTime": day + 345 * 60000,
    }


@pytest.mark.asyncio
async def test_interval_window_route_exposes_only_calendar_boundaries():
    from app.routers.chart_workspace import chart_interval_window
    from app.public_site import public_route

    info = index_symbol("CN_CSI300")

    async def resolve(_):
        return info

    result = await chart_interval_window(
        info.id, "45m", stamp("2025-11-25T04:00:00"), SimpleNamespace(market=SimpleNamespace(resolve=resolve))
    )
    assert result == {"time": stamp("2025-11-25T05:00:00"), "closeTime": stamp("2025-11-25T05:45:00")}
    assert public_route(SimpleNamespace(name="chart_interval_window"))


@pytest.mark.asyncio
async def test_custom_rest_and_replay_preserve_true_ohlcv_and_hide_an_unclosed_target():
    start = stamp("2025-01-01")
    source = Source(crypto(), [candle(start + i * 60000, price=100 + i) for i in range(6)])
    market = ChartWorkspaceMarket(SimpleNamespace(usdm=object()), object())
    market.directory._refresh_catalogs = lambda: None
    market.catalog = {source.info.id: source.info}

    async def raw(info, timeframe, limit, start, end):
        page = await source.bars(info.id, timeframe, limit, start, end)
        return [[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume] for bar in page.bars]

    market.history.crypto.fetch_rows = raw
    try:
        data = await market.bars(source.info.id, "2m", 3, start, start + 5 * 60000)
        assert [(bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume) for bar in data.bars] == [
            (start, 100, 103, 99, 102, 4),
            (start + 2 * 60000, 102, 105, 101, 104, 4),
            (start + 4 * 60000, 104, 107, 103, 106, 4),
        ]
        replay = await market.replay_bars(source.info.id, "2m", 3, start, start + 5 * 60000)
        assert len(replay.bars) == 2 and all(bar.closeTime <= start + 5 * 60000 for bar in replay.bars)
        assert data.symbol.metadata["custom_timeframes"]["m"] == 1440
        source.rows.pop(2)
        market.history.bar_cache.clear()
        with pytest.raises(ValueError, match="缺口"):
            await market.bars(source.info.id, "2m", 3, start, start + 5 * 60000)
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_custom_sessions_keep_lunch_and_the_short_last_candle():
    info = index_symbol("CN_CSI300")
    base = stamp("2025-11-25")
    openings = [base + 90 * 60000, base + 5 * 3600000]
    rows = [candle(opening + i * 15 * 60000, 15 * 60000, 100 + i) for opening in openings for i in range(8)]
    source = Source(info, rows)
    market = ChartWorkspaceMarket(SimpleNamespace(usdm=object()), object())
    market.directory._refresh_catalogs = lambda: None
    market.catalog = {info.id: info}

    async def native(symbol, tf, limit, start, end):
        return await source.bars(info.id, tf, limit, start, end)

    async def close():
        pass

    market.indices = SimpleNamespace(bars=native, close=close)
    try:
        data = await market.bars(info.id, "45m", 6, end=base + 7 * 3600000)
        assert len(data.bars) == 6
        assert [(bar.time - base, bar.closeTime - bar.time) for bar in data.bars] == [
            (90 * 60000, 45 * 60000),
            (135 * 60000, 45 * 60000),
            (180 * 60000, 30 * 60000),
            (300 * 60000, 45 * 60000),
            (345 * 60000, 45 * 60000),
            (390 * 60000, 30 * 60000),
        ]
        assert all(bar.closed for bar in data.bars)
        assert {query[0] for query in source.queries} == {"15m"}
    finally:
        await market.close()


@pytest.mark.asyncio
async def test_daily_only_sources_support_calendar_weeks_and_preserve_close_only_evidence():
    info = ChartSymbol(
        id="fx:otc:EUR/USD",
        symbol="EUR/USD",
        name="EUR/USD",
        exchange="OTC",
        market="fx",
        currency="USD",
        session="regular",
        timeframes=["1d"],
    )
    start = stamp("2025-01-06")
    rows = []
    for offset in range(12):
        day = start + offset * 86400000
        if datetime.fromtimestamp(day / 1000, timezone.utc).weekday() < 5:
            rows.append(candle(day, 86400000, 100 + offset))
    rows[0] = rows[0].model_copy(update={"closeOnly": True})
    source = Source(info, rows)
    result = await load_custom_bars(source, info, "1w", 2, start, stamp("2025-01-20"))
    assert [bar.time for bar in result.bars] == [start, start + 7 * 86400000]
    assert result.bars[0].closeOnly and not result.bars[1].closeOnly
    assert interval_symbol(info).metadata["custom_timeframes"] == {"d": 365, "w": 52, "M": 12}


@pytest.mark.asyncio
async def test_backward_custom_pages_collect_enough_source_and_daily_archives_do_not_start_at_1900():
    start = stamp("2025-01-01")
    source = Source(crypto(), [candle(start + i * 60000, price=100 + i) for i in range(2004)])
    source.info.timeframes = ["1m"]
    result = await load_custom_bars(source, source.info, "7m", 200, None, source.rows[-1].closeTime - 1)
    assert len(result.bars) == 200 and len(source.queries) == 2
    assert all(right.time == left.closeTime for left, right in zip(result.bars, result.bars[1:]))
    assert result.bars[-1].close == source.rows[-1].close
    info = ChartSymbol(
        id="fx:otc:EUR/USD",
        symbol="EUR/USD",
        name="EUR/USD",
        exchange="OTC",
        market="fx",
        currency="USD",
        session="regular",
        timeframes=["1d"],
    )
    first = stamp("2025-01-06")
    rows = [candle(first + i * 86400000, 86400000, 100 + i) for i in range(12) if (i % 7) < 5]
    daily = Source(info, rows)
    weekly = await load_custom_bars(daily, info, "1w", 2, None, stamp("2025-01-18"))
    assert [bar.time for bar in weekly.bars] == [first, first + 7 * 86400000]
    assert weekly.bars[0].closed and not weekly.bars[-1].closed
    assert all(query[1] is None for query in daily.queries)


def test_reference_gold_uses_the_continuous_calendar_and_requires_its_weekend_prices():
    from app.services.chart_history_validation import validate_chart_history_page

    info = ChartSymbol(
        id="binance:commodity:XAUUSDT",
        symbol="XAUUSDT",
        name="Gold",
        exchange="binance",
        market="commodity",
        currency="USDT",
        timeframes=["1d"],
        metadata={"price_basis": "reference_index"},
    )
    start = stamp("2025-01-03")
    rows = [candle(start + i * 86400000, 86400000) for i in range(4)]
    data = ChartBars(symbol=info, timeframe="1d", source="fixture", bars=rows)
    assert len(validate_chart_history_page(data, start, rows[-1].closeTime)) == 4
    with pytest.raises(ValueError, match="缺口"):
        validate_chart_history_page(data.model_copy(update={"bars": [rows[0], rows[-1]]}), start, rows[-1].closeTime)


@pytest.mark.asyncio
@pytest.mark.parametrize("base,target,duration", [("1m", "7m", 60000), ("1s", "7s", 1000)])
async def test_custom_strategy_freezes_the_real_engine_and_technical_alerts_use_the_same_candles(
    tmp_path_factory, base, target, duration
):
    from app.contracts.chart_workspace import PineRunRequest
    from app.infra.persistence.chart_workspace_repository import ChartWorkspaceStore
    from app.services.chart_workspace_runs import ChartPineRuns
    from app.services.chart_technical_alerts import ChartTechnicalAlerts
    from app.contracts.chart_alerts import TechnicalSpec

    start = stamp("2025-01-01")
    source = Source(crypto(), [candle(start + i * duration, duration, price=100 + i) for i in range(28)])
    source.info.timeframes = [base]
    market = ChartWorkspaceMarket(SimpleNamespace(usdm=object()), object())
    market.directory._refresh_catalogs = lambda: None
    market.catalog = {source.info.id: source.info}

    async def raw(info, timeframe, limit, start, end):
        data = await source.bars(info.id, timeframe, limit, start, end)
        return [[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume] for bar in data.bars]

    market.history.crypto.fetch_rows = raw
    runs = ChartPineRuns(ChartWorkspaceStore(tmp_path_factory.mktemp("e")), market)
    alerts = ChartTechnicalAlerts(market)
    request = PineRunRequest(
        script_id="custom",
        script_version=1,
        script_source='//@version=6\nstrategy("Seven",initial_capital=10000)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=1)\nif bar_index==2\n    strategy.close("L")',
        symbol=source.info.id,
        timeframe=target,
        start=start,
        end=start + 28 * duration,
    )
    try:
        first = await runs.create(request, "http://127.0.0.1:1")
        await runs.tasks[first.id]
        saved = runs.get(first.id)
        assert saved.status == "completed", saved.error
        assert saved.summary["netprofit"] == 14
        assert saved.provenance["adapter"] == "opentrading-27"
        repeated = await runs.create(request, "http://127.0.0.1:1", frozen_from=first.id)
        await runs.tasks[repeated.id]
        assert runs.get(repeated.id).summary == saved.summary
        spec = TechnicalSpec(
            kind="conditions",
            timeframe=target,
            initial_bars=4,
            seed_start=start,
            conditions=[{"left": "close", "right": "number", "value": 110, "operator": "crosses_above"}],
        )
        result = await alerts.compute(source.info.id, spec, after=start + 7 * duration, end=request.end, adopt=True)
        assert result.barCount == 4 and [alert.time for alert in result.alerts] == [start + 14 * duration]
    finally:
        await runs.close()
        await alerts.close()
        await market.close()


@pytest.mark.asyncio
async def test_pattern_history_aggregates_the_saved_native_source_and_skips_incomplete_groups():
    from app.services.chart_pattern_search import discontinuities, advance
    from app.domain.chart_patterns import chart_bars

    info = crypto()
    info.timeframes = ["1m"]
    start = stamp("2025-01-01T23:34:00")
    rows = [candle(start + i * 60000, price=100 + i) for i in range(70) if i != 10]
    calls = []

    def get_range(symbol, tf, start, end):
        calls.append(tf)
        return [[bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume] for bar in rows]

    market = ChartWorkspaceMarket(
        SimpleNamespace(usdm=object()), object(), kline_store=SimpleNamespace(get_range=get_range)
    )
    try:
        values = await market.pattern_history(info, "7m", start, rows[-1].closeTime)
        assert calls == ["1m"] and len(values) > 5
        assert advance(stamp("2025-01-01T23:55:00"), "7m", 1) == stamp("2025-01-02")
        bars = chart_bars(values)
        assert sum(discontinuities(bars, info, "7m")) == 1
        assert any(bar.closeTime - bar.time == 5 * 60000 for bar in bars)
    finally:
        await market.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("base,target,duration", [("1m", "2m", 60000), ("1s", "2s", 1000)])
async def test_custom_stream_replaces_repeated_native_updates_and_closes_only_complete_buckets(
    monkeypatch, base, target, duration
):
    clock = [stamp("2025-01-01") + int(4.5 * duration)]
    monkeypatch.setattr(time, "time", lambda: clock[0] / 1000)
    start = stamp("2025-01-01")
    info = crypto()
    info.timeframes = [base]
    source = Source(info, [candle(start + i * duration, duration) for i in range(5)])
    source.rows[-1] = source.rows[-1].model_copy(update={"closed": False})
    state = {"queue": None, "released": False}
    messages = []
    source.subscribe = lambda symbol, tf, queue: state.update(queue=queue)
    source.unsubscribe = lambda symbol, tf, queue: state.update(released=True)
    task = asyncio.create_task(
        pump_custom_bars(source, info, target, lambda kind, **value: messages.append({"type": kind, **value}))
    )

    async def wait(check):
        deadline = time.monotonic() + 3
        while not check():
            if task.done():
                await task
            if time.monotonic() > deadline:
                raise AssertionError("Custom stream did not emit the expected candle")
            await asyncio.sleep(0.005)

    try:
        await wait(lambda: len(messages) >= 2)
        for volume in [10, 12]:
            clock[0] += duration // 60
            bar = source.rows[-1].model_copy(update={"volume": volume})
            await state["queue"].put({"type": "bar", "bar": bar.model_dump(), "live": True, "observed_at": clock[0]})
            await wait(lambda: messages[-1]["bar"]["volume"] == volume)
        assert messages[-1]["bar"]["volume"] == 12 and not messages[-1]["bar"]["closed"]
        clock[0] = start + 5 * duration
        source.rows[-1] = source.rows[-1].model_copy(update={"closed": True, "volume": 12})
        await state["queue"].put(
            {"type": "bar", "bar": source.rows[-1].model_dump(), "live": True, "observed_at": clock[0]}
        )
        await wait(lambda: messages[-1]["bar"]["volume"] == 12)
        clock[0] = start + 6 * duration
        last = candle(start + 5 * duration, duration)
        source.rows.append(last)
        await state["queue"].put({"type": "bar", "bar": last.model_dump(), "live": True, "observed_at": clock[0]})
        await wait(lambda: messages[-1]["bar"]["closed"])
        assert messages[-1]["bar"]["volume"] == 14 and messages[-1]["bar"]["closeTime"] == start + 6 * duration
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert state["released"]


@pytest.mark.asyncio
async def test_weekly_stream_repairs_a_missing_weekday_before_publishing_the_next_price(monkeypatch):
    clock = [stamp("2025-01-11T12:00:00")]
    monkeypatch.setattr(time, "time", lambda: clock[0] / 1000)
    first = stamp("2025-01-06")
    info = ChartSymbol(
        id="fx:otc:EUR/USD",
        symbol="EUR/USD",
        name="EUR/USD",
        exchange="OTC",
        market="fx",
        currency="USD",
        timeframes=["1d"],
    )
    source = Source(info, [candle(first + i * 86400000, 86400000, 100 + i) for i in range(5)])
    state = {}
    messages = []
    source.subscribe = lambda symbol, tf, queue: state.update(queue=queue)
    source.unsubscribe = lambda *args: None
    task = asyncio.create_task(
        pump_custom_bars(source, info, "1w", lambda kind, **value: messages.append({"type": kind, **value}))
    )

    async def wait(check):
        deadline = time.monotonic() + 3
        while not check():
            if task.done():
                await task
            if time.monotonic() > deadline:
                raise AssertionError("Weekly stream did not repair the missing source")
            await asyncio.sleep(0.005)

    try:
        await wait(lambda: bool(messages))
        await asyncio.sleep(1.05)
        monday = candle(stamp("2025-01-13"), 86400000, 105)
        tuesday = candle(stamp("2025-01-14"), 86400000, 106)
        source.rows.extend([monday, tuesday])
        clock[0] = tuesday.closeTime
        await state["queue"].put({"type": "bar", "bar": tuesday.model_dump(), "live": True, "observed_at": clock[0]})
        await wait(lambda: messages[-1].get("bar", {}).get("time") == monday.time)
        assert messages[-1]["bar"]["open"] == 105 and messages[-1]["bar"]["volume"] == 4
        assert len(source.queries) >= 2
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
