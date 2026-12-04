"""TPO rules use the owned Node calculation and atomic persisted checkpoints."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse, parse_qs
import json
import pytest
from pydantic import ValidationError
from sqlalchemy import select
from app.contracts.chart_alerts import TechnicalSpec
from app.contracts.chart_workspace import ChartSymbol, ChartBar, ChartBars
from app.contracts.research import ResearchAlertCreateCommand
from app.infra.persistence.research_repository import ResearchRepository
from app.infra.db.schema import ResearchAlertRule, ResearchEvent
from app.services.research_service import ResearchService
from app.services.chart_technical_alerts import ChartTechnicalAlerts
from app.services.chart_technical_alert_runtime import ChartTechnicalAlertRuntime
from config import settings

START = 1_736_121_600_000  # 2025-01-06 UTC
DAY = 86_400_000
STEP = 1_800_000


class TpoMarket:
    def __init__(self):
        self.info = ChartSymbol(
            id="binance:spot:TESTUSDT",
            symbol="TESTUSDT",
            name="TEST",
            exchange="binance",
            market="spot",
            currency="USDT",
            timezone="Etc/UTC",
            session="24x7",
            timeframes=["30m"],
            metadata={"mintick": 1},
        )
        self.source = [
            ChartBar(
                time=START + i * STEP,
                closeTime=START + (i + 1) * STEP,
                open=200 if 48 <= i < 96 else 100,
                high=201 if 48 <= i < 96 else 101,
                low=200 if 48 <= i < 96 else 100,
                close=201 if 48 <= i < 96 else 101,
                volume=1,
                closed=True,
            )
            for i in range(144)
        ]
        self.history = self.source[:50]
        self.requests = []

    async def resolve(self, _):
        return self.info

    def page(self, timeframe, limit, start, end, *, source=False):
        bars = [
            bar
            for bar in (self.source if source else self.history)
            if (start is None or bar.time >= start) and bar.closeTime <= end
        ]
        return ChartBars(
            symbol=self.info,
            timeframe=timeframe,
            source="fixture",
            bars=bars[:limit] if start is not None else bars[-limit:],
        )

    async def replay_bars(self, _, timeframe, limit, start, end):
        self.requests.append({"start": start, "end": end, "limit": limit})
        return self.page(timeframe, limit, start, end)


@contextmanager
def source_server(market):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            query = parse_qs(urlparse(self.path).query)
            data = market.page(
                query["timeframe"][0],
                int(query.get("limit", ["1000"])[0]),
                int(query["start"][0]) if "start" in query else None,
                int(query["end"][0]),
                source=True,
            )
            payload = data.model_dump_json().encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_port
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_tpo_contract_rejects_disabled_extensions_mixed_sources_bad_sessions_and_checkpoints():
    base = {"kind": "tpo", "timeframe": "30m", "tpo": {"ticksPerRow": 1}}
    saved = TechnicalSpec.model_validate(base)
    assert saved.tpo.extendPoc == "untilTouch" and not saved.conditions
    invalid = [
        {**base, "tpo": None},
        {**base, "chart": {"type": "heikinashi"}},
        {**base, "source": 'indicator("x")'},
        {**base, "conditions": [{"left": "close", "operator": "gt", "value": 1}]},
        {**base, "kind": "conditions"},
    ]
    for update in [
        {"ticksPerRow": 0},
        {"timezone": "not-a-zone"},
        {"level": "Vah"},
        {"periodUnit": "w", "session": "regular"},
        {"sessions": [{"start": 1440, "end": 1}]},
    ]:
        invalid.append({**base, "tpo": {**base["tpo"], **update}})
    for value in invalid:
        with pytest.raises(ValidationError):
            TechnicalSpec.model_validate(value)


@pytest.mark.asyncio
async def test_tpo_owned_worker_restarts_from_committed_levels_and_does_not_advance_on_missing_sources(
    installed_database_runtime, monkeypatch
):
    market = TpoMarket()
    all_source = list(market.source)
    spec = TechnicalSpec(kind="tpo", timeframe="30m", initial_bars=2, tpo={"ticksPerRow": 1})
    repository = ResearchRepository(installed_database_runtime)
    research = ResearchService(repository)
    with source_server(market) as port:
        monkeypatch.setattr(settings, "API_HOST", "127.0.0.1")
        monkeypatch.setattr(settings, "API_PORT", port)
        service = ChartTechnicalAlerts(market)
        try:
            prepared = await service.compute(market.info.id, spec, end=market.history[-1].closeTime, adopt=True)
            assert prepared.spec.engine == "TPO/opentrading-1" and not prepared.alerts
            assert len(prepared.checkpoint.levels) == 1 and prepared.checkpoint.levels[0].price == 100.5
            seed = {
                "start": prepared.spec.seed_start,
                "through": prepared.through,
                "checkpoint": prepared.checkpoint.model_dump(exclude_none=True),
            }
            armed = TechnicalSpec.model_validate(
                {
                    **prepared.spec.model_dump(exclude_none=True),
                    "symbols": [market.info.id],
                    "seeds": {market.info.id: seed},
                }
            )
            roundtrip = TechnicalSpec.model_validate_json(armed.model_dump_json())
            assert roundtrip.seeds[market.info.id].checkpoint.levels[0].start == START + DAY
            rule = research.create_alert(
                ResearchAlertCreateCommand(
                    symbol="TEST",
                    name="TPO",
                    metric="chart_technical",
                    operator="gte",
                    threshold=1,
                    cooldownMinutes=0,
                    configuration={
                        "chartSymbolId": market.info.id,
                        "once": False,
                        "technical": armed.model_dump_json(),
                    },
                )
            )
            market.source = all_source[48:]
            market.history = all_source[:97]
            market.requests.clear()
            runtime = ChartTechnicalAlertRuntime(repository.alerts, service)
            await runtime.evaluate_once()
            await runtime.evaluate_once()
            with installed_database_runtime.session_scope() as db:
                row = db.get(ResearchAlertRule, rule.id)
                assert not row.configuration.get("technicalError"), row.configuration.get("technicalError")
                state = json.loads(row.configuration["technicalState"])["symbols"][market.info.id]
                assert state["through"] == all_source[96].closeTime
                assert [level["price"] for level in state["checkpoint"]["levels"]] == [200.5]
                events = list(
                    db.scalars(
                        select(ResearchEvent).where(
                            ResearchEvent.entity_id == rule.id, ResearchEvent.kind == "alert_triggered"
                        )
                    )
                )
                assert len(events) == 1 and events[0].payload["sourceEvent"]["price"] == 100.5
            assert any(request["start"] == all_source[49].time for request in market.requests)
        finally:
            await service.close()
        # A fresh evaluator must use the committed checkpoint, not the initial
        # seed whose consumed 100.5 level would otherwise be resurrected.
        service = ChartTechnicalAlerts(market)
        try:
            market.history = all_source[:98]
            runtime = ChartTechnicalAlertRuntime(repository.alerts, service)
            await runtime.evaluate_once()
            with installed_database_runtime.session_scope() as db:
                state = json.loads(db.get(ResearchAlertRule, rule.id).configuration["technicalState"])["symbols"][
                    market.info.id
                ]
                assert state["through"] == all_source[97].closeTime
                assert (
                    len(
                        list(
                            db.scalars(
                                select(ResearchEvent).where(
                                    ResearchEvent.entity_id == rule.id, ResearchEvent.kind == "alert_triggered"
                                )
                            )
                        )
                    )
                    == 1
                )
            market.history = all_source[:99]
            market.source = [bar for bar in all_source[48:] if bar.time != all_source[97].time]
            await runtime.evaluate_once()
            with installed_database_runtime.session_scope() as db:
                row = db.get(ResearchAlertRule, rule.id)
                assert "未推进警报进度" in row.configuration["technicalError"]
                assert (
                    json.loads(row.configuration["technicalState"])["symbols"][market.info.id]["through"]
                    == all_source[97].closeTime
                )
            market.source = all_source[48:]
            await runtime.evaluate_once()
            with installed_database_runtime.session_scope() as db:
                row = db.get(ResearchAlertRule, rule.id)
                assert not row.configuration["technicalError"]
                assert (
                    json.loads(row.configuration["technicalState"])["symbols"][market.info.id]["through"]
                    == all_source[98].closeTime
                )
        finally:
            await service.close()
