import base64
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import http_ece
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pywebpush import WebPushException

from app.contracts.web_push import PushDeviceWrite
from app.domain.chart_workspace import WorkspaceConflict
from app.infra.persistence.web_push_repository import WebPushRepository, PushDeviceNotFound
from app.services.web_push_runtime import WebPushRuntime
from app.routers.chart_workspace import router, services
from app.public_site import public_route
from app.contracts.chart_alerts import TechnicalSpec, TechnicalPreview, TechnicalAlertEvent
from app.contracts.chart_workspace import ChartSymbol


def fixture_body():
    key = ec.generate_private_key(ec.SECP256R1())

    def encode(value):
        return base64.urlsafe_b64encode(value).rstrip(b"=").decode()

    auth = b"0123456789abcdef"
    public = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    body = PushDeviceWrite(
        expectedRevision=0,
        subscription={
            "endpoint": "https://fcm.googleapis.com/fcm/send/fixture",
            "keys": {"p256dh": encode(public), "auth": encode(auth)},
        },
        rules=[
            {
                "id": "client-rule",
                "version": 1,
                "symbol": "binance:spot:BTCUSDT",
                "name": "BTC 100",
                "operator": "crosses_above",
                "threshold": 100,
                "initialPrice": 90,
                "once": True,
                "cooldownMinutes": 1,
            }
        ],
    )
    return body, key, auth


def trigger(repository):
    rule = repository.list_enabled_alerts()[0]
    at = datetime.now(timezone.utc).replace(tzinfo=None)
    repository.record_alert_evaluation(rule["id"], value=105, evaluated_at=at, expected_version=rule["version"])
    return at


@pytest.mark.asyncio
async def test_background_alert_reservations_survive_full_chart_capacity(tmp_path, monkeypatch):
    import asyncio
    from config import settings
    from app.services.chart_workspace_market import ChartWorkspaceMarket
    from app.services.chart_price_alert_runtime import ChartPriceAlertRuntime

    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    monkeypatch.setattr(settings, "WEB_PUSH_MAX_SYMBOLS", 128)
    market = ChartWorkspaceMarket(None, None)
    async def pump(*args):
        await asyncio.Future()
    market._pump = pump
    repo = WebPushRepository(tmp_path)
    body, _, _ = fixture_body()
    repo.save("device-a", "a"*64, body)
    runtime = ChartPriceAlertRuntime(repo, market)
    try:
        for i in range(32):
            market.subscribe(str(i), "1m", asyncio.Queue())
        with pytest.raises(ValueError):
            market.subscribe("overflow", "1m", asyncio.Queue())
        await runtime.refresh()
        await asyncio.sleep(0)
        symbol = body.rules[0].symbol
        assert (symbol, "1m") in market.channels
        for i in range(127):
            market.subscribe_alert("monitor"+str(i), "1m", asyncio.Queue())
        with pytest.raises(ValueError):
            market.subscribe_alert("no-room", "1m", asyncio.Queue())
        await runtime._feed_error(symbol, "offline")
        assert "offline" in repo.state("device-a","a"*64).rules[0].technicalErrors
        await runtime._feed_error(symbol, "")
        assert repo.state("device-a","a"*64).rules[0].technicalErrors == "{}"
    finally:
        await runtime.shutdown()
        await market.close()


def test_expired_price_push_rule_never_queues_a_notification(tmp_path):
    import time

    repo = WebPushRepository(tmp_path)
    body, _, _ = fixture_body()
    body.rules[0].expiresAt = int(time.time() * 1000) - 1
    repo.save("expiry-device", "a" * 64, body)
    assert repo.list_enabled_alerts() == []


def test_device_rules_outbox_and_one_shot_tombstones_survive_restart_and_reject_stale_updates(tmp_path):
    repo = WebPushRepository(tmp_path)
    body, _, _ = fixture_body()
    state = repo.save("device-a", "a" * 64, body)
    assert state.revision == 1 and state.rules[0].enabled
    at = trigger(repo)
    repo = WebPushRepository(tmp_path)
    state = repo.state("device-a", "a" * 64)
    assert not state.rules[0].enabled and len(state.events) == 1
    event = state.events[0]
    assert event.ruleId == "client-rule" and event.price == 105 and event.once
    body.expectedRevision = state.revision
    saved = repo.save("device-a", "a" * 64, body)
    assert not saved.rules[0].enabled and saved.events[0].id == event.id
    with pytest.raises(WorkspaceConflict):
        repo.save("device-a", "a" * 64, body)
    with pytest.raises(PushDeviceNotFound):
        repo.state("device-a", "b" * 64)
    body.expectedRevision = saved.revision
    body.acknowledged = [event.id]
    assert not repo.save("device-a", "a" * 64, body).events
    body.expectedRevision += 1
    body.rules[0].version = 2
    assert repo.save("device-a", "a" * 64, body).rules[0].enabled
    repo.remove("device-a", "a" * 64)
    assert not repo.list_enabled_alerts() and not repo.pending(int(at.timestamp() * 1000) + 1)


