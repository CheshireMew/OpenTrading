from datetime import datetime, timedelta, timezone
import asyncio

import pytest

from app.contracts.research import ResearchAlertCreateCommand, ResearchAlertUpdateCommand
from app.domain.research_alerts import should_trigger
from app.infra.persistence.research_repository import ResearchRepository
from app.infra.db.schema import ResearchAlertRule
from app.services.research_service import ResearchService
from app.services.chart_price_alert_runtime import ChartPriceAlertRuntime
from utils.time import utc_now_naive


@pytest.mark.asyncio
async def test_burst_prices_keep_distinct_milliseconds_and_retry_one_failed_rule(monkeypatch):
    from types import SimpleNamespace
    from app.services import chart_price_alert_runtime as alerts
    monkeypatch.setattr(alerts, "time", SimpleNamespace(time_ns=lambda: 1_800_000_000_000_000_000))
    saved = []

    def write(key, *, value, evaluated_at, expected_version):
        saved.append((key, value, evaluated_at))
        if len(saved) == 1:
            raise RuntimeError("temporarily busy")
        return {"enabled": True, "archivedAt": None, "lastValue": value, "lastTriggeredAt": None}

    runtime = ChartPriceAlertRuntime(SimpleNamespace(record_alert_evaluation=write), None)
    runtime.rules = {key: {"id": key, "version": 1, "configuration": {"chartSymbolId": "TEST"}} for key in ("a", "b")}
    await runtime.evaluate_price("TEST", 110)
    await runtime.evaluate_price("TEST", 90)
    assert saved[0] == saved[1]
    assert [(key, value) for key, value, _ in saved[1:]] == [("a", 110), ("b", 110), ("a", 90), ("b", 90)]
    assert saved[-1][-1] - saved[0][-1] == timedelta(milliseconds=1)
    assert runtime.health()["errors"] == 0


@pytest.mark.asyncio
async def test_price_alert_delivery_preserves_brief_crossing_during_backpressure():
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    import json
    from app.services.chart_streams import MarketStreamManager

    class Socket:
        count = 0

        async def recv(self):
            self.count += 1
            if self.count > 101:
                await asyncio.Event().wait()
            return json.dumps({"k": dict(t=60000, T=119999, o=90, h=110, l=90, c=110 if self.count == 1 else 90, v=1)})

    @asynccontextmanager
    async def websocket(url):
        yield Socket()

    async def resolve(key):
        return SimpleNamespace(timeframes=["1m"], market="spot", exchange="binance", symbol="BTCUSDT", metadata={})

    async def bars(*args, **kwargs):
        return SimpleNamespace(bars=[])

    market = MarketStreamManager(SimpleNamespace(http=SimpleNamespace(websocket=websocket)), None, resolve, bars)
    queue = asyncio.Queue(100)
    market.subscribe_alert("binance:spot:BTCUSDT", "1m", queue)
    try:
        async with asyncio.timeout(3):
            await asyncio.sleep(0)
            messages = [await queue.get() for _ in range(103)]
        assert [row["bar"]["close"] for row in messages if row["type"] == "bar"] == [110] + [90] * 100
        assert [row["sequence"] for row in messages] == list(range(1, 104))
    finally:
        await market.close()


def create_alert(service, symbol="binance:usdm:BTCUSDT", **overrides):
    return service.create_alert(ResearchAlertCreateCommand(**{
        "symbol": "BTC/USDT", "name": "BTC price", "metric": "price", "operator": "crosses",
        "threshold": 100, "notificationChannels": ["in_app", "windows", "sound"],
        "configuration": {"chartSymbolId": symbol, "initialPrice": 90, "once": True}, **overrides,
    }))


