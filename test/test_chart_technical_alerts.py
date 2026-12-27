import asyncio
import time
from types import SimpleNamespace
import pytest
from fastapi import Response
from app.contracts.chart_alerts import TechnicalSpec, TechnicalPreviewRequest
from app.contracts.chart_workspace import ChartBar, ChartBars, ChartSymbol
from app.services.chart_technical_alerts import ChartTechnicalAlerts
from app.routers.chart_workspace import chart_technical_preview
from app.public_site import public_route
from app.infra.persistence.research_repository import ResearchRepository
from app.services.research_service import ResearchService
from app.contracts.research import ResearchAlertCreateCommand, ResearchAlertUpdateCommand
from app.contracts.chart_alerts import TechnicalPreview, TechnicalAlertEvent
from app.infra.db.schema import ResearchEvent, ResearchAlertRule
from sqlalchemy import select
import json


class Market:
    def __init__(self, timeframe="1m"):
        step = 1000 if timeframe == "1s" else 60000
        end = int(time.time() * 1000) // step * step
        self.info = ChartSymbol(
            id="binance:spot:TESTUSDT",
            symbol="TESTUSDT",
            name="TEST",
            exchange="binance",
            market="spot",
            currency="USDT",
            timeframes=[timeframe],
            metadata={"mintick": 0.01, "pointvalue": 1},
        )
        self.history = [
            ChartBar(
                time=end - (5 - i) * step,
                closeTime=end - (4 - i) * step,
                open=price,
                high=price + 1,
                low=price - 1,
                close=price,
                closed=True,
            )
            for i, price in enumerate([100, 101, 99, 102, 104])
        ]

    async def resolve(self, _):
        return self.info

    async def replay_bars(self, _, timeframe, limit, start, end):
        bars = [bar for bar in self.history if (start is None or bar.time >= start) and bar.closeTime <= end]
        return ChartBars(
            symbol=self.info,
            timeframe=timeframe,
            source="fixture",
            bars=bars[:limit] if start is not None else bars[-limit:],
        )


def condition():
    return TechnicalSpec(
        kind="conditions",
        timeframe="1m",
        initial_bars=5,
        conditions=[{"left": "close", "right": "number", "value": 100, "operator": "crosses_above"}],
    )