@pytest.mark.asyncio
async def test_push_retry_and_expired_subscription_are_durable_without_repeating_success(tmp_path, monkeypatch):
    sent = []

    def sender(row):
        sent.append(row["id"])
        if len(sent) == 1:
            raise RuntimeError("temporary network failure")

    runtime = WebPushRuntime(tmp_path, None, subject="mailto:push@example.invalid", sender=sender)
    body, _, _ = fixture_body()
    runtime.repository.save("device", "a" * 64, body)
    trigger(runtime.repository)
    import app.services.web_push_runtime as module

    clock = [datetime.now(timezone.utc).timestamp()]
    monkeypatch.setattr(module.time, "time", lambda: clock[0])
    await runtime.deliver_once()
    assert len(sent) == 1
    await runtime.deliver_once()
    assert len(sent) == 1
    clock[0] += 6
    await runtime.deliver_once()
    assert len(sent) == 2 and sent[0] == sent[1]
    await runtime.deliver_once()
    assert len(sent) == 2
    body.expectedRevision = 1
    body.rules[0].version = 2
    runtime.repository.save("device", "a" * 64, body)
    trigger(runtime.repository)
    runtime.sender = lambda row: (_ for _ in ()).throw(
        WebPushException("gone", response=SimpleNamespace(status_code=410))
    )
    await runtime.deliver_once()
    assert not runtime.repository.state("device", "a" * 64).enabled
    assert not runtime.repository.list_enabled_alerts()
    await runtime.close()


def test_web_push_payload_is_really_encrypted_and_vapid_signed_without_sending_to_a_push_service(tmp_path, monkeypatch):
    runtime = WebPushRuntime(tmp_path, None, subject="mailto:push@example.invalid")
    body, key, auth = fixture_body()
    runtime.options()
    runtime.repository.save("device", "a" * 64, body)
    at = trigger(runtime.repository)
    row = runtime.repository.pending(int(at.timestamp() * 1000) + 1)[0]
    sent = []

    def post(url, **kwargs):
        sent.append((url, kwargs))
        return SimpleNamespace(status_code=201, text="", headers={})

    import requests

    monkeypatch.setattr(requests, "post", post)
    monkeypatch.setattr(requests.sessions.Session, "post", lambda self, url, **kwargs: post(url, **kwargs))
    runtime._send(row)
    assert len(sent) == 1
    encoded = sent[0][1]
    assert encoded["headers"]["authorization"].lower().startswith("vapid ")
    assert encoded["headers"]["content-encoding"] == "aes128gcm"
    plain = http_ece.decrypt(encoded["data"], private_key=key, auth_secret=auth, version="aes128gcm")
    assert json.loads(plain)["id"] == row["id"] and json.loads(plain)["price"] == 105
    assert len(runtime.options().publicKey) == 87
    long = {
        **json.loads(row["event"]),
        "kind": "technical",
        "body": "中文脚本信号" * 2000,
        "sourceEvent": {"id": "signal", "message": "x" * 10000},
    }
    runtime._send({**row, "event": json.dumps(long, ensure_ascii=False)})
    plain = http_ece.decrypt(sent[-1][1]["data"], private_key=key, auth_secret=auth, version="aes128gcm")
    assert len(plain) < 3000 and "sourceEvent" not in json.loads(plain)
    assert json.loads(plain)["body"].endswith("…")