@pytest.mark.asyncio
async def test_chart_alert_uses_venue_and_deletes_one_shot_after_notification(installed_database_runtime):
    repository = ResearchRepository(installed_database_runtime)
    service = ResearchService(repository)
    alert = create_alert(service)
    runtime = ChartPriceAlertRuntime(repository.alerts, None)
    runtime.rules = {row["id"]: row for row in repository.list_enabled_alerts()}
    await runtime.evaluate_price("binance:spot:BTCUSDT", 110)
    assert service.get_workbench(event_limit=10, note_limit=1).alerts[0].enabled
    await runtime.evaluate_price("binance:usdm:BTCUSDT", 105)
    await runtime.evaluate_price("binance:usdm:BTCUSDT", 110)
    # Even a stale worker cannot trigger the completed alert again.
    repository.record_alert_evaluation(alert.id, value=120, evaluated_at=utc_now_naive(), expected_version=alert.version)
    result = service.get_workbench(event_limit=10, note_limit=1)
    events = [event for event in result.events if event.kind == "alert_triggered"]
    assert len(events) == 1
    assert events[0].payload["chartSymbolId"] == "binance:usdm:BTCUSDT"
    assert events[0].payload["notificationChannels"] == ["in_app", "windows", "sound"]
    assert result.alerts == []
    with installed_database_runtime.session_scope() as session:
        assert session.get(ResearchAlertRule, alert.id) is None
    assert repository.record_alert_evaluation(alert.id, value=120, evaluated_at=utc_now_naive(), expected_version=alert.version) is None


def test_alert_delete_endpoint_checks_revision_and_keeps_other_rules(api_harness, installed_database_runtime):
    from app.dependencies import get_research_service
    from app.main import app

    service = ResearchService(ResearchRepository(installed_database_runtime))
    app.dependency_overrides[get_research_service] = lambda: service
    first, second = create_alert(service), create_alert(service)
    client = api_harness["client"]
    url = f"/api/v1/research/alerts/{first.id}"
    assert client.delete(url, params={"expected_version": first.version + 1}).status_code == 409
    assert client.delete(url, params={"expected_version": first.version}).json() == {"deleted": True}
    assert client.delete(url, params={"expected_version": first.version}).status_code == 404
    with installed_database_runtime.session_scope() as session:
        assert session.get(ResearchAlertRule, first.id) is None
        assert session.get(ResearchAlertRule, second.id) is not None


def test_old_completed_price_rules_are_removed_without_removing_paused_or_repeating_rules(installed_database_runtime):
    service = ResearchService(ResearchRepository(installed_database_runtime))
    completed, paused, repeating = create_alert(service), create_alert(service), create_alert(service)
    with installed_database_runtime.session_scope() as session:
        for alert in (completed, paused, repeating):
            row = session.get(ResearchAlertRule, alert.id)
            row.enabled = 0
            if alert.id != paused.id:
                row.last_triggered_at = utc_now_naive()
            if alert.id == repeating.id:
                row.configuration = {**row.configuration, "once": False}
    rows = service.get_workbench(event_limit=1, note_limit=1).alerts
    assert {row.id for row in rows} == {paused.id, repeating.id}


def test_repeating_price_alert_stays_active_after_trigger(installed_database_runtime):
    repository = ResearchRepository(installed_database_runtime)
    service = ResearchService(repository)
    alert = create_alert(service, configuration={"chartSymbolId": "binance:usdm:BTCUSDT", "initialPrice": 90, "once": False})
    saved = repository.record_alert_evaluation(alert.id, value=105, evaluated_at=utc_now_naive(), expected_version=alert.version)
    assert saved["enabled"] is True
    assert len(service.get_workbench(event_limit=10, note_limit=1).alerts) == 1


def test_chart_alert_rechecks_an_edited_or_paused_rule(installed_database_runtime):
    repository = ResearchRepository(installed_database_runtime)
    service = ResearchService(repository)
    alert = create_alert(service)
    updated = service.update_alert(alert.id, ResearchAlertUpdateCommand(**{
        **alert.model_dump(include=set(ResearchAlertCreateCommand.model_fields)),
        "threshold": 200, "expectedVersion": alert.version,
    }))
    repository.record_alert_evaluation(alert.id, value=110, evaluated_at=utc_now_naive(), expected_version=alert.version)
    paused = service.update_alert(alert.id, ResearchAlertUpdateCommand(**{
        **updated.model_dump(include=set(ResearchAlertCreateCommand.model_fields)),
        "enabled": False, "expectedVersion": updated.version,
    }))
    repository.record_alert_evaluation(alert.id, value=250, evaluated_at=utc_now_naive(), expected_version=updated.version)
    result = service.get_workbench(event_limit=10, note_limit=1)
    assert not [event for event in result.events if event.kind == "alert_triggered"]
    assert result.alerts[0].version == paused.version


