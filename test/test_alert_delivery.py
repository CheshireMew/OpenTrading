import asyncio
import hashlib
import hmac
import json
import re
import socketserver
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from app.domain.alert_delivery import AlertWebhook, webhook_message, email_address
from app.domain.web_push import PushDeviceWrite
from app.infra.notifications.alert_delivery import AlertMailClient, AlertWebhookClient, DeliveryFailure
from app.infra.persistence.web_push_repository import WebPushRepository, PushDeviceNotFound
from app.services.web_push_runtime import WebPushRuntime
from test.test_web_push import fixture_body, trigger


def body_for_remote(*, email=True, webhook=True):
    body, _, _ = fixture_body()
    value = body.model_dump()
    value["subscription"] = None
    value["rules"][0].update(
        push=False,
        remote={
            **({"email": "reader@example.test"} if email else {}),
            **(
                {"webhook": {"url": "http://127.0.0.1/alerts", "message": '{"id":"{{event_id}}","price":{{close}}}'}}
                if webhook
                else {}
            ),
        },
    )
    return PushDeviceWrite.model_validate(value)


class Mail:
    ready = True

    def __init__(self):
        self.sent = []

    def send(self, *args):
        self.sent.append(args)


def test_webhook_json_templates_keep_numbers_escape_strings_and_reject_unknown_variables():
    event = {
        "id": "signal",
        "ruleId": "rule",
        "title": "警报",
        "body": '消息 "quoted"\n新行',
        "symbol": "yahoo:stock:AAPL",
        "time": 1000,
        "createdAt": 2000,
        "price": 102.5,
    }
    settings = AlertWebhook(
        url="https://example.test/hook", message='{"ticker":"{{ticker}}","value":{{close}},"text":"{{message}}"}'
    )
    body, kind = webhook_message(settings, event, {"ticker": "AAPL", "exchange": "NASDAQ"})
    assert kind == "application/json" and json.loads(body) == {"ticker": "AAPL", "value": 102.5, "text": event["body"]}
    text, kind = webhook_message(settings.model_copy(update={"message": "{{ticker}} price {{close}}"}), event)
    assert text == "AAPL price 102.5" and kind == "text/plain"
    with pytest.raises(ValueError, match="未支持"):
        webhook_message(settings.model_copy(update={"message": "{{unknown}}"}), event)
    with pytest.raises(ValueError, match="未支持"):
        AlertWebhook(url="https://example.test/hook", message="{{unsupported-key}}")
    for value in ["bad-address", "a\r\nBcc:bad@example.test", "a@@example.test"]:
        with pytest.raises(ValueError):
            email_address(value)
    assert email_address("reader@example.test") == "reader@example.test"