def test_push_http_routes_scope_each_device_and_disable_all_its_server_rules(tmp_path):
    body, _, _ = fixture_body()
    runtime = WebPushRuntime(tmp_path, None, subject="mailto:push@example.invalid")

    class Market:
        async def resolve(self, symbol):
            return symbol

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(push=runtime, market=Market())
    device = "01234567-1234-1234-1234-012345678901"
    path = "/chart-workspace/push/devices/" + device
    with TestClient(app) as client:
        options = client.get("/chart-workspace/push/options")
        assert options.status_code == 200
        assert client.put(path, json=body.model_dump()).status_code == 401
        headers = {"Authorization": "Bearer " + "a" * 64}
        result = client.put(path, headers=headers, json=body.model_dump())
        assert result.status_code == 200, result.text
        assert result.headers["cache-control"] == "no-store"
        assert client.get(path, headers={"Authorization": "Bearer " + "b" * 64}).status_code == 404
        assert client.put(path, headers=headers, json=body.model_dump()).status_code == 409
        assert client.delete(path, headers=headers).status_code == 204
        assert client.get(path, headers=headers).status_code == 404
        bad = body.model_dump()
        bad["subscription"]["endpoint"] = "https://127.0.0.1/private"
        assert client.put(path, headers=headers, json=bad).status_code == 422
    assert all(
        public_route(SimpleNamespace(name=name))
        for name in ["chart_push_options", "chart_push_state", "chart_push_save", "chart_push_remove"]
    )


def technical_body(*, once=False, symbols=None):
    import time

    start = int(time.time() * 1000) // 60000 * 60000 - 3600000
    symbols = symbols or ["binance:spot:TESTUSDT"]
    spec = TechnicalSpec(
        kind="conditions",
        timeframe="1m",
        engine="0.9.34/opentrading-25",
        symbols=symbols,
        seeds={symbol: {"start": start, "through": start + 180000} for symbol in symbols},
        conditions=[{"left": "close", "operator": "crosses_above", "right": "number", "value": 100}],
    )
    body, _, _ = fixture_body()
    value = {
        **body.model_dump(),
        "rules": [
            {
                "kind": "technical",
                "id": "technical",
                "version": 1,
                "symbol": symbols[0],
                "name": "Saved conditions",
                "technical": spec.model_dump_json(),
                "once": once,
                "cooldownMinutes": 1,
            }
        ],
    }
    return PushDeviceWrite.model_validate(value), spec, start


def technical_result(spec, symbol, start, through, events):
    info = ChartSymbol(
        id=symbol, symbol="TESTUSDT", name="TEST", exchange="binance", market="spot", currency="USDT", timeframes=["1m"]
    )
    return TechnicalPreview(
        spec=spec.model_copy(update={"seed_start": start}),
        symbol=info,
        through=through,
        barCount=5,
        alerts=[
            TechnicalAlertEvent(
                id=identity,
                time=at,
                bar_time=at - 60000,
                type="condition",
                title="Cross",
                message="Saved signal",
                price=102,
            )
            for identity, at in events
        ],
    )


def test_technical_push_progress_errors_cooldown_and_pause_are_atomic_and_survive_restart(tmp_path):
    symbols = ["binance:spot:TESTUSDT", "binance:spot:OTHERUSDT"]
    body, spec, start = technical_body(symbols=symbols)
    repo = WebPushRepository(tmp_path)
    repo.save("device", "a" * 64, body)
    saved = repo.list_enabled_alerts()[0]
    identity = saved["id"]
    repo.record_technical_error(identity, symbol=symbols[0], message="Source missing", expected_version=1)
    assert "Source missing" in repo.state("device", "a" * 64).rules[0].technicalErrors
    result = technical_result(
        spec,
        symbols[0],
        start,
        start + 360000,
        [("a", start + 240000), ("cooldown", start + 240001), ("b", start + 300000)],
    )
    repo.record_technical_evaluation(identity, symbol=symbols[0], result=result, expected_version=1)
    repo = WebPushRepository(tmp_path)
    state = repo.state("device", "a" * 64)
    assert len(state.events) == 2 and all(event.kind == "technical" for event in state.events)
    assert state.events[0].sourceEvent["id"] in {"a", "b"} and state.rules[0].technicalErrors == "{}"
    cursor = json.loads(state.rules[0].technicalState)["symbols"][symbols[0]]
    assert cursor["through"] == result.through
    assert repo.record_technical_evaluation(identity, symbol=symbols[0], result=result, expected_version=1) is None
    body.expectedRevision = state.revision
    repo.save("device", "a" * 64, body)
    assert json.loads(repo.state("device", "a" * 64).rules[0].technicalState)["symbols"][symbols[0]] == cursor
    stopped = repo.pause("device", "a" * 64)
    late = technical_result(spec, symbols[0], start, start + 420000, [("late", start + 420000)])
    assert repo.record_technical_evaluation(identity, symbol=symbols[0], result=late, expected_version=1) is None
    assert not stopped.enabled and not repo.list_enabled_alerts()
    assert json.loads(stopped.rules[0].technicalState)["symbols"][symbols[0]] == cursor


