"""Exercise the public parser against the application routers and an isolated K-line store."""

from datetime import datetime, timezone
import json
from types import SimpleNamespace

import pyarrow.parquet as pq
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.infra.persistence.chart_workspace_repository import ChartWorkspaceStore
from app.routers import chart_workspace, research
from app.services.chart_workspace_runs import ChartPineRuns
from scripts.ot import __main__ as cli
from scripts.ot.contracts import actions
from scripts.ot.core import Api, Failure
from scripts.ot.market import coverage, export
from scripts.ot.pine import run


BEGIN = 1704067200000
STEP = 60000
SYMBOL = "binance:spot:BTCUSDT"
INDICATOR = '//@version=6\nindicator("Test")\nplot(ta.sma(close, 3),"Mean")'
STRATEGY = """//@version=6
strategy("Example", initial_capital=10000)
if bar_index == 2
    strategy.entry("test", strategy.long, qty=1)
if bar_index == 6
    strategy.close("test")
"""


class Market:
    def __init__(self):
        self.reads = []
        self.derivatives = SimpleNamespace(get=self.derivatives_page)

    async def derivatives_page(self, symbol, hours, at):
        assert symbol == "binance:usdm:BTCUSDT"
        return dict(
            symbol="BTCUSDT",
            base_asset="BTC",
            quote_asset="USDT",
            window_hours=hours,
            as_of=at,
            fetched_at=at,
            window_start=at - hours * 3600000,
            history_start=BEGIN,
            sources=[],
            points=[{"time": at, "oi": 200}],
            funding=[],
            metrics=[],
            collection={},
        )

    async def funding(self, symbol, start, end):
        assert symbol == "binance:usdm:BTCUSDT" and start < end
        return {
            "items": [dict(time=start, rate=0.001, markPrice=100)],
            "next_start": start + 8 * 3600000 if start == BEGIN else None,
        }

    async def resolve(self, key):
        return ChartSymbol(
            id=key,
            symbol="BTCUSDT",
            name="BTC/USDT",
            market=key.split(":")[1],
            exchange="binance",
            currency="USDT",
            timeframes=["1m", "4h"],
            metadata={"mintick": 0.01, "minmove": 1, "pricescale": 100, "pointvalue": 1},
        )

    async def symbols(self, wait_for_refresh=False):
        return [await self.resolve(SYMBOL)]

    async def quotes(self, keys):
        return [{"id": key, "price": 101, "updated_at": BEGIN} for key in keys]

    async def bars(self, key, timeframe, limit, start=None, end=None):
        self.reads.append((start, end, limit))
        step = STEP if timeframe == "1m" else 240 * STEP
        end = min(end or BEGIN + 1202 * step, BEGIN + 1202 * step)
        left = (start - BEGIN) // step if start is not None else max(0, (end - BEGIN) // step - limit + 1)
        right = min((end - BEGIN) // step + 1, left + limit)
        rows = [
            ChartBar(
                time=BEGIN + i * step,
                closeTime=BEGIN + (i + 1) * step,
                open=100 + i,
                close=101 + i,
                high=102 + i,
                low=99 + i,
                volume=100,
                closed=True,
            )
            for i in range(left, right)
        ]
        return ChartBars(symbol=await self.resolve(key), timeframe=timeframe, source="fixture", bars=rows)

    async def preview(self, filters):
        assert filters["minQuoteVolume"] == 1e8 and filters["minOiChange1hPct"] == 10
        return {
            "result_items": [{"symbol": "BTCUSDT", "market": "usdm"}],
            "result_count": 1,
            "snapshot_as_of": datetime.now(timezone.utc),
            "evaluated_at": datetime.now(timezone.utc),
        }


@pytest.fixture
def api(tmp_path, installed_database_runtime, monkeypatch):
    from config import settings

    monkeypatch.setattr(settings, "DATABASE_URL", installed_database_runtime.database_url)
    monkeypatch.setenv("OT_API", "http://127.0.0.1:8000")
    market = Market()
    store = ChartWorkspaceStore(tmp_path / "workspace")
    runs = ChartPineRuns(store, market)
    app = FastAPI()
    app.include_router(chart_workspace.router, prefix="/api/v1")
    app.include_router(research.router, prefix="/api/v1")
    app.dependency_overrides[chart_workspace.services] = lambda: SimpleNamespace(market=market, runs=runs)
    app.dependency_overrides[research.get_market_screener_service] = lambda: market
    with TestClient(app) as client:
        adapter = Api()
        adapter.client.close()
        adapter.client = client
        adapter.market = market
        adapter.store = store
        try:
            yield adapter
        finally:
            client.portal.call(runs.close)


def test_public_commands_and_dry_runs(capsys, monkeypatch):
    assert cli.main(["capabilities"]) == 0
    discovered = json.loads(capsys.readouterr().out)["data"]["commands"]
    assert {v["command"] for v in discovered} == actions.keys()
    for cmd in discovered:
        spec = cli.describe(cmd["command"])
        assert spec["input"]["additionalProperties"] is False and spec["errors"] and spec["result"]
        assert spec["output"]["type"] == "object" and spec["recovery"]
        if spec["effect"] in {"write", "submit", "sync", "export"}:
            assert "dry_run" in spec["input"]["properties"]
    for command in ("chart.draw", "alert.create", "market.bars"):
        assert cli.main(["schema", command]) == 0
        assert json.loads(capsys.readouterr().out)["data"]["command"] == command
    assert cli.main(["market", "bars", "BTCUSDT", "--bad-option"]) == 1
    failed = json.loads(capsys.readouterr().out)
    assert failed["command"] == "market.bars" and failed["error"]["code"] == "invalid_input"
    monkeypatch.setenv("OT_API", "https://public.example")
    with pytest.raises(Failure, match="本机"):
        cli.execute("pine.run", {})
    assert cli.parse(["market", "bars", "BTCUSDT", "--tf", "4h", "--from", "2020-01-01"])[1]["from"] == "2020-01-01"


def test_perpetual_funding_pages_and_open_interest(api):
    from scripts.ot.market import run as dispatch

    key, params = cli.parse(["market", "funding", "BTCUSDT", "--from", "2024-01-01", "--to", "2024-01-01T16:00:00Z"])
    assert [row["time"] for row in dispatch(key, params, api)["items"]] == [BEGIN, BEGIN + 8 * 3600000]
    key, params = cli.parse(["market", "oi", "BTCUSDT", "--hours", "4", "--at", "2024-01-02"])
    page = dispatch(key, params, api)
    assert page["window_hours"] == 4 and page["points"][0]["oi"] == 200


def test_paged_market_sync_recovery_and_parquet(api, monkeypatch, tmp_path):
    from scripts.ot.market import run as dispatch

    args = {"symbol": "BTCUSDT", "tf": "1m", "from": BEGIN, "to": BEGIN + 1202 * STEP}
    assert dispatch("market.search", {"query": "BTC"}, api)["items"][0]["id"] == SYMBOL
    assert dispatch("market.quote", {"symbols": ["BTCUSDT"]}, api)["items"][0]["price"] == 101
    plan = coverage(api, {**args, "dry_run": True}, True)
    assert plan["missingRows"] == 1202 and plan["estimateBytes"] > 0 and not api.market.reads
    original = api.call

    def interrupt(path, params):
        if params["start"] > BEGIN:
            raise TimeoutError("network unavailable")
        return original(path, params)

    monkeypatch.setattr(api, "call", interrupt)
    with pytest.raises(Failure) as failed:
        coverage(api, args, True)
    assert failed.value.code == "interrupted"
    assert coverage(api, args, False)["missingRows"] == 202
    monkeypatch.setattr(api, "call", original)
    synced = coverage(api, failed.value.details["resume"], True)
    assert synced["added"] == 202 and synced["complete"]
    assert api.market.reads[-1][0] == BEGIN + 1000 * STEP
    requests = len(api.market.reads)
    assert coverage(api, args, True)["added"] == 0
    latest = dispatch("market.bars", {"symbol": "BTCUSDT", "tf": "1m", "limit": 3, "cache_only": True}, api)
    assert [b["time"] for b in latest["bars"]] == [BEGIN + i * STEP for i in range(1199, 1202)]
    path = tmp_path / "test.parquet"
    meta = export(api, {**args, "dry_run": False, "format": "parquet", "path": str(path), "cache_only": True})
    assert len(api.market.reads) == requests and meta["rows"] == 1202
    assert pq.read_table(path)["time"].to_pylist() == list(range(BEGIN, args["to"], STEP))
    with pytest.raises(Failure, match="存在"):
        export(api, {**args, "format": "parquet", "path": str(path), "dry_run": False})
    assert dispatch("market.bars", {**args, "limit": 1001}, api)["count"] == 1001


def test_bars_json_paging_and_late_failure(api, monkeypatch, capsys):
    adapter = SimpleNamespace(client=SimpleNamespace(close=lambda: None), call=api.call)
    monkeypatch.setattr(cli, "Api", lambda: adapter)
    args = ["market", "bars", "BTCUSDT", "--tf", "1m", "--limit", "1202", "--to", str(BEGIN + 1202 * STEP)]
    assert cli.main(args) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["ok"] and result["data"]["count"] == 1202
    assert [row["time"] for row in result["data"]["bars"]] == list(range(BEGIN, BEGIN + 1202 * STEP, STEP))

    def fail_second(path, params):
        if params["start"] > BEGIN:
            raise TimeoutError("offline")
        return api.call(path, params)

    adapter.call = fail_second
    assert cli.main([*args, "--from", str(BEGIN)]) == 1
    error = json.loads(capsys.readouterr().out)
    assert error["ok"] is False and "data" not in error and error["error"]["message"] == "offline"


def test_combined_screen_and_indicator_values(api):
    args = {"symbol": "BTCUSDT", "tf": "1m", "source": INDICATOR, "from": BEGIN, "to": BEGIN + 60 * STEP}
    result = run("indicator.compute", args, api)
    assert result["plots"]["Mean"][-1] == {"time": BEGIN + 59 * STEP, "value": 159}
    key, values = cli.parse(
        [
            "screen",
            "run",
            "--json",
            json.dumps(
                {
                    "filters": {"market": "usdm", "minQuoteVolume": 1e8, "minOiChange1hPct": 10},
                    "conditions": [{"tf": "4h", "kind": "ema", "length": 200}],
                }
            ),
        ]
    )
    selected = run(key, values, api)
    assert selected["symbols"] == ["binance:usdm:BTCUSDT"] and not selected["issues"]
    assert selected["items"][0]["checks"][0]["pass"]


def test_pine_cli_uses_local_report_queue_and_real_worker(api):
    example = {"symbol": "BTCUSDT", "tf": "1m", "from": BEGIN, "to": BEGIN + 10 * STEP, "source": STRATEGY}
    assert run("pine.check", example, api)["metadata"]["kind"] == "strategy"
    assert run("pine.run", {**example, "dry_run": True, "wait": True}, api)["dryRun"]
    assert not api.store.list("runs")
    _, a = cli.parse(["pine", "batch", "--json", json.dumps({"runs": [example, {**example, "name": "Second"}]})])
    result = run("pine.batch", a, api)
    assert len(result["comparison"]) == 2 and not result["errors"]
    key = result["items"][0]["id"]
    assert run("pine.status", {"id": key}, api)["status"] == "completed"
    assert run("pine.records", {"id": key, "kind": "trades", "limit": 1}, api)["total"] == 1
    for kind in ("orders", "fills"):
        page = run("pine.records", {"id": key, "kind": kind, "limit": 1}, api)
        assert page["total"] >= 2 and len(page["items"]) == 1
    assert api.store.list("scripts") == []


def test_screen_inclusive_comparisons_and_unavailable_operands(monkeypatch):
    from scripts.ot import pine
    api = SimpleNamespace(call=lambda *a, **kw: {
        "resultItems": [{"symbol": "BTCUSDT", "market": "spot"}], "snapshotAsOf": 1,
    })
    point = {"time": BEGIN, "value": 10}
    monkeypatch.setattr(pine, "compute", lambda *_: {"plots": {"value": [point]}, "last": {"time": BEGIN, "close": 10}})
    def select(ops, mode="all"):
        key, args = cli.parse(["screen", "run", "--json", json.dumps({
            "conditions": [{"op": op} for op in ops], "mode": mode,
        })])
        return run(key, args, api)
    assert select([])["symbols"] == ["binance:spot:BTCUSDT"]
    assert select(["gte", "lte"])["counts"]["matched"] == 1
    assert not select(["gt", "gte"])["symbols"]
    assert select(["gt", "gte", "lt", "lte"], "any")["counts"]["passPerCondition"] == [0, 1, 0, 1]
    point["value"] = None
    rejected = select(["lte"])
    assert not rejected["symbols"] and rejected["issues"]
