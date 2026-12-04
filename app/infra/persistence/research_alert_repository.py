from __future__ import annotations

from datetime import datetime

from typing import Any

from uuid import uuid4

from sqlalchemy import select, text, or_, and_

from app.domain.research import ResearchRevisionConflictError
from app.domain.research_alerts import should_trigger, alert_expired
import json
from app.domain.chart_alerts import read_technical_spec
from app.domain.market.candles import utc_datetime

from app.infra.db.database import DatabaseRuntime

from app.infra.persistence.write_session import write_session
from app.infra.db.schema import ResearchEvent
from app.infra.persistence.research_rows import event_payload

from app.infra.db.schema import ResearchAlertRule

from utils.time import utc_now_naive

from app.infra.persistence.research_rows import (
    require_row,
    validate_watch_item_link,
    touch,
    add_event,
    alert_payload,
    alert_runtime_payload,
)


class ResearchAlertRepository:
    def __init__(self, database_runtime: DatabaseRuntime) -> None:
        self._database_runtime = database_runtime

    def list_chart_delivery_events(self, after: datetime, after_id: str = "", limit: int = 100):
        with self._database_runtime.session_scope() as session:
            rows = session.scalars(
                select(ResearchEvent)
                .where(
                    ResearchEvent.kind == "alert_triggered",
                    ResearchEvent.payload["deliveryDevice"].as_string().is_not(None),
                    or_(
                        ResearchEvent.created_at > after,
                        and_(ResearchEvent.created_at == after, ResearchEvent.id > after_id),
                    ),
                )
                .order_by(ResearchEvent.created_at, ResearchEvent.id)
                .limit(min(1000, limit))
            ).all()
            return [event_payload(row) for row in rows]

    def create_alert(self, payload: dict[str, Any]) -> dict[str, Any]:
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            validate_watch_item_link(session, payload.get("watch_item_id"), payload["symbol"])
            now = utc_now_naive()
            row = ResearchAlertRule(id=uuid4().hex, version=1, created_at=now, updated_at=now, **payload)
            if row.configuration.get("chartSymbolId"):
                row.last_value = row.configuration.get("initialPrice")
            session.add(row)
            add_event(
                session,
                entity_type="alert",
                entity_id=row.id,
                symbol=row.symbol,
                kind="alert_created",
                title=f"创建提醒：{row.name}",
                payload={"metric": row.metric, "operator": row.operator, "threshold": row.threshold},
                occurred_at=now,
            )
            session.flush()
            return alert_payload(row)

    def update_alert(self, alert_id: str, expected_version: int, payload: dict[str, Any]) -> dict[str, Any]:
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            row = require_row(session, ResearchAlertRule, alert_id, expected_version)
            validate_watch_item_link(session, payload.get("watch_item_id"), payload["symbol"])
            for key, value in payload.items():
                setattr(row, key, value)
            if row.configuration.get("chartSymbolId"):
                row.last_value = row.configuration.get("initialPrice")
            touch(row)
            add_event(
                session,
                entity_type="alert",
                entity_id=row.id,
                symbol=row.symbol,
                kind="alert_updated",
                title=f"更新提醒：{row.name}",
            )
            session.flush()
            return alert_payload(row)

    def delete_alert(self, alert_id: str, expected_version: int) -> None:
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            row = require_row(session, ResearchAlertRule, alert_id, expected_version)
            session.delete(row)

    def list_enabled_alerts(self) -> list[dict[str, Any]]:
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            if session.bind.dialect.name == "sqlite":
                session.execute(text("BEGIN IMMEDIATE"))
            rows = list(
                session.scalars(
                    select(ResearchAlertRule)
                    .where(ResearchAlertRule.archived_at.is_(None), ResearchAlertRule.enabled == 1)
                    .order_by(ResearchAlertRule.symbol, ResearchAlertRule.created_at)
                )
            )
            active = []
            for row in rows:
                if alert_expired(row.configuration, utc_now_naive()):
                    row.enabled = 0
                    touch(row)
                    add_event(
                        session,
                        entity_type="alert",
                        entity_id=row.id,
                        symbol=row.symbol,
                        kind="alert_expired",
                        title=f"警报已到期：{row.name}",
                        occurred_at=utc_now_naive(),
                    )
                else:
                    active.append(row)
            session.flush()
            return [alert_runtime_payload(row) for row in active]

    def record_technical_evaluation(self, alert_id, *, symbol, result, expected_version):
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            if session.bind.dialect.name == "sqlite":
                session.execute(text("BEGIN IMMEDIATE"))
            row = session.scalar(select(ResearchAlertRule).where(ResearchAlertRule.id == alert_id).with_for_update())
            if row is None or row.version != expected_version or row.archived_at is not None or not row.enabled:
                return None
            spec = read_technical_spec(row.configuration)
            if spec is None:
                return None
            if symbol not in (spec.symbols or [row.configuration.get("chartSymbolId")]):
                return None
            try:
                state = json.loads(str(row.configuration.get("technicalState", "{}")))
            except (ValueError, TypeError):
                state = {}
            if state.get("version") != row.version:
                state = {"version": row.version, "symbols": {}}
            saved = state.setdefault("symbols", {}).get(symbol, {})
            seed = spec.seeds.get(symbol)
            through = saved.get(
                "through",
                seed.through
                if seed
                else spec.initial_through
                if spec.initial_through is not None
                else -8_640_000_000_000_000,
            )
            if result.through <= through:
                return None
            last = saved.get("last_triggered")
            now = utc_now_naive()
            if alert_expired(row.configuration, now):
                row.enabled = 0
                touch(row)
                session.flush()
                return alert_payload(row)
            for event in result.alerts:
                if event.time <= through or last is not None and event.time - last < row.cooldown_minutes * 60_000:
                    continue
                occurred = utc_datetime(event.time).replace(tzinfo=None)
                row.last_triggered_at = occurred
                last = event.time
                add_event(
                    session,
                    entity_type="alert",
                    entity_id=row.id,
                    symbol=symbol,
                    kind="alert_triggered",
                    title=f"技术警报：{row.name}",
                    body=f"{symbol} · {spec.timeframe} · {event.title or event.type}"
                    + (f" · {event.message}" if event.message else ""),
                    payload={
                        "metric": "chart_technical",
                        "value": 1,
                        "threshold": 1,
                        "chartSymbolId": symbol,
                        "timeframe": spec.timeframe,
                        "technicalType": spec.kind,
                        "sourceEvent": event.model_dump(exclude_none=True),
                        "notificationChannels": list(row.notification_channels or []),
                        "ruleVersion": row.version,
                        **{
                            key: row.configuration[key]
                            for key in ("delivery", "deliveryDevice", "deliveryPush")
                            if key in row.configuration
                        },
                    },
                    occurred_at=occurred,
                )
                if row.configuration.get("once", True):
                    row.enabled = 0
                    touch(row)
                    result_row = alert_payload(row)
                    session.delete(row)
                    session.flush()
                    return result_row
            state["symbols"][symbol] = {
                "through": result.through,
                "seed_start": result.spec.seed_start,
                "last_triggered": last,
                **(
                    {"checkpoint": result.checkpoint.model_dump(exclude_none=True)}
                    if result.checkpoint is not None
                    else {}
                ),
            }
            configuration = {**row.configuration, "technicalState": json.dumps(state, separators=(",", ":"))}
            try:
                errors = json.loads(str(configuration.get("technicalErrors", "{}")))
            except (ValueError, TypeError):
                errors = {}
            errors.pop(symbol, None)
            configuration["technicalErrors"] = json.dumps(errors, ensure_ascii=False)
            configuration["technicalError"] = "\n".join(f"{key}: {value}" for key, value in errors.items())
            row.configuration = configuration
            row.last_value = 1 if last else 0
            row.last_evaluated_at = utc_datetime(result.through).replace(tzinfo=None)
            session.flush()
            return alert_payload(row)

    def record_technical_error(self, alert_id, *, message, expected_version, symbol=""):
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            if session.bind.dialect.name == "sqlite":
                session.execute(text("BEGIN IMMEDIATE"))
            row = session.scalar(select(ResearchAlertRule).where(ResearchAlertRule.id == alert_id).with_for_update())
            if row is not None and row.version == expected_version and row.enabled:
                try:
                    errors = json.loads(str(row.configuration.get("technicalErrors", "{}")))
                except (ValueError, TypeError):
                    errors = {}
                errors[symbol] = str(message)[:2000]
                row.configuration = {
                    **row.configuration,
                    "technicalErrors": json.dumps(errors, ensure_ascii=False),
                    "technicalError": "\n".join(f"{key}: {value}" for key, value in errors.items()),
                }

    def record_alert_evaluation(
        self, alert_id: str, *, value: float, evaluated_at: datetime, expected_version: int
    ) -> dict[str, Any] | None:
        with write_session(self._database_runtime, ResearchRevisionConflictError) as session:
            if session.bind.dialect.name == "sqlite":
                session.execute(text("BEGIN IMMEDIATE"))
            row = session.scalar(select(ResearchAlertRule).where(ResearchAlertRule.id == alert_id).with_for_update())
            # The price belongs to the exact rule (including its symbol/metric)
            # that was read before external I/O, never a later edit of that rule.
            if row is None or row.version != expected_version or row.archived_at is not None or not row.enabled:
                return None
            if row.last_evaluated_at is not None and evaluated_at <= row.last_evaluated_at:
                return None
            triggered = should_trigger(alert_runtime_payload(row), value, evaluated_at)
            row.last_value = value
            row.last_evaluated_at = evaluated_at
            if triggered:
                row.last_triggered_at = evaluated_at
                add_event(
                    session,
                    entity_type="alert",
                    entity_id=row.id,
                    symbol=row.symbol,
                    kind="alert_triggered",
                    title=f"价格警报：{row.name}"
                    if row.configuration.get("chartSymbolId")
                    else f"提醒触发：{row.name}",
                    body=f"{row.symbol} 价格触及 {row.threshold:g}，当前价格 {value:g}"
                    if row.configuration.get("chartSymbolId")
                    else f"{row.symbol} 的 {row.metric} 当前值为 {value:g}",
                    payload={
                        "metric": row.metric,
                        "operator": row.operator,
                        "threshold": row.threshold,
                        "secondaryThreshold": row.secondary_threshold,
                        "value": value,
                        "notificationChannels": list(row.notification_channels or []),
                        "chartSymbolId": row.configuration.get("chartSymbolId"),
                        "ruleVersion": row.version,
                        **{
                            key: row.configuration[key]
                            for key in ("delivery", "deliveryDevice", "deliveryPush")
                            if key in row.configuration
                        },
                    },
                    occurred_at=evaluated_at,
                )
                if row.configuration.get("once", bool(row.configuration.get("chartSymbolId"))):
                    row.enabled = 0
                    touch(row)
                    result = alert_payload(row)
                    session.delete(row)
                    session.flush()
                    return result
            session.flush()
            return alert_payload(row)
