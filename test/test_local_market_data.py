"""Discovery must never cause a download, a duplicate write or a market change."""

from datetime import datetime, timezone
import json
import sqlite3
import zlib

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from sqlalchemy import select, text

from app.infra.db.schema import Kline
from app.infra.persistence.market.binance_market_research_store import BinanceMarketResearchStore
from app.infra.persistence.market.kline_store import KlineStore
from app.infra.persistence.market.local_catalog import catalog, read_series
from app.services.market.history_range_coordinator import HistoryRangeCoordinator

T = 1704067200000
M5 = 300000
H = 3600000
PERP = "binance:usdm:XYZUSDT"


def test_specialized_gaps_keep_price_and_taker_volume_distinct():
    from app.services.binance_derivatives_history import missing_windows

    prices = [{"open_time": T, "close": 100}, {"open_time": T + H, "taker_buy_quote_volume": 300}]
    assert list(missing_windows("perp", prices, T + H, T + 3 * H)) == [(T, T + H - 1), (T + 2 * H, T + 3 * H - 1)]
    oi = [{"timestamp": t, "sum_open_interest": 300} for t in (T, T + 2 * H)]
    assert list(missing_windows("oi", oi, T, T + 2 * H)) == [(T + H, T + 2 * H - 1)]
    rates = [{"timestamp": t, "rate": 0.01, "interval_hours": 4} for t in (T, T + 4 * H)]
    assert not list(missing_windows("funding", rates, T, T + 7 * H))
    assert list(missing_windows("funding", rates, T, T + 8 * H))


def candle(stamp, price=10):
    return [stamp, price, price + 1, price - 1, price, 12]


def board(runtime, rows):
    path = runtime.runtime_root / "market-cache/binance-windows-v1.sqlite3"
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE windows(pair TEXT, payload BLOB, last_open INTEGER)")
        payload = {"bars": [r + [r[0] + M5 - 1] for r in rows]}
        db.execute(
            "INSERT INTO windows VALUES(?,?,?)",
            ("usdm:XYZUSDT", zlib.compress(json.dumps(payload).encode()), rows[-1][0]),
        )


def mirror(runtime):
    root = runtime.runtime_root / "alphapilot"
    key = "kline/1h/binance"
    series = dict(
        market={"kind": "PERP", "quote": "USDT"},
        interval="1h",
        periods=["2024-01", "2024-02"],
        coins={"XYZ": ["2024-01-01T00:00:00", "2024-02-05T00:00:00"]},
        synced_until="2024-01-01T04:00:00",
    )
    rows = [
        dict(
            zip(
                ("datetime", "open", "high", "low", "close", "volume"),
                [datetime(2024, 1, 1, hour), *candle(T, hour + 10)[1:]],
            ),
            coin="XYZ",
        )
        for hour in range(5)
    ]
    directory = root / key
    directory.mkdir(parents=True)
    (root / "index.json").write_text(json.dumps({"series": {key: series}}), encoding="utf-8")
    pq.write_table(pa.Table.from_pylist(rows), directory / "2024-01.parquet")


def test_union_fills_only_missing_windows_and_never_deduplicates_writes(installed_database_runtime):
    runtime = installed_database_runtime
    store = KlineStore(database_runtime=runtime)
    store.save(PERP, "5m", [candle(T)])
    board(runtime, [candle(T, 20), candle(T + M5), candle(T + 2 * M5), candle(T + 3 * M5, -1)])
    result = store.read_with_sources(PERP, "5m", T, T + 4 * M5 - 1)
    assert result.sources == {"shared": 1, "binance.window": 2}
    assert result.conflicts == {"binance.window": 1}
    assert result.rows[0] == candle(T)
    assert store.get_before(PERP, "5m", T + 3 * M5, 2) == [candle(T + M5), candle(T + 2 * M5)]
    assert store.get_range(PERP, "15m", T, T) == [[T, 10, 11, 9, 10, 36]]
    assert store.get_range("XYZ/USDT", "5m", T, T + 4 * M5) == []
    assert store.get_range("okx:XYZ/USDT", "5m", T, T + 4 * M5) == []
    calls = []
    result = HistoryRangeCoordinator(store).load(
        storage_symbol=PERP,
        timeframe="5m",
        start_ts=T,
        end_ts_exclusive=T + 4 * M5,
        fetch_gap=lambda a, b: calls.append((a, b)) or [candle(a)],
    )
    assert result.complete and calls == [(T + 3 * M5, T + 4 * M5)]
    with runtime.session_scope() as session:
        assert set(session.scalars(select(Kline.timestamp))) == {T, T + 3 * M5}
    assert store.save_missing(PERP, "5m", [candle(T + M5)]) == 1