@pytest.mark.asyncio
async def test_momentum_seed_survives_owned_worker_replacement(monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread
    from urllib.parse import parse_qs, urlsplit
    from config import settings
    from config.settings import BASE_DIR

    market = Market()
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            query = parse_qs(urlsplit(self.path).query)
            start, end = (int(query[name][0]) for name in ("start", "end"))
            rows = [[ts, 100, 101, 99, 100, 1] for ts in range(start, end, 60_000)]
            requests.append(len(rows))
            body = json.dumps({"symbol": {"id": market.info.id}, "rows": rows}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    source = (BASE_DIR / "strategies/pine/tsmom_15_30_90.pine").read_text(encoding="utf-8")
    spec = TechnicalSpec(kind="pine", timeframe="1m", source=source, initial_bars=4)
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        monkeypatch.setattr(settings, "API_HOST", "127.0.0.1")
        monkeypatch.setattr(settings, "API_PORT", server.server_port)
        service = ChartTechnicalAlerts(market)
        try:
            first = await service.preview(market.info.id, spec.model_copy(update={"seed_start": market.history[0].time}))
            assert first.through == market.history[-1].closeTime
            assert len(requests) == 15 and sum(requests) == 288_000
            market.history.append(market.history[-1].model_copy(
                update={"time": first.through, "closeTime": first.through + 60_000}
            ))
            second = await service.compute(market.info.id, first.spec, after=first.through, end=first.through + 60_000)
            assert second.through == first.through + 60_000
            assert second.sourceBarCount == 3
            assert requests[15:] == [3]
        finally:
            await service.close()
            server.shutdown()
            thread.join(timeout=2)


@pytest.mark.asyncio
async def test_footprint_conditions_freeze_settings_and_run_in_the_owned_worker():
    market = Market()
    market.history = [
        bar.model_copy(
            update={
                "open": bar.close - 1 if i % 2 == 0 else bar.close + 1,
                "high": bar.close + 1,
                "low": bar.close - 1,
                "volume": 20,
            }
        )
        for i, bar in enumerate(market.history)
    ]
    spec = TechnicalSpec(
        kind="footprint",
        timeframe="1m",
        initial_bars=5,
        footprint={"calculation": "aggregated", "ticksPerRow": 100},
        conditions=[{"left": "footprint_delta", "right": "number", "value": 0, "operator": "crosses_above"}],
    )
    service = ChartTechnicalAlerts(market)
    try:
        prepared = await service.preview(market.info.id, spec)
        assert prepared.spec.footprint.ticksPerRow == 100 and not prepared.alerts
        restored = TechnicalSpec.model_validate_json(prepared.spec.model_dump_json())
        result = await service.compute(
            market.info.id, restored, after=market.history[2].closeTime, end=market.history[-1].closeTime
        )
        assert len(result.alerts) == 1 and result.alerts[0].bar_time == market.history[-1].time
        assert result.alerts[0].type == "footprint" and "Delta: 20" in result.alerts[0].message
        assert (
            result.through == market.history[-1].closeTime
            and result.spec.footprint.model_dump() == prepared.spec.footprint.model_dump()
        )
    finally:
        await service.close()


def test_footprint_alert_contract_rejects_mixed_conditions_and_invalid_depth():
    from pydantic import ValidationError

    base = {
        "kind": "footprint",
        "timeframe": "1m",
        "footprint": {"ticksPerRow": 100},
        "conditions": [{"left": "footprint_delta", "right": "number", "value": 0, "operator": "gt"}],
    }
    assert TechnicalSpec.model_validate(base).footprint.calculation == "aggregated"
    for value in [
        {**base, "footprint": None},
        {**base, "kind": "conditions"},
        {**base, "chart": {"type": "heikinashi"}},
        {**base, "footprint": {"ticksPerRow": 100, "maxTicks": 3000001}},
        {**base, "conditions": [{"left": "volume", "right": "number", "value": 0, "operator": "gt"}]},
    ]:
        with pytest.raises(ValidationError):
            TechnicalSpec.model_validate(value)


@pytest.mark.asyncio
async def test_saved_price_chart_runs_in_the_owned_worker_without_merging_equal_time_events():
    market = Market()
    service = ChartTechnicalAlerts(market)
    spec = TechnicalSpec(
        kind="conditions",
        timeframe="1m",
        initial_bars=5,
        chart={"type": "renko", "method": "traditional", "boxSize": 1},
        conditions=[{"left": "close", "right": "number", "value": 0, "operator": "gt"}],
    )
    try:
        prepared = await service.preview(market.info.id, spec)
        assert prepared.spec.chart.type == "renko" and prepared.spec.chart.boxSize == 1
        assert prepared.sourceBarCount == 5 and prepared.barCount > prepared.sourceBarCount
        restored = TechnicalSpec.model_validate_json(prepared.spec.model_dump_json())
        result = await service.compute(
            market.info.id, restored, after=market.history[2].closeTime, end=market.history[-1].closeTime
        )
        assert len(result.alerts) == 4
        assert len({event.id for event in result.alerts}) == 4
        assert len({event.time for event in result.alerts}) == 2
        assert result.through == market.history[-1].closeTime
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_heikin_ashi_chart_flags_and_prices_reach_the_real_alert_worker():
    market = Market()
    service = ChartTechnicalAlerts(market)
    spec = TechnicalSpec(
        kind="pine",
        timeframe="1m",
        initial_bars=5,
        chart={"type": "heikinashi"},
        source='//@version=6\nindicator("HA alert")\nalertcondition(chart.is_heikinashi and open!=close,"HA","T")',
    )
    try:
        result = await service.compute(
            market.info.id, spec, after=market.history[0].time - 1, end=market.history[-1].closeTime
        )
        assert len(result.alerts) == 4 and result.barCount == 5 and result.sourceBarCount == 5
        assert result.spec.chart.model_dump() == {"type": "heikinashi"}
    finally:
        await service.close()


def test_saved_chart_contract_validates_sizes_and_same_time_drawing_anchors():
    from pydantic import ValidationError

    base = {
        "kind": "conditions",
        "timeframe": "1m",
        "conditions": [
            {
                "left": "close",
                "right": "trendline",
                "operator": "gt",
                "time1": 1000,
                "time2": 1000,
                "price1": 100,
                "price2": 102,
                "bar_key1": "brick:0",
                "bar_key2": "brick:1",
            }
        ],
    }
    saved = TechnicalSpec.model_validate({**base, "chart": {"type": "renko", "method": "traditional", "boxSize": 2}})
    assert TechnicalSpec.model_validate_json(saved.model_dump_json()).conditions[0].bar_key2 == "brick:1"
    for chart in [
        None,
        {"type": "heikinashi"},
        {"type": "unknown"},
        {"type": "renko", "boxSize": 0},
        {"type": "renko", "percentage": float("inf")},
    ]:
        with pytest.raises(ValidationError):
            TechnicalSpec.model_validate({**base, "chart": chart})
    normalized = TechnicalSpec.model_validate(
        {**base, "chart": {"type": "range", "method": "atr", "source": "close", "rangeTicks": 12}}
    )
    assert normalized.chart.method == "traditional" and normalized.chart.source == "ohlc"


@pytest.mark.asyncio
async def test_finite_alerts_use_only_warmup_and_unseen_bars_and_bound_the_queue():
    market = Market()
    first = market.history[0]
    market.history = [first.model_copy(update={"time": first.time+i*60000, "closeTime": first.closeTime+i*60000})
                      for i in range(3001)]
    service = ChartTechnicalAlerts(market, slots=asyncio.Semaphore(0), timeout=0.05)
    spec = TechnicalSpec(kind="conditions", timeframe="1m", seed_start=first.time,
                         conditions=[dict(left="sma", period=10, operator="gt", value=90)])
    after, end = market.history[-2].closeTime, market.history[-1].closeTime
    _, rows = await service.history(market.info.id, spec, end, after=after)
    assert len(rows) == 13 and rows[-1].closeTime == end
    complete = market.history
    market.history = complete[-3:]
    with pytest.raises(ValueError, match="足够"):
        await service.history(market.info.id, spec, end, after=after)
    market.history = complete
    spec.conditions[0].left = "ema"
    _, recursive = await service.history(market.info.id, spec, end, after=after)
    assert len(recursive) == 3001
    with pytest.raises(ValueError, match="超时"):
        await service.compute(market.info.id, spec, after=after, end=end)
    assert not service.tasks
    await service.close()


@pytest.mark.asyncio
async def test_technical_preview_runs_the_pinned_engine_and_preserves_its_seed():
    market = Market()
    service = ChartTechnicalAlerts(market)
    try:
        response = Response()
        prepared = await chart_technical_preview(
            TechnicalPreviewRequest(symbol=market.info.id, spec=condition()),
            response,
            SimpleNamespace(technical=service),
        )
        assert prepared.barCount == 5 and prepared.spec.seed_start == market.history[0].time
        assert prepared.through == market.history[-1].closeTime and prepared.alerts == []
        assert prepared.spec.engine.startswith("0.9.34/") and response.headers["Cache-Control"] == "no-store"
        assert not public_route(SimpleNamespace(name="chart_technical_preview"))
        result = await service.compute(
            market.info.id, prepared.spec, after=market.history[2].closeTime, end=market.history[-1].closeTime
        )
        assert len(result.alerts) == 1 and result.alerts[0].time == market.history[3].closeTime
        with pytest.raises(ValueError, match="引擎已改变"):
            await service.compute(market.info.id, prepared.spec.model_copy(update={"engine": "different"}))
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_cancelling_technical_computation_reclaims_its_own_windows_process():
    market = Market()
    service = ChartTechnicalAlerts(market)
    spec = TechnicalSpec(
        kind="pine",
        timeframe="1m",
        initial_bars=5,
        source='//@version=6\nindicator("Slow")\nx=0.0\nfor i=0 to 400000\n    x+=i\nalertcondition(x>0,"T","T")',
    )
    task = asyncio.create_task(service.preview(market.info.id, spec))
    try:
        deadline = time.monotonic() + 10
        while not service.processes and not task.done() and time.monotonic() < deadline:
            await asyncio.sleep(0.005)
        assert service.processes
        process = next(iter(service.processes))
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert process.poll() is not None and not service.processes
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await service.close()


def saved_rule(runtime, *, once=False, cooldown=0, expiry=None, timeframe="1m"):
    repository = ResearchRepository(runtime)
    service = ResearchService(repository)
    market = Market(timeframe)
    spec = TechnicalSpec.model_validate(
        {
            **condition().model_dump(),
            "timeframe": timeframe,
            "symbols": [market.info.id, "binance:spot:OTHERUSDT"],
            "seeds": {
                market.info.id: {"start": market.history[0].time, "through": market.history[2].closeTime},
                "binance:spot:OTHERUSDT": {"start": market.history[0].time, "through": market.history[2].closeTime},
            },
            "engine": "0.9.34/opentrading-27",
        }
    )
    configuration = {"chartSymbolId": market.info.id, "technical": spec.model_dump_json(), "once": once}
    if expiry:
        configuration["expiresAt"] = expiry
    command = ResearchAlertCreateCommand(
        symbol="TEST",
        name="Persisted technical",
        metric="chart_technical",
        operator="gte",
        threshold=1,
        cooldownMinutes=cooldown,
        configuration=configuration,
    )
    return repository, service, service.create_alert(command), spec, market


def evaluation(spec, market, events=None):
    return TechnicalPreview(
        spec=spec,
        symbol=market.info,
        through=market.history[-1].closeTime,
        barCount=5,
        alerts=events
        if events is not None
        else [
            TechnicalAlertEvent(
                id="cross",
                time=market.history[3].closeTime,
                bar_time=market.history[3].time,
                type="alertcondition",
                title="Cross",
                message="close crossed 100",
            )
        ],
    )


def test_technical_commits_are_atomic_per_symbol_deduplicated_and_fenced_against_edits(installed_database_runtime):
    repo, service, rule, spec, market = saved_rule(installed_database_runtime, cooldown=10)
    result = evaluation(spec, market)
    repo.alerts.record_technical_evaluation(
        rule.id, symbol=market.info.id, result=result, expected_version=rule.version
    )
    assert (
        repo.alerts.record_technical_evaluation(
            rule.id, symbol=market.info.id, result=result, expected_version=rule.version
        )
        is None
    )
    repo.alerts.record_technical_evaluation(
        rule.id, symbol="binance:spot:OTHERUSDT", result=result, expected_version=rule.version
    )
    with installed_database_runtime.session_scope() as db:
        events = list(db.scalars(select(ResearchEvent).where(ResearchEvent.kind == "alert_triggered")))
        assert len(events) == 2 and {row.symbol for row in events} == set(spec.symbols)
        state = json.loads(db.get(ResearchAlertRule, rule.id).configuration["technicalState"])
        assert set(state["symbols"]) == set(spec.symbols)
        assert all("technical" not in row.payload and row.payload["sourceEvent"]["title"] == "Cross" for row in events)
    payload = ResearchAlertCreateCommand(
        symbol=rule.symbol,
        name="Edited",
        metric=rule.metric,
        operator=rule.operator,
        threshold=1,
        configuration=rule.configuration,
    )
    edited = service.update_alert(
        rule.id, ResearchAlertUpdateCommand(**payload.model_dump(), expectedVersion=rule.version)
    )
    assert edited.version == 2
    assert (
        repo.alerts.record_technical_evaluation(rule.id, symbol=market.info.id, result=result, expected_version=1)
        is None
    )
    repo.alerts.record_technical_error(rule.id, symbol=market.info.id, message="stale", expected_version=1)
    with installed_database_runtime.session_scope() as db:
        assert not db.get(ResearchAlertRule, rule.id).configuration.get("technicalError")


def test_technical_once_expiry_and_per_symbol_errors(installed_database_runtime):
    repo, _, rule, spec, market = saved_rule(installed_database_runtime, once=True)
    repo.alerts.record_technical_evaluation(
        rule.id, symbol=market.info.id, result=evaluation(spec, market), expected_version=1
    )
    assert (
        repo.alerts.record_technical_evaluation(
            rule.id, symbol=spec.symbols[1], result=evaluation(spec, market), expected_version=1
        )
        is None
    )
    with installed_database_runtime.session_scope() as db:
        assert db.get(ResearchAlertRule, rule.id) is None
        assert len(list(db.scalars(select(ResearchEvent).where(ResearchEvent.kind == "alert_triggered")))) == 1
    _, _, other, spec, market = saved_rule(installed_database_runtime)
    repo.alerts.record_technical_error(other.id, symbol=spec.symbols[1], message="missing bars", expected_version=1)
    repo.alerts.record_technical_evaluation(
        other.id, symbol=spec.symbols[0], result=evaluation(spec, market, []), expected_version=1
    )
    with installed_database_runtime.session_scope() as db:
        assert "missing bars" in db.get(ResearchAlertRule, other.id).configuration["technicalError"]
    from datetime import datetime, timezone, timedelta

    expiry = (datetime.now(timezone.utc) - timedelta(seconds=1)).astimezone(timezone(timedelta(hours=8))).isoformat()
    _, _, expired, _, _ = saved_rule(installed_database_runtime, expiry=expiry)
    assert expired.id not in [row["id"] for row in repo.alerts.list_enabled_alerts()]
    with installed_database_runtime.session_scope() as db:
        assert not db.get(ResearchAlertRule, expired.id).enabled


@pytest.mark.asyncio
async def test_technical_latest_timeout_records_and_recovers_per_rule(monkeypatch):
    from app.services import chart_technical_alert_runtime as alerts
    spec = condition().model_copy(update={"initial_through": 1_800_000_000_000})
    rules = [{"id": "one", "version": 1, "configuration": {"chartSymbolId": "TEST", "technical": spec.model_dump_json()}}]
    errors = []
    monkeypatch.setattr(alerts.settings, "TECHNICAL_ALERT_TIMEOUT_SECONDS", 0.05)

    async def read(*args, **kwargs):
        if not errors:
            await asyncio.Event().wait()
        return SimpleNamespace(bars=[SimpleNamespace(closeTime=spec.initial_through)])

    runtime = alerts.ChartTechnicalAlertRuntime(
        SimpleNamespace(list_enabled_alerts=lambda: rules, record_technical_error=lambda key, **kw: errors.append(kw)),
        SimpleNamespace(market=SimpleNamespace(replay_bars=read)),
    )
    await asyncio.wait_for(runtime.evaluate_once(), timeout=2)
    assert runtime.health()["errors"] == 1 and "超时" in errors[0]["message"]
    await runtime.evaluate_once()
    assert runtime.health()["errors"] == 0


@pytest.mark.asyncio
async def test_mixed_alerts_share_each_due_market_read(monkeypatch):
    from app.services import chart_technical_alert_runtime as alerts

    now = 100.0
    monkeypatch.setattr(alerts, "monotonic", lambda: now)
    rules = []
    for index, timeframe in enumerate(["1h", "1h", "1h", "1s"]):
        spec = condition().model_copy(update={"timeframe": timeframe})
        rules.append({
            "id": str(index),
            "version": 1,
            "configuration": {"chartSymbolId": "TEST", "technical": spec.model_dump_json()},
        })
    calls = []

    async def replay_bars(symbol, timeframe, **kwargs):
        calls.append(timeframe)
        await asyncio.sleep(0)
        return SimpleNamespace(bars=[])

    runtime = alerts.ChartTechnicalAlertRuntime(
        SimpleNamespace(list_enabled_alerts=lambda: rules),
        SimpleNamespace(market=SimpleNamespace(replay_bars=replay_bars)),
    )
    for second, expected in [(0, ["1h", "1s"]), (1, ["1s"]), (9, ["1s"]), (10, ["1h", "1s"])]:
        now = 100.0 + second
        calls.clear()
        await runtime.evaluate_once()
        assert sorted(calls) == expected
    rules[0]["version"] += 1
    now += 1
    calls.clear()
    await runtime.evaluate_once()
    assert sorted(calls) == ["1h", "1s"]


@pytest.mark.asyncio
@pytest.mark.parametrize("timeframe", ["1m", "1s"])
async def test_watchlist_rules_run_without_a_chart_and_do_not_repeat_unchanged_candles(
    installed_database_runtime, timeframe
):
    from app.services.chart_technical_alert_runtime import ChartTechnicalAlertRuntime

    repo, _, rule, spec, market = saved_rule(installed_database_runtime, timeframe=timeframe)
    service = ChartTechnicalAlerts(market)
    runtime = ChartTechnicalAlertRuntime(repo.alerts, service)
    try:
        await runtime.evaluate_once()
        await runtime.evaluate_once()
        assert runtime._poll_interval == (1.0 if timeframe == "1s" else 10.0)
        with installed_database_runtime.session_scope() as db:
            events = list(
                db.scalars(
                    select(ResearchEvent).where(
                        ResearchEvent.entity_id == rule.id, ResearchEvent.kind == "alert_triggered"
                    )
                )
            )
            assert len(events) == 2 and {row.symbol for row in events} == set(spec.symbols)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_disconnecting_preview_cancels_its_computation():
    from fastapi import HTTPException

    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def preview(*_):
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    async def disconnected():
        await started.wait()
        return True

    with pytest.raises(HTTPException) as caught:
        await chart_technical_preview(
            TechnicalPreviewRequest(symbol="TEST", spec=condition()),
            Response(),
            SimpleNamespace(technical=SimpleNamespace(preview=preview)),
            SimpleNamespace(is_disconnected=disconnected),
        )
    assert caught.value.status_code == 499 and cancelled.is_set()