def test_technical_push_once_is_global_to_its_watchlist_and_an_old_version_cannot_rearm_it(tmp_path):
    symbols = ["binance:spot:TESTUSDT", "binance:spot:OTHERUSDT"]
    body, spec, start = technical_body(once=True, symbols=symbols)
    repo = WebPushRepository(tmp_path)
    state = repo.save("device", "a" * 64, body)
    identity = repo.list_enabled_alerts()[0]["id"]
    for symbol in symbols:
        repo.record_technical_evaluation(
            identity,
            symbol=symbol,
            result=technical_result(spec, symbol, start, start + 300000, [(symbol, start + 240000)]),
            expected_version=1,
        )
    state = repo.state("device", "a" * 64)
    assert len(state.events) == 1 and not state.rules[0].enabled
    body.expectedRevision = state.revision
    state = repo.save("device", "a" * 64, body)
    assert not state.rules[0].enabled
    body.expectedRevision = state.revision
    body.rules[0].version = 2
    repo.save("device", "a" * 64, body)
    assert (
        repo.record_technical_evaluation(
            identity,
            symbol=symbols[0],
            result=technical_result(spec, symbols[0], start, start + 360000, [("stale", start + 360000)]),
            expected_version=1,
        )
        is None
    )
    assert len(repo.state("device", "a" * 64).events) == 1


def test_technical_push_validates_all_watchlist_targets_and_rejects_invalid_handoff(tmp_path):
    body, spec, start = technical_body(symbols=["binance:spot:TESTUSDT", "binance:spot:OTHERUSDT"])
    repo = WebPushRepository(tmp_path)
    with pytest.raises(ValueError, match="容量"):
        repo.save("device", "a" * 64, body, max_symbols=1)
    assert repo.list_enabled_alerts() == []
    body.rules[0].technicalState = json.dumps(
        {"version": 1, "symbols": {"not-in-snapshot": {"through": start + 240000}}}
    )
    with pytest.raises(ValueError, match="范围外"):
        repo.save("device", "a" * 64, body)
    body.rules[0].technicalState = json.dumps(
        {"version": 1, "symbols": {spec.symbols[0]: {"seed_start": start, "through": 9e15}}}
    )
    with pytest.raises(ValueError, match="检查进度"):
        repo.save("device", "a" * 64, body)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["conditions", "pine", "strategy", "footprint"])
async def test_closed_page_technical_monitor_uses_the_real_saved_engine_and_never_replays_a_signal(tmp_path, kind):
    from test.test_chart_technical_alerts import Market
    from app.services.chart_technical_alerts import ChartTechnicalAlerts

    market = Market()
    all_bars = [bar.model_copy(update={"volume": 20}) for bar in market.history]
    market.history = all_bars[:3]
    evaluator = ChartTechnicalAlerts(market)
    runtime = WebPushRuntime(tmp_path, market, subject="mailto:push@example.invalid", technical=evaluator)
    values = {"kind": kind, "timeframe": "1m", "initial_bars": 3}
    if kind == "conditions":
        values["conditions"] = [{"left": "close", "operator": "crosses_above", "right": "number", "value": 100}]
    elif kind == "pine":
        values["source"] = (
            '//@version=6\nindicator("Background")\nalertcondition(ta.crossover(close,100),"Cross","Saved script")'
        )
    elif kind == "strategy":
        values["source"] = (
            '//@version=6\nstrategy("Background")\nif bar_index==3\n    strategy.entry("L",strategy.long,qty=1)'
        )
    else:
        values.update(
            footprint={"ticksPerRow": 100},
            conditions=[{"left": "footprint_total_volume", "operator": "gt", "right": "number", "value": 0}],
        )
    try:
        prepared = await evaluator.compute(
            market.info.id, TechnicalSpec.model_validate(values), end=market.history[-1].closeTime, adopt=True
        )
        body, _, _ = technical_body()
        body.rules[0].technical = prepared.spec.model_dump_json()
        body.rules[0].cooldownMinutes = 0
        runtime.repository.save("device", "a" * 64, body)
        market.history = all_bars
        await runtime.technical.evaluate_once()
        state = runtime.repository.state("device", "a" * 64)
        assert state.rules[0].technicalErrors == "{}", state.rules[0].technicalErrors
        assert state.events and all(event.kind == "technical" and event.technicalType == kind for event in state.events)
        assert json.loads(state.rules[0].technicalState)["symbols"][market.info.id]["through"] == all_bars[-1].closeTime
        count = len(state.events)
        await runtime.technical.evaluate_once()
        assert len(runtime.repository.state("device", "a" * 64).events) == count
    finally:
        await runtime.close()
        await evaluator.close()


