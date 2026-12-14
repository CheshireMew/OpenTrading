"""Atomic rule evaluation and cursor persistence."""

from __future__ import annotations
import json
import time
from datetime import datetime, timezone
from uuid import uuid4
from app.domain.web_push import PushEvent
from app.domain.web_push import rule_symbols, technical_spec
from app.domain.technical_progress import advance_technical, event_message
from app.domain.research_alerts import should_trigger
from app.infra.persistence.push_database import PushDatabase, decode_rule


class PushRuleStore:
    def __init__(self, database: PushDatabase, enqueue):
        self.database = database
        self.enqueue = enqueue

    def list_enabled_alerts(self):
        with self.database.connect() as db:
            active = []
            for row in db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.enabled=1 AND d.enabled=1"
            ).fetchall():
                if json.loads(row["rule"]).get("local"):
                    continue
                expiry = json.loads(row["rule"]).get("expiresAt")
                if expiry is not None and expiry <= int(time.time() * 1000):
                    db.execute("UPDATE push_rules SET enabled=0 WHERE id=?", (row["id"],))
                else:
                    active.append(self._runtime(row))
            return active

    @staticmethod
    def _runtime(row):
        rule = json.loads(row["rule"])
        if rule.get("kind") == "technical":
            errors = json.loads(row["technical_errors"])
            return {
                **rule,
                "id": row["id"],
                "metric": "chart_technical",
                "enabled": bool(row["enabled"]),
                "archivedAt": None,
                "configuration": {
                    "chartSymbolId": rule["symbol"],
                    "technical": rule["technical"],
                    "technicalState": row["technical_state"],
                    "technicalErrors": row["technical_errors"],
                    "technicalError": "\n".join(f"{key}: {value}" for key, value in errors.items()),
                },
                "cooldown_minutes": rule["cooldownMinutes"],
            }
        return {
            **rule,
            "id": row["id"],
            "metric": "price",
            "enabled": bool(row["enabled"]),
            "archivedAt": None,
            "configuration": {
                "chartSymbolId": rule["symbol"],
                "once": rule["once"],
                **(
                    {"expiresAt": datetime.fromtimestamp(rule["expiresAt"] / 1000, timezone.utc).isoformat()}
                    if rule.get("expiresAt") is not None
                    else {}
                ),
            },
            "secondary_threshold": None,
            "last_value": row["last_value"],
            "last_triggered_at": datetime.fromtimestamp(row["triggered_at"] / 1000, timezone.utc).replace(tzinfo=None)
            if row["triggered_at"]
            else None,
            "cooldown_minutes": rule["cooldownMinutes"],
        }

    def record_alert_evaluation(self, alert_id, *, value: float, evaluated_at: datetime, expected_version: int):
        now = int(evaluated_at.replace(tzinfo=timezone.utc).timestamp() * 1000)
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.id=? AND r.enabled=1 AND d.enabled=1",
                (alert_id,),
            ).fetchone()
            if (
                not row
                or row["version"] != expected_version
                or row["evaluated_at"] is not None
                and row["evaluated_at"] >= now
            ):
                return None
            rule = json.loads(row["rule"])
            if rule.get("kind") == "technical":
                return None
            fired = should_trigger(self._runtime(row), value, evaluated_at)
            enabled = not (fired and rule["once"])
            triggered = now if fired else row["triggered_at"]
            db.execute(
                "UPDATE push_rules SET last_value=?,evaluated_at=?,triggered_at=?,enabled=? WHERE id=?",
                (value, now, triggered, int(enabled), alert_id),
            )
            if fired:
                event = PushEvent(
                    id=uuid4().hex,
                    ruleId=rule["id"],
                    ruleVersion=rule["version"],
                    title=rule["name"],
                    body=f"{rule['symbol']} · {value:g} · {rule['operator']} {rule['threshold']:g}",
                    symbol=rule["symbol"],
                    time=now,
                    price=value,
                    once=rule["once"],
                )
                self.enqueue(db, row, decode_rule(row["rule"]), event, now)
            return {
                "id": alert_id,
                "enabled": enabled,
                "archivedAt": None,
                "lastValue": value,
                "lastTriggeredAt": evaluated_at if fired else None,
            }

    def record_technical_evaluation(self, alert_id, *, symbol, result, expected_version):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.id=? AND r.enabled=1 AND d.enabled=1",
                (alert_id,),
            ).fetchone()
            if not row or row["version"] != expected_version:
                return None
            rule = decode_rule(row["rule"])
            if rule.kind != "technical" or symbol not in rule_symbols(rule):
                return None
            now = int(time.time() * 1000)
            if rule.expiresAt is not None and rule.expiresAt <= now:
                db.execute("UPDATE push_rules SET enabled=0 WHERE id=?", (alert_id,))
                return None
            state = json.loads(row["technical_state"])
            progress = advance_technical(
                state["symbols"], symbol, result, through=state["symbols"][symbol]["through"],
                cooldown_minutes=rule.cooldownMinutes, once=rule.once,
                triggered_at=row["triggered_at"], evaluated_at=row["evaluated_at"],
            )
            if progress is None:
                return None
            spec = technical_spec(rule)
            for event in progress.events:
                notification = PushEvent(
                    id=uuid4().hex,
                    kind="technical",
                    ruleId=rule.id,
                    ruleVersion=rule.version,
                    title=rule.name,
                    body=event_message(symbol, spec.timeframe, event),
                    symbol=symbol,
                    time=event.time,
                    price=event.price,
                    once=rule.once,
                    timeframe=spec.timeframe,
                    technicalType=spec.kind,
                    sourceEvent=event.model_dump(exclude_none=True),
                )
                self.enqueue(
                    db,
                    row,
                    rule,
                    notification,
                    now,
                    {
                        "ticker": result.symbol.symbol,
                        "exchange": result.symbol.exchange,
                        "currency": result.symbol.currency,
                    },
                )
            state["symbols"][symbol] = progress.cursor
            errors = json.loads(row["technical_errors"])
            errors.pop(symbol, None)
            db.execute(
                "UPDATE push_rules SET enabled=?,technical_state=?,technical_errors=?,evaluated_at=?,triggered_at=?,last_value=? WHERE id=?",
                (
                    int(progress.enabled),
                    json.dumps(state, separators=(",", ":")),
                    json.dumps(errors, ensure_ascii=False),
                    progress.evaluated,
                    progress.latest,
                    int(progress.latest is not None),
                    alert_id,
                ),
            )
            return {"id": alert_id, "enabled": progress.enabled}

    def record_price_error(self, alert_id, *, symbol, message, expected_version):
        self._record_feed_error(alert_id, "price", symbol, message, expected_version)

    def record_technical_error(self, alert_id, *, symbol, message, expected_version):
        self._record_feed_error(alert_id, "technical", symbol, message, expected_version)

    def _record_feed_error(self, alert_id, kind, symbol, message, expected_version):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.id=? AND r.enabled=1 AND d.enabled=1",
                (alert_id,),
            ).fetchone()
            if not row or row["version"] != expected_version:
                return
            rule = decode_rule(row["rule"])
            if rule.kind != kind or symbol not in rule_symbols(rule):
                return
            errors = json.loads(row["technical_errors"])
            if message:
                errors[symbol] = str(message)[:2000]
            elif symbol in errors:
                del errors[symbol]
            else:
                return
            db.execute(
                "UPDATE push_rules SET technical_errors=? WHERE id=?",
                (json.dumps(errors, ensure_ascii=False), alert_id),
            )