def test_mirror_scope_close_boundary_partition_and_catalog(installed_database_runtime):
    runtime = installed_database_runtime
    mirror(runtime)
    store = KlineStore(database_runtime=runtime)
    assert store.get_range(PERP, "4h", T, T) == [[T, 10, 14, 9, 13, 48]]
    assert store.get_before(PERP, "1h", T + 6 * H, 2)[0][0] == T + 2 * H
    for symbol in ("XYZ/USDT", "binance:usdm:XYZUSDC", "binance:alpha:XYZUSDT"):
        assert store.get_range(symbol, "1h", T, T + 5 * H) == []
    assert not store.get_range(PERP, "5m", T, T + H)
    result = store.read_with_sources(PERP, "1h", T, T + 5 * H)
    assert result.sources == {"alphapilot.binance": 4} and not result.issues
    feb = int(datetime(2024, 2, 1, tzinfo=timezone.utc).timestamp() * 1000)
    assert "FileNotFoundError" in str(store.read_with_sources(PERP, "1h", feb, feb + H).issues)
    hits = catalog(runtime, runtime.runtime_root, "XYZUSDT.P")
    assert hits["items"][0]["matched"] == "XYZ"
    assert hits["items"][0]["files"] == 1 and hits["items"][0]["expectedFiles"] == 2
    raw = read_series(runtime, runtime.runtime_root, "alphapilot/kline/1h/binance", "XYZ", "1h", T, T + 2 * H, 1)
    assert raw["count"] == 1 and raw["truncated"] and not raw["issues"]
    with pytest.raises(ValueError):
        read_series(runtime, runtime.runtime_root, "alphapilot/../keys", None, None, None, None, 1)


def test_only_closed_research_rows_and_observed_remote_bars_contribute(installed_database_runtime):
    runtime = installed_database_runtime
    research = BinanceMarketResearchStore(database_runtime=runtime)
    research.save_items(
        market="usdm",
        series="klines",
        period="5m",
        symbol="XYZUSDT",
        timestamp_key="open_time",
        items=[
            dict(open_time=t, close_time=t + M5 - 1, open=20, high=21, low=19, close=20, volume=10)
            for t in (T, T + M5)
        ],
    )
    with runtime.engine.begin() as conn:
        conn.execute(text("UPDATE binance_market_research_series SET created_at='2024-01-01 00:07:00'"))
    path = runtime.runtime_root / "remote-data/cache.sqlite3"
    path.parent.mkdir(parents=True, exist_ok=True)
    bars = [
        dict(time=t, closeTime=t + M5, closed=i != 2, open=1, high=2, low=1, close=2, volume=1)
        for i, t in enumerate(range(T, T + 4 * M5, M5))
    ]
    page = dict(symbol={"id": PERP}, timeframe="5m", observed_at=T + 3 * M5, bars=bars)
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE snapshots(key TEXT,updated_at REAL,content BLOB)")
        db.execute(
            "INSERT INTO snapshots VALUES(?,?,?)",
            ("x", (T + 4 * M5) / 1000, zlib.compress(json.dumps({"data": page}).encode())),
        )
    result = research.candles.read_with_sources(PERP, "5m", T, T + 4 * M5)
    assert result.sources == {"binance.research": 1, "remote": 1}
    assert result.conflicts == {"remote": 1}
    assert [r[0] for r in result.rows] == [T, T + M5]
    with sqlite3.connect(path) as db:
        db.execute("UPDATE snapshots SET content=?,updated_at=updated_at+1", (b"broken",))
    result = research.candles.read_with_sources(PERP, "5m", T, T + 4 * M5)
    assert result.sources == {"binance.research": 1} and result.issues


@pytest.mark.asyncio
async def test_chart_reports_mixed_sources_and_only_requests_the_gap(installed_database_runtime):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from app.contracts.chart_workspace import ChartSymbol
    from app.services.chart_bar_service import ChartBarService

    runtime = installed_database_runtime
    mirror(runtime)
    info = ChartSymbol(
        id=PERP, symbol="XYZUSDT", market="usdm", exchange="binance", currency="USDT", name="XYZ", timeframes=["1h"]
    )
    feeds = SimpleNamespace(kline_store=KlineStore(database_runtime=runtime))
    chart = ChartBarService(feeds, None, AsyncMock(return_value=info))
    chart.crypto.fetch_rows = AsyncMock(return_value=[candle(T + 4 * H)])
    page = await chart.bars(PERP, "1h", 5, T, T + 5 * H - 1)
    chart.crypto.fetch_rows.assert_awaited_once_with(info, "1h", 5, T + 4 * H, T + 5 * H - 1)
    assert page.symbol.metadata["history"] == {
        "sources": {"alphapilot.binance": 4, "binance": 1},
        "missing": [],
        "issues": [],
    }
    assert len(page.bars) == 5
    await chart.close()