@contextmanager
def http_receiver(status=200):
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append((dict(self.headers), self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(status)
            self.end_headers()

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield "http://127.0.0.1:" + str(server.server_port) + "/hook", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_real_webhook_post_preserves_identity_signature_and_does_not_follow_redirects():
    event = {
        "id": "signal",
        "ruleId": "rule",
        "title": "中文警报",
        "body": "消息",
        "symbol": "binance:spot:BTCUSDT",
        "time": 1000,
        "price": 102,
    }
    with http_receiver() as (url, received):
        client = AlertWebhookClient()
        client.send({"url": url, "secret": "unit-secret", "headers": {"Authorization": "Bearer unit-test"}}, event)
        headers, body = received[0]
        assert headers["idempotency-key"] == "signal" and headers["authorization"] == "Bearer unit-test"
        assert (
            headers["x-opentrading-signature"] == "sha256=" + hmac.new(b"unit-secret", body, hashlib.sha256).hexdigest()
        )
        assert json.loads(body)["price"] == 102
    with http_receiver(302) as (url, received):
        with pytest.raises(DeliveryFailure) as error:
            AlertWebhookClient().send({"url": url}, event)
        assert not error.value.retryable and len(received) == 1


def test_public_webhook_cannot_connect_to_a_private_address(monkeypatch):
    monkeypatch.setattr("socket.getaddrinfo", lambda *args, **kwargs: [(2, 1, 6, "", ("127.0.0.1", 80))])
    monkeypatch.setattr(
        "socket.create_connection", lambda *args, **kwargs: pytest.fail("A private target must not be contacted")
    )
    with pytest.raises(DeliveryFailure, match="公网"):
        AlertWebhookClient(require_public=True).send(
            {"url": "http://receiver.example.test"},
            {"id": "x", "ruleId": "r", "symbol": "binance:spot:BTCUSDT", "title": "x", "body": "x", "time": 1000},
        )


def test_real_smtp_message_is_utf8_and_keeps_a_stable_message_id():
    messages = []

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            self.wfile.write(b"220 unit.test SMTP\r\n")
            while line := self.rfile.readline(20000):
                command = line.split(b" ", 1)[0].strip().upper()
                if command == b"EHLO":
                    self.wfile.write(b"250-unit.test\r\n250 8BITMIME\r\n")
                elif command == b"DATA":
                    self.wfile.write(b"354 Send data\r\n")
                    data = []
                    while (part := self.rfile.readline(20000)) != b".\r\n":
                        if not part:
                            return
                        data.append(part[1:] if part.startswith(b"..") else part)
                    messages.append(BytesParser(policy=policy.default).parsebytes(b"".join(data)))
                    self.wfile.write(b"250 Accepted\r\n")
                elif command == b"QUIT":
                    self.wfile.write(b"221 Bye\r\n")
                    return
                else:
                    self.wfile.write(b"250 OK\r\n")

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = AlertMailClient(
                host="127.0.0.1", port=server.server_address[1], mode="plain", sender="alerts@example.test"
            )
            client.send("reader@example.test", "中文价格警报", "第一行\n.第二行", "stable-event")
            client.send("reader@example.test", "中文价格警报", "第一行\n.第二行", "stable-event")
        finally:
            server.shutdown()
            thread.join(timeout=2)
    assert len(messages) == 2 and str(messages[0]["Subject"]) == "中文价格警报"
    assert messages[0]["Message-ID"] == messages[1]["Message-ID"] and ".第二行" in messages[0].get_content()


@pytest.mark.asyncio
async def test_email_and_webhook_retry_independently_and_keep_deliveries_after_one_shot_cleanup(tmp_path, monkeypatch):
    sent = []
    mail = Mail()

    class Webhook:
        def send(self, *args):
            sent.append(args)
            if len(sent) == 1:
                raise DeliveryFailure("temporary", retryable=True)

    runtime = WebPushRuntime(tmp_path, None, subject="mailto:unit@example.test", mail=mail, webhook=Webhook())
    body = body_for_remote()
    runtime.repository.save("device", "a" * 64, body)
    trigger(runtime.repository)
    import app.services.web_push_runtime as module

    clock = [datetime.now(timezone.utc).timestamp()]
    monkeypatch.setattr(module.time, "time", lambda: clock[0])
    try:
        await runtime.deliver_once()
        state = runtime.repository.state("device", "a" * 64)
        assert len(mail.sent) == 1 and len(sent) == 1
        assert {row.channel: row.status for row in state.deliveries} == {"email": "sent", "webhook": "pending"}
        body.expectedRevision = state.revision
        body.rules = []
        runtime.repository.save("device", "a" * 64, body)
        clock[0] += 6
        await runtime.deliver_once()
        assert len(mail.sent) == 1 and len(sent) == 2 and sent[0] == sent[1]
        assert all(row.status == "sent" for row in runtime.repository.state("device", "a" * 64).deliveries)
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_failed_delivery_is_bounded_and_manual_retry_keeps_the_same_event(tmp_path, monkeypatch):
    calls = []

    class Webhook:
        def send(self, *args):
            calls.append(args)
            raise DeliveryFailure("HTTP 500", retryable=True)

    runtime = WebPushRuntime(tmp_path, None, subject="mailto:unit@example.test", mail=Mail(), webhook=Webhook())
    body = body_for_remote(email=False)
    runtime.repository.save("device", "a" * 64, body)
    trigger(runtime.repository)
    import app.services.web_push_runtime as module

    clock = [datetime.now(timezone.utc).timestamp()]
    monkeypatch.setattr(module.time, "time", lambda: clock[0])
    try:
        for _ in range(5):
            await runtime.deliver_once()
            clock[0] += 6
        state = runtime.repository.state("device", "a" * 64)
        row = state.deliveries[0]
        assert row.status == "failed" and row.attempts == 4 and len(calls) == 4
        with pytest.raises(PushDeviceNotFound):
            runtime.repository.retry_delivery("device", "b" * 64, row.id)
        runtime.repository.retry_delivery("device", "a" * 64, row.id)
        await runtime.deliver_once()
        assert len(calls) == 5 and len({call[1]["id"] for call in calls}) == 1
        assert len(runtime.repository.delivery_page("device", "a" * 64).items) == 1
    finally:
        await runtime.close()


def test_email_confirmation_attempts_are_durable_and_required_before_public_delivery(tmp_path, monkeypatch):
    repo = WebPushRepository(tmp_path)
    body = body_for_remote(webhook=False)
    empty = body.model_copy(update={"rules": []})
    state = repo.save("device", "a" * 64, empty)
    challenge = repo.begin_email_verification("device", "a" * 64, "reader@example.test", "123456")
    for _ in range(5):
        with pytest.raises(ValueError, match="不正确"):
            repo.confirm_email("device", "a" * 64, challenge.id, "000000")
    with pytest.raises(ValueError, match="次数"):
        repo.confirm_email("device", "a" * 64, challenge.id, "123456")
    body.expectedRevision = state.revision
    with pytest.raises(ValueError, match="验证"):
        repo.save("device", "a" * 64, body, require_email_verification=True)
    import app.infra.persistence.push_email as module

    monkeypatch.setattr(module.time, "time", lambda: datetime.now(timezone.utc).timestamp() + 61)
    challenge = repo.begin_email_verification("device", "a" * 64, "reader@example.test", "654321")
    state = repo.confirm_email("device", "a" * 64, challenge.id, "654321")
    assert state.verifiedEmails == ["reader@example.test"]
    assert repo.save("device", "a" * 64, body, require_email_verification=True).rules


@pytest.mark.asyncio
@pytest.mark.parametrize("channel", ["webhook", "email"])
async def test_local_once_alert_relays_committed_event_without_a_second_monitor(
    tmp_path, installed_database_runtime, channel
):
    from app.infra.persistence.research_repository import ResearchRepository
    from app.services.research_service import ResearchService
    from app.contracts.research import ResearchAlertCreateCommand

    source = ResearchRepository(installed_database_runtime)
    service = ResearchService(source)
    mail = Mail()
    sent = []
    receiver = SimpleNamespace(send=lambda *args: sent.append(args))
    runtime = WebPushRuntime(tmp_path, None, subject="mailto:unit@example.test", mail=mail, webhook=receiver)
    runtime.local_source = source
    body = body_for_remote(email=False)
    runtime.repository.save("device", "a" * 64, body.model_copy(update={"rules": []}))
    remote = (
        json.dumps({"webhook": {"url": "http://127.0.0.1/hook"}})
        if channel == "webhook"
        else {"email": "reader@example.test"}
    )
    rule = service.create_alert(
        ResearchAlertCreateCommand(
            symbol="TEST",
            name="Once",
            metric="price",
            operator="gte",
            threshold=100,
            notificationChannels=[channel],
            configuration={
                "chartSymbolId": "binance:spot:TESTUSDT",
                "once": True,
                "deliveryDevice": "device",
                "delivery": remote,
            },
        )
    )
    source.record_alert_evaluation(
        rule.id, value=105, evaluated_at=datetime.now(timezone.utc).replace(tzinfo=None), expected_version=rule.version
    )
    assert not source.list_enabled_alerts()
    try:
        await runtime.deliver_once()
        await runtime.deliver_once()
        state = runtime.repository.state("device", "a" * 64)
        assert state.events[0].price == 105 and state.events[0].ruleId == rule.id
        assert len(sent if channel == "webhook" else mail.sent) == 1
        assert state.deliveries[0].status == "sent" and state.deliveries[0].channel == channel
    finally:
        await runtime.close()


def test_remote_delivery_http_verification_history_pagination_and_retry_are_device_scoped(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.routers.chart_workspace import router, services
    from app.public_site import public_route

    mail = Mail()

    class Market:
        async def resolve(self, symbol):
            return SimpleNamespace(symbol="BTCUSDT", exchange="binance", currency="USDT")

    runtime = WebPushRuntime(
        tmp_path, Market(), subject="mailto:unit@example.test", mail=mail, require_email_verification=True
    )
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(push=runtime)
    path = "/chart-workspace/push/devices/01234567-1234-1234-1234-012345678901"
    device = path.rsplit("/", 1)[1]
    headers = {"Authorization": "Bearer " + "a" * 64}
    other = {"Authorization": "Bearer " + "b" * 64}
    body = body_for_remote()
    with TestClient(app) as client:
        result = client.put(path, headers=headers, json=body.model_copy(update={"rules": []}).model_dump())
        assert result.status_code == 200, result.text
        body.expectedRevision = result.json()["revision"]
        assert client.put(path, headers=headers, json=body.model_dump()).status_code == 422
        request = client.post(path + "/email-verifications", headers=headers, json={"email": "reader@example.test"})
        assert request.status_code == 200, request.text
        code = re.search(r"\d{6}", mail.sent[0][2])[0]
        identity = request.json()["id"]
        assert set(request.json()) == {"id", "email", "expiresAt", "retryAfter"}
        assert (
            client.post(
                path + "/email-verifications/confirm", headers=other, json={"id": identity, "code": code}
            ).status_code
            == 404
        )
        result = client.post(
            path + "/email-verifications/confirm", headers=headers, json={"id": identity, "code": code}
        )
        assert result.status_code == 200 and result.json()["verifiedEmails"] == ["reader@example.test"]
        assert client.put(path, headers=headers, json=body.model_dump()).status_code == 200
        trigger(runtime.repository)
        rows = runtime.repository.state(device, "a" * 64).deliveries
        for row in rows:
            runtime.repository.remote_failed(row.id, 1000, message="HTTP 400")
        page = client.get(path + "/deliveries?limit=1", headers=headers)
        assert page.status_code == 200 and page.headers["Cache-Control"] == "no-store"
        first = page.json()
        assert len(first["items"]) == 1 and first["nextCursor"]
        second = client.get(
            path + "/deliveries", headers=headers, params={"before": first["nextCursor"], "limit": 1}
        ).json()
        assert (
            len(second["items"]) == 1
            and second["items"][0]["id"] != first["items"][0]["id"]
            and second["nextCursor"] is None
        )
        assert client.get(path + "/deliveries", headers=other).status_code == 404
        assert client.get(path + "/deliveries?before=bad-cursor", headers=headers).status_code == 422
        retry = path + "/deliveries/" + first["items"][0]["id"] + "/retry"
        assert client.post(retry, headers=other).status_code == 404
        result = client.post(retry, headers=headers)
        assert result.status_code == 200 and result.json()["status"] == "pending"
        assert client.post(retry, headers=headers).status_code == 409
        for name in [
            "chart_alert_email_request",
            "chart_alert_email_confirm",
            "chart_alert_deliveries",
            "chart_alert_delivery_retry",
        ]:
            assert public_route(SimpleNamespace(name=name))
    asyncio.run(runtime.close())


@pytest.mark.asyncio
async def test_local_technical_once_relay_keeps_the_signal_price_and_identity(tmp_path, installed_database_runtime):
    from test.test_chart_technical_alerts import saved_rule, evaluation
    from app.contracts.research import ResearchAlertUpdateCommand
    from app.contracts.chart_alerts import TechnicalAlertEvent

    source, service, original, spec, market = saved_rule(installed_database_runtime)
    calls = []
    runtime = WebPushRuntime(
        tmp_path,
        None,
        subject="mailto:unit@example.test",
        mail=Mail(),
        webhook=SimpleNamespace(send=lambda *args: calls.append(args)),
    )
    runtime.local_source = source
    body = body_for_remote(email=False)
    runtime.repository.save("device", "a" * 64, body.model_copy(update={"rules": []}))
    rule = service.update_alert(
        original.id,
        ResearchAlertUpdateCommand(
            symbol=original.symbol,
            name=original.name,
            metric=original.metric,
            operator="gte",
            threshold=1,
            expectedVersion=original.version,
            notificationChannels=["webhook"],
            configuration={
                **original.configuration,
                "once": True,
                "deliveryDevice": "device",
                "delivery": json.dumps({"webhook": {"url": "http://127.0.0.1/hook"}}),
            },
        ),
    )
    signal = TechnicalAlertEvent(
        id="source-signal",
        time=market.history[3].closeTime,
        bar_time=market.history[3].time,
        type="alertcondition",
        title="Cross",
        message="Saved message",
        price=102.5,
    )
    source.alerts.record_technical_evaluation(
        rule.id, symbol=market.info.id, result=evaluation(spec, market, [signal]), expected_version=rule.version
    )
    assert not source.list_enabled_alerts()
    try:
        await runtime.deliver_once()
        await runtime.deliver_once()
        assert len(calls) == 1
        event = calls[0][1]
        assert event["kind"] == "technical" and event["price"] == 102.5 and event["ruleVersion"] == rule.version
        assert event["sourceEvent"]["id"] == "source-signal" and event["sourceEvent"]["bar_time"] == signal.bar_time
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_local_import_persists_ties_and_recovers_late_commits(tmp_path, installed_database_runtime):
    from datetime import timedelta

    from app.infra.db.schema import ResearchEvent
    from app.infra.persistence.research_repository import ResearchRepository

    def worker():
        runtime = WebPushRuntime(tmp_path, None, subject="mailto:unit@example.test")
        runtime.local_source = ResearchRepository(installed_database_runtime)
        return runtime

    def insert(ids, when):
        with installed_database_runtime.session_scope() as session:
            session.add_all([
                ResearchEvent(id=identity, entity_type="alert", entity_id="alert", symbol="TEST",
                              kind="alert_triggered", title="Event", occurred_at=when, created_at=when,
                              payload={"deliveryDevice": "device", "value": 10, "deliveryPush": False,
                                       "notificationChannels": ["email"], "delivery": {"email": "reader@example.test"}})
                for identity in ids
            ])
            session.commit()

    runtime = worker()
    body = body_for_remote(email=False)
    runtime.repository.save("device", "a" * 64, body.model_copy(update={"rules": []}))
    stamp = datetime(2026, 1, 10)
    with runtime.repository.connect() as db:
        db.execute("INSERT INTO alert_delivery_metadata VALUES('local-cursor',?)", (stamp.isoformat(),))
    insert([f"x{i:04d}" for i in range(505)], stamp)
    await runtime.import_local_events()
    assert runtime.repository.local_cursor()[0] == (stamp, "x0499")
    runtime = worker()
    await runtime.import_local_events()
    assert runtime.repository.local_cursor()[0] == (stamp, "x0504")
    insert(["a"], stamp)
    insert(["old"], stamp - timedelta(days=1))
    insert(["fresh"], stamp + timedelta(seconds=1))
    for _ in range(8):
        await worker().import_local_events()
    assert runtime.repository.local_cursor()[0] == (stamp + timedelta(seconds=1), "fresh")
    with runtime.repository.connect() as db:
        assert db.execute("SELECT count(*) FROM alert_source_receipts").fetchone()[0] == 508
        assert db.execute("SELECT count(*) FROM alert_deliveries").fetchone()[0] == 508