@pytest.mark.asyncio
@pytest.mark.parametrize("chart_symbol", ["binance:usdm:BTCUSDT", "index:index:SPX", "fx:otc:EUR/USD", "commodity:comex:GC1.COMEX"])
async def test_chart_alert_subscription_ignores_history_and_closes_cleanly(chart_symbol):
    class Market:
        queue = None
        unsubscribed = False

        def subscribe(self, symbol, timeframe, queue):
            assert (symbol, timeframe) == (chart_symbol, "1m")
            self.queue = queue

        def unsubscribe(self, symbol, timeframe, queue):
            assert queue is self.queue
            self.unsubscribed = True

    class Repository:
        def list_enabled_alerts(self):
            return [{"id": "alert", "configuration": {"chartSymbolId": chart_symbol}}]

    market = Market()
    runtime = ChartPriceAlertRuntime(Repository(), market)
    prices, received = [], asyncio.Event()

    async def capture(symbol, price):
        prices.append(price)
        received.set()

    runtime.evaluate_price = capture
    await runtime.refresh()
    await asyncio.sleep(0)
    market.queue.put_nowait({"type": "bar", "bar": {"close": 200, "closed": True}})
    market.queue.put_nowait({"type": "bar", "live": True, "observed_at": datetime.now(timezone.utc).timestamp() * 1000 - 3_600_000, "bar": {"close": 999}})
    market.queue.put_nowait({"type": "bar", "live": True, "observed_at": datetime.now(timezone.utc).timestamp() * 1000, "bar": {"close": 105, "closed": True}})
    await asyncio.wait_for(received.wait(), 2)
    await runtime.shutdown()
    assert prices == [105]
    assert market.unsubscribed
    assert not runtime.workers


def test_chart_crossing_and_repeat_cooldown():
    now = utc_now_naive()
    rule = {"operator": "crosses", "threshold": 100, "last_value": 90, "cooldown_minutes": 1}
    assert should_trigger(rule, 100, now)
    rule.update(last_value=110)
    assert should_trigger(rule, 100, now)
    rule.update(last_triggered_at=now)
    assert not should_trigger(rule, 90, now + timedelta(seconds=59))
    assert should_trigger(rule, 90, now + timedelta(seconds=60))


@pytest.mark.parametrize("operator,price,expected", [
    ("crosses", 101, True), ("crosses", 99, True), ("crosses", 100, False),
    ("crosses_above", 101, True), ("crosses_above", 99, False),
    ("crosses_below", 99, True), ("crosses_below", 101, False),
])
def test_chart_alert_armed_exactly_on_the_line(operator, price, expected):
    rule = {"operator": operator, "threshold": 100, "last_value": 100, "cooldown_minutes": 1}
    assert should_trigger(rule, price, utc_now_naive()) is expected


@pytest.mark.asyncio
async def test_refresh_snapshot_cannot_skip_a_crossing_back_to_its_cached_price(installed_database_runtime):
    repository = ResearchRepository(installed_database_runtime)
    service = ResearchService(repository)
    alert = create_alert(service, cooldownMinutes=0,
                         configuration={"chartSymbolId": "binance:usdm:BTCUSDT", "initialPrice": 90, "once": False})
    runtime = ChartPriceAlertRuntime(repository.alerts, None)
    runtime.rules = {row["id"]: row for row in repository.list_enabled_alerts()}
    # A refresh read began before the upward tick committed. Its cached price is
    # 90 while persistence already holds 105; returning to 90 is a real crossing.
    repository.record_alert_evaluation(alert.id, value=105, evaluated_at=utc_now_naive(), expected_version=1)
    await runtime.evaluate_price("binance:usdm:BTCUSDT", 90)
    events = service.list_events(kind="alert_triggered", unacknowledged_only=True, since=None, limit=10).items
    assert len(events) == 2


@pytest.mark.parametrize("price", [float("nan"), float("inf"), 0, -1])
def test_chart_alert_rejects_invalid_prices(price):
    with pytest.raises(ValueError):
        ResearchAlertCreateCommand(symbol="BTC/USDT", name="Invalid", metric="price", operator="crosses", threshold=price,
                                   configuration={"chartSymbolId": "binance:spot:BTCUSDT"})