def test_typed_observations_and_cli_read_are_local_and_keep_market_scope(installed_database_runtime):
    from scripts.ot.__main__ import execute, parse
    from config import settings

    runtime = installed_database_runtime
    research = BinanceMarketResearchStore(database_runtime=runtime)
    research.save_items(
        market="usdm",
        series="open_interest_stats",
        period="1h",
        symbol="XYZUSDT",
        items=[{"timestamp": T, "sum_open_interest": 42}],
    )
    research.candles.save("XYZ/USDT", "1h", [candle(T)])
    items = catalog(runtime, settings.MARKET_DATA_DIR, "XYZUSDT.P")["items"]
    assert [row["feed"] for row in items] == ["binance/usdm/open_interest_stats"]
    read = read_series(runtime, settings.MARKET_DATA_DIR, items[0]["feed"], "XYZUSDT", "1h", T, T + H, 5)
    assert read["rows"][0]["payload"]["sum_open_interest"] == 42
    from unittest.mock import patch

    with patch.object(settings, "DATABASE_URL", runtime.database_url):
        args = ["--tf", "1h", "--from", str(T), "--to", str(T + 2 * H)]
        local = execute(*parse(["data", "read", "candles", "--symbol", "XYZUSDT", *args]))
        assert local["sources"] == ["shared"] and local["missing"] == [(T + H, T + 2 * H)]
        perp = execute(*parse(["data", "read", "candles", "--symbol", "XYZUSDT.P", *args]))
        assert perp["rows"] == [] and perp["missing"] == [(T, T + 2 * H)]


def test_linkage_is_not_a_candle_and_sync_is_durable(installed_database_runtime, monkeypatch, tmp_path):
    from contextlib import nullcontext
    from scripts.ot import market, local_data
    runtime = installed_database_runtime
    store = KlineStore(database_runtime=runtime)
    board(runtime, [candle(T), candle(T + M5), candle(T + 2 * M5)])
    path = runtime.runtime_root / "market-cache/binance-windows-v1.sqlite3"
    with sqlite3.connect(path) as db:
        db.execute("INSERT INTO windows VALUES(?,?,?)", ("link:usdm:XYZUSDT", b"not candles", T))
    listed = catalog(runtime, tmp_path)["items"]
    assert [i["symbol"] for i in listed if i["source"] == "binance.window"] == [PERP]
    for module in [market, local_data]:
        monkeypatch.setattr(module, "cache", lambda *_: nullcontext((None, store, PERP)))
    args = {"feed": "candles", "symbol": PERP, "tf": "5m", "from": T, "to": T + 2 * M5, "limit": 10}

    def read(**kw):
        return local_data.run("data.read", {**args, **kw})["rows"]

    assert [r["time"] for r in read(to=T + M5 + 1)] == [T, T + M5]
    assert [r["time"] for r in read(**{"from": None, "to": T + M5 + 1})] == [T, T + M5]
    assert [r["time"] for r in read()] == [T, T + M5]
    assert not read(**{"from": T + 1, "to": T + M5})
    plan = market.coverage(None, {**args, "dry_run": True}, True)
    assert plan["supplementalRows"] == 2 and plan["persistentRows"] == 0 and plan["estimateBytes"] == 320
    assert not store.read_with_sources(PERP, "5m", T, T + M5, persistent_only=True).rows
    synced = market.run("data.sync", args, None)
    assert synced["added"] == 2 and synced["verified"] and synced["persistentRows"] == 2
    with sqlite3.connect(path) as db:
        db.execute("UPDATE windows SET pair='expired:' || pair")
    assert [r["source"] for r in read()] == ["shared", "shared"]
    assert market.run("data.sync", args, None)["added"] == 0


def test_daily_boundaries_agree_for_sql_and_parquet(tmp_path):
    from sqlalchemy import create_engine
    from app.infra.persistence.market.local_catalog import _snapshot_rows, _observations
    from datetime import date
    destination = tmp_path / "exports" / "macro" / "TEST" / "1d" / "snap"
    destination.mkdir(parents=True)
    days = [date(2024, 1, i) for i in (1, 2, 3)]
    pq.write_table(pa.table({"date": days, "value": [1, 2, 3]}), destination / "history.parquet")
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        tables = {"signal_lab_macro_history_snapshots", "signal_lab_macro_history_values"}
        connection.exec_driver_sql("CREATE TABLE signal_lab_macro_history_snapshots(series_id,snapshot_hash,provider,retrieved_at,row_count,actual_start,actual_end,is_latest)")
        connection.exec_driver_sql("INSERT INTO signal_lab_macro_history_snapshots VALUES('TEST','snap','x',0,3,'2024-01-01','2024-01-03',1)")
        connection.exec_driver_sql("CREATE TABLE signal_lab_macro_history_values(snapshot_hash,observation_date,value)")
        connection.exec_driver_sql("CREATE TABLE signal_lab_indicator_observations(indicator_id,observation_date,value)")
        for d in days:
            connection.exec_driver_sql("INSERT INTO signal_lab_macro_history_values VALUES('snap',?,?)", (d.isoformat(),d.day))
            connection.exec_driver_sql("INSERT INTO signal_lab_indicator_observations VALUES('TEST',?,?)", (d.isoformat(),d.day))
        for left, right, expected in [(T, T + 24*H, [1]), (T + 12*H, T + 36*H, [2]), (T+1, T+24*H, [])]:
            for present in [tables, set()]:
                rows, _ = _snapshot_rows(connection, present, tmp_path, "macro", "TEST", "1d", "snap", left, right, 10)
                assert [item["value"] for item in rows] == expected
            assert [r["value"] for r in _observations(connection, "liquidity", "TEST", left, right, 10)] == expected
    engine.dispose()