def test_push_public_request_limit_accepts_large_technical_snapshots_without_changing_other_routes():
    from app.public_site import PublicRequestMiddleware
    import asyncio

    async def probe(path, length):
        messages = []
        called = []

        async def endpoint(scope, receive, send):
            called.append(True)
            await send({"type": "http.response.start", "status": 204, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        async def receive():
            return {"type": "http.request", "body": b"x" * length, "more_body": False}

        await PublicRequestMiddleware(endpoint)(
            {"type": "http", "method": "PUT", "path": path, "headers": []},
            receive,
            lambda value: messages.append(value) or asyncio.sleep(0),
        )
        return called, messages[0]["status"]

    device = "/api/v1/chart-workspace/push/devices/01234567-1234-1234-1234-012345678901"
    assert asyncio.run(probe(device, 100000)) == ([True], 204)
    assert asyncio.run(probe(device, 8 * 1024 * 1024 + 1)) == ([], 413)
    assert asyncio.run(probe("/api/v1/unrelated", 100000)) == ([], 413)
    assert public_route(SimpleNamespace(name="chart_push_pause"))


@pytest.mark.asyncio
async def test_background_tpo_push_resumes_saved_levels_after_restart_without_recreating_consumed_signals(
    tmp_path, monkeypatch
):
    from test.test_chart_tpo_alerts import TpoMarket, source_server
    from app.services.chart_technical_alerts import ChartTechnicalAlerts
    from config import settings

    market = TpoMarket()
    all_source = list(market.source)
    with source_server(market) as port:
        monkeypatch.setattr(settings, "API_HOST", "127.0.0.1")
        monkeypatch.setattr(settings, "API_PORT", port)
        evaluator = ChartTechnicalAlerts(market)
        runtime = WebPushRuntime(tmp_path, market, subject="mailto:push@example.invalid", technical=evaluator)
        try:
            prepared = await evaluator.compute(
                market.info.id,
                TechnicalSpec(kind="tpo", timeframe="30m", initial_bars=2, tpo={"ticksPerRow": 1}),
                end=market.history[-1].closeTime,
                adopt=True,
            )
            spec = TechnicalSpec.model_validate(
                {
                    **prepared.spec.model_dump(),
                    "symbols": [market.info.id],
                    "seeds": {
                        market.info.id: {
                            "start": prepared.spec.seed_start,
                            "through": prepared.through,
                            "checkpoint": prepared.checkpoint.model_dump(),
                        }
                    },
                }
            )
            # Validate the same full JSON snapshot that the browser uploads.
            spec = TechnicalSpec.model_validate_json(spec.model_dump_json())
            body, _, _ = technical_body()
            body.rules[0].technical = spec.model_dump_json()
            body.rules[0].cooldownMinutes = 0
            runtime.repository.save("device", "a" * 64, body)
            market.source = all_source[48:]
            market.history = all_source[:97]
            await runtime.technical.evaluate_once()
            state = runtime.repository.state("device", "a" * 64)
            assert state.rules[0].technicalErrors == "{}", state.rules[0].technicalErrors
            assert len(state.events) == 1 and state.events[0].sourceEvent["price"] == 100.5
            checkpoint = json.loads(state.rules[0].technicalState)["symbols"][market.info.id]["checkpoint"]
            assert [level["price"] for level in checkpoint["levels"]] == [200.5]
            await runtime.close()
            runtime = WebPushRuntime(tmp_path, market, subject="mailto:push@example.invalid", technical=evaluator)
            market.history = all_source[:98]
            await runtime.technical.evaluate_once()
            again = runtime.repository.state("device", "a" * 64)
            assert (
                len(again.events) == 1
                and json.loads(again.rules[0].technicalState)["symbols"][market.info.id]["through"]
                == all_source[97].closeTime
            )
        finally:
            await runtime.close()
            await evaluator.close()


def test_technical_push_http_accepts_saved_script_snapshots_checks_all_targets_and_returns_the_paused_cursor(tmp_path):
    from app.public_site import PublicRequestMiddleware

    body, spec, start = technical_body(symbols=["binance:spot:TESTUSDT", "binance:spot:OTHERUSDT"])
    spec = TechnicalSpec.model_validate(
        {
            **spec.model_dump(),
            "kind": "pine",
            "conditions": [],
            "source": '//@version=6\nindicator("Saved")\n// ' + ("source " * 12000),
        }
    )
    body.rules[0].technical = spec.model_dump_json()
    seen = []

    class Market:
        async def resolve(self, symbol):
            seen.append(symbol)
            return ChartSymbol(
                id=symbol,
                symbol="TEST",
                name="TEST",
                exchange="binance",
                market="spot",
                currency="USDT",
                timeframes=["1m"],
            )

    market = Market()
    runtime = WebPushRuntime(
        tmp_path, market, subject="mailto:push@example.invalid", technical=SimpleNamespace(market=market)
    )
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.add_middleware(PublicRequestMiddleware)
    app.dependency_overrides[services] = lambda: SimpleNamespace(push=runtime, market=market)
    path = "/api/v1/chart-workspace/push/devices/01234567-1234-1234-1234-012345678901"
    headers = {"Authorization": "Bearer " + "a" * 64}
    with TestClient(app) as client:
        result = client.put(path, headers=headers, json=body.model_dump())
        assert result.status_code == 200, result.text
        assert set(seen) == set(spec.symbols) and len(body.model_dump_json()) > 65536
        body.expectedRevision = result.json()["revision"]
        body.rules[0].version = 2
        body.rules[0].technical = spec.model_copy(update={"timeframe": "7s"}).model_dump_json()
        assert client.put(path, headers=headers, json=body.model_dump()).status_code == 422
        assert runtime.repository.state(path.rsplit("/", 1)[1], "a" * 64).rules[0].version == 1
        stopped = client.post(path + "/pause", headers=headers)
        assert (
            stopped.status_code == 200
            and not stopped.json()["enabled"]
            and stopped.headers["cache-control"] == "no-store"
        )
        assert (
            json.loads(stopped.json()["rules"][0]["technicalState"])["symbols"][spec.symbols[0]]["through"]
            == start + 180000
        )
        assert client.post(path + "/pause", headers={"Authorization": "Bearer " + "b" * 64}).status_code == 404
        assert not runtime.repository.list_enabled_alerts()


def test_technical_progress_is_independent_of_symbol_commit_order(tmp_path, installed_database_runtime):
    from pathlib import Path
    from sqlalchemy import select
    from app.infra.db.schema import ResearchEvent
    from test.test_chart_technical_alerts import saved_rule

    local, _, rule, spec, market = saved_rule(installed_database_runtime, cooldown=1)
    local_start = market.history[0].time
    body, push_spec, start = technical_body(symbols=spec.symbols)
    push = WebPushRepository(tmp_path)
    push.save("device", "a" * 64, body)
    identity = push.list_enabled_alerts()[0]["id"]
    expected = []
    for case in json.loads((Path(__file__).parent / "fixtures/technical_progress.json").read_text()):
        symbol = spec.symbols[case["symbol"]]

        def batch(config, origin):
            return technical_result(config, symbol, origin, origin + case["through"],
                                    [(str(t), origin + t) for t in case["events"]])

        saved = local.alerts.record_technical_evaluation(
            rule.id, symbol=symbol, result=batch(spec, local_start), expected_version=rule.version)
        remote = push.record_technical_evaluation(
            identity, symbol=symbol, result=batch(push_spec, start), expected_version=1)
        expected.extend(case["accepted"])
        if saved is not None:
            assert int(saved["lastTriggeredAt"].replace(tzinfo=timezone.utc).timestamp() * 1000) == local_start + case["latest"]
            assert int(saved["lastEvaluatedAt"].replace(tzinfo=timezone.utc).timestamp() * 1000) == local_start + case["latest"]
        assert (saved is None) == (remote is None)
        state = push.state("device", "a" * 64)
        assert state.rules[0].lastTriggeredAt == start + case["latest"]
        assert sorted(e.time - start for e in state.events) == sorted(expected)
        with installed_database_runtime.session_scope() as db:
            events = db.scalars(select(ResearchEvent).where(
                ResearchEvent.entity_id == rule.id, ResearchEvent.kind == "alert_triggered"
            ))
            assert sorted(e.payload["sourceEvent"]["time"] - local_start for e in events) == sorted(expected)
