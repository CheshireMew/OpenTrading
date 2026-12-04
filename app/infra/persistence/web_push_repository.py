"""Device-scoped price rules and a durable outbox, separate from research data."""

from __future__ import annotations

import hashlib
import hmac
import json
import sqlite3
import time
import base64
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from pathlib import Path
from uuid import uuid4

from app.domain.web_push import PushDeviceWrite, PushDeviceState, PushEvent, PushRuleState
from app.domain.web_push import PushPriceRule, PushTechnicalRule, rule_symbols, handoff_state, technical_spec
from app.domain.research_alerts import should_trigger
from app.domain.chart_workspace import WorkspaceConflict
from app.domain.alert_delivery import (
    AlertDeliveryState,
    AlertDeliveryPage,
    EmailVerificationState,
    email_address,
    AlertRemoteDelivery,
)


class PushDeviceNotFound(KeyError):
    pass


class WebPushRepository:
    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "web-push.sqlite3"
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS push_devices (
                    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, subscription TEXT NOT NULL,
                    revision INTEGER NOT NULL, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS push_rules (
                    id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
                    client_id TEXT NOT NULL, version INTEGER NOT NULL, rule TEXT NOT NULL,
                    enabled INTEGER NOT NULL, last_value REAL, evaluated_at INTEGER, triggered_at INTEGER,
                    UNIQUE(device,client_id));
                CREATE TABLE IF NOT EXISTS push_outbox (
                    id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
                    rule_id TEXT NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL,
                    delivered_at INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0,
                    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0);
                CREATE INDEX IF NOT EXISTS push_pending ON push_outbox(delivered_at,retry_at);
                CREATE INDEX IF NOT EXISTS push_device_events ON push_outbox(device,acknowledged,created_at);
                CREATE INDEX IF NOT EXISTS push_active_rules ON push_rules(enabled,device);
                CREATE TABLE IF NOT EXISTS push_symbols (symbol TEXT PRIMARY KEY,metadata TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS alert_deliveries (
                    id TEXT PRIMARY KEY,device TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
                    event_id TEXT NOT NULL REFERENCES push_outbox(id) ON DELETE CASCADE,rule_id TEXT NOT NULL,
                    channel TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
                    attempts INTEGER NOT NULL DEFAULT 0,max_attempts INTEGER NOT NULL DEFAULT 4,
                    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,retry_at INTEGER NOT NULL DEFAULT 0,
                    lease_until INTEGER NOT NULL DEFAULT 0,error TEXT NOT NULL DEFAULT '',UNIQUE(event_id,channel));
                CREATE INDEX IF NOT EXISTS alert_delivery_pending ON alert_deliveries(status,retry_at,lease_until);
                CREATE INDEX IF NOT EXISTS alert_delivery_device ON alert_deliveries(device,created_at,id);
                CREATE TABLE IF NOT EXISTS alert_email_verifications (
                    id TEXT PRIMARY KEY,device TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
                    email TEXT NOT NULL,code_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,verified_at INTEGER);
                CREATE INDEX IF NOT EXISTS alert_email_device ON alert_email_verifications(device,email,created_at);
                CREATE TABLE IF NOT EXISTS alert_source_receipts (source_id TEXT PRIMARY KEY,created_at INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS alert_delivery_metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(push_rules)")}
            for column in ("technical_state", "technical_errors"):
                if column not in columns:
                    db.execute(f"ALTER TABLE push_rules ADD COLUMN {column} TEXT NOT NULL DEFAULT '{{}}'")

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def digest(token: str):
        return hashlib.sha256(token.encode()).hexdigest()

    def authorize(self, db, device: str, token: str):
        row = db.execute("SELECT * FROM push_devices WHERE id=?", (device,)).fetchone()
        if row is None or not hmac.compare_digest(row["token_hash"], self.digest(token)):
            raise PushDeviceNotFound(device)
        return row

    def _state(self, db, device: str):
        row = db.execute("SELECT revision,enabled FROM push_devices WHERE id=?", (device,)).fetchone()
        return PushDeviceState(
            revision=row["revision"],
            enabled=bool(row["enabled"]),
            rules=[
                PushRuleState(
                    id=r["client_id"],
                    version=r["version"],
                    enabled=bool(r["enabled"]),
                    lastValue=r["last_value"],
                    lastTriggeredAt=r["triggered_at"],
                ).model_copy(
                    update={
                        "kind": json.loads(r["rule"]).get("kind", "price"),
                        "technicalState": r["technical_state"],
                        "technicalErrors": r["technical_errors"],
                    }
                )
                for r in db.execute("SELECT * FROM push_rules WHERE device=? ORDER BY client_id", (device,))
            ],
            events=[
                PushEvent.model_validate_json(r["event"])
                for r in db.execute(
                    "SELECT event FROM push_outbox WHERE device=? AND acknowledged=0 ORDER BY created_at,id LIMIT 200",
                    (device,),
                )
            ],
            verifiedEmails=[
                r[0]
                for r in db.execute(
                    "SELECT DISTINCT email FROM alert_email_verifications WHERE device=? AND verified_at IS NOT NULL",
                    (device,),
                )
            ],
            deliveries=[
                self._delivery_state(r)
                for r in db.execute(
                    "SELECT * FROM alert_deliveries WHERE device=? ORDER BY created_at DESC,id DESC LIMIT 200",
                    (device,),
                )
            ],
            pushActive=db.execute("SELECT subscription FROM push_devices WHERE id=?", (device,)).fetchone()[0]
            != "null",
        )

    def state(self, device: str, token: str):
        with self.connect() as db:
            db.execute("BEGIN")
            self.authorize(db, device, token)
            return self._state(db, device)

    def save(
        self,
        device: str,
        token: str,
        body: PushDeviceWrite,
        *,
        max_symbols=128,
        require_email_verification=False,
        symbols=None,
    ):
        handoffs = {rule.id: handoff_state(rule) for rule in body.rules if rule.kind == "technical"}
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            exists = db.execute("SELECT id FROM push_devices WHERE id=?", (device,)).fetchone()
            if exists:
                row = self.authorize(db, device, token)
                if row["revision"] != body.expectedRevision:
                    raise WorkspaceConflict("推送订阅已在另一页面更新，请重试")
            elif body.expectedRevision != 0:
                raise PushDeviceNotFound(device)
            for rule in body.rules:
                if rule.push and body.subscription is None:
                    raise ValueError("系统推送需要有效的浏览器订阅")
                if not rule.push and not (rule.remote and (rule.remote.email or rule.remote.webhook)):
                    raise ValueError("后台警报至少需要一个通知渠道")
                if (
                    rule.remote
                    and rule.remote.email
                    and require_email_verification
                    and not db.execute(
                        "SELECT 1 FROM alert_email_verifications WHERE device=? AND email=? AND verified_at IS NOT NULL",
                        (device, rule.remote.email),
                    ).fetchone()
                ):
                    raise ValueError("请先验证收件邮箱")
            other = [
                self._rule(row["rule"])
                for row in db.execute(
                    "SELECT r.rule FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.device!=? AND r.enabled=1 AND d.enabled=1",
                    (device,),
                )
            ]
            active_symbols = {symbol for rule in [*other, *body.rules] for symbol in rule_symbols(rule)}
            if len(active_symbols) > max_symbols:
                raise ValueError("推送监测容量已满，请减少品种后重试")
            if sum(len(rule_symbols(rule)) for rule in [*other, *body.rules] if rule.kind == "technical") > max_symbols:
                raise ValueError("后台技术警报监测容量已满，请减少规则或品种后重试")
            now = int(time.time() * 1000)
            db.execute(
                "INSERT INTO push_devices VALUES(?,?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET subscription=excluded.subscription,revision=excluded.revision,enabled=1,updated_at=excluded.updated_at",
                (
                    device,
                    self.digest(token),
                    body.subscription.model_dump_json() if body.subscription is not None else "null",
                    body.expectedRevision + 1,
                    now,
                ),
            )
            for symbol, metadata in (symbols or {}).items():
                db.execute(
                    "INSERT INTO push_symbols VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET metadata=excluded.metadata",
                    (symbol, json.dumps(metadata, ensure_ascii=False)),
                )
            retained = {rule.id for rule in body.rules}
            for old in db.execute("SELECT id,client_id FROM push_rules WHERE device=?", (device,)).fetchall():
                if old["client_id"] not in retained:
                    db.execute("DELETE FROM push_rules WHERE id=?", (old["id"],))
                    db.execute(
                        "UPDATE push_outbox SET delivered_at=COALESCE(delivered_at,?),acknowledged=1 WHERE device=? AND rule_id=?",
                        (now, device, old["client_id"]),
                    )
            for rule in body.rules:
                old = db.execute(
                    "SELECT * FROM push_rules WHERE device=? AND client_id=?", (device, rule.id)
                ).fetchone()
                if old and rule.version < old["version"]:
                    raise WorkspaceConflict("推送规则版本过旧，请刷新后重试")
                if old and rule.version == old["version"]:
                    # In particular, a stale browser snapshot cannot rearm a fired one-shot.
                    if json.loads(old["rule"]) != rule.model_dump():
                        # Baseline updates do not constitute an edited alert rule.
                        a, b = json.loads(old["rule"]), rule.model_dump()
                        a.pop("initialPrice", None)
                        b.pop("initialPrice", None)
                        a.setdefault("expiresAt", None)
                        a.setdefault("kind", "price")
                        a.setdefault("remote", None)
                        a.pop("push", None)
                        b.pop("push", None)
                        a.pop("technicalState", None)
                        b.pop("technicalState", None)
                        if a != b:
                            raise WorkspaceConflict("推送规则内容与版本不一致")
                    # Turning OS notifications on/off changes the destination,
                    # while the same condition keeps its committed cursor.
                    db.execute("UPDATE push_rules SET rule=? WHERE id=?", (rule.model_dump_json(), old["id"]))
                    continue
                identity = old["id"] if old else uuid4().hex
                db.execute(
                    "INSERT INTO push_rules(id,device,client_id,version,rule,enabled,last_value,evaluated_at,triggered_at,technical_state,technical_errors) VALUES(?,?,?,?,?,1,?,NULL,NULL,?,'{}') ON CONFLICT(id) DO UPDATE SET version=excluded.version,rule=excluded.rule,enabled=1,last_value=excluded.last_value,evaluated_at=NULL,triggered_at=NULL,technical_state=excluded.technical_state,technical_errors=excluded.technical_errors",
                    (
                        identity,
                        device,
                        rule.id,
                        rule.version,
                        rule.model_dump_json(),
                        getattr(rule, "initialPrice", None),
                        json.dumps(handoffs.get(rule.id, {}), separators=(",", ":")),
                    ),
                )
            for identity in body.acknowledged:
                db.execute("UPDATE push_outbox SET acknowledged=1 WHERE device=? AND id=?", (device, identity))
            # Retain pending deliveries, and a bounded recent reconciliation window.
            db.execute("DELETE FROM push_outbox WHERE acknowledged=1 AND created_at<?", (now - 7 * 86400000,))
            return self._state(db, device)

    def remove(self, device: str, token: str):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, device, token)
            db.execute("DELETE FROM push_devices WHERE id=?", (device,))

    def pause(self, device: str, token: str):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, device, token)
            db.execute("UPDATE push_devices SET enabled=0,revision=revision+1 WHERE id=?", (device,))
            return self._state(db, device)

    @staticmethod
    def _rule(encoded):
        value = json.loads(encoded)
        return (PushTechnicalRule if value.get("kind") == "technical" else PushPriceRule).model_validate(value)

    def list_enabled_alerts(self):
        with self.connect() as db:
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
        with self.connect() as db:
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
                self._enqueue(db, row, self._rule(row["rule"]), event, now)
            return {
                "id": alert_id,
                "enabled": enabled,
                "archivedAt": None,
                "lastValue": value,
                "lastTriggeredAt": evaluated_at if fired else None,
            }

    def record_technical_evaluation(self, alert_id, *, symbol, result, expected_version):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.id=? AND r.enabled=1 AND d.enabled=1",
                (alert_id,),
            ).fetchone()
            if not row or row["version"] != expected_version:
                return None
            rule = self._rule(row["rule"])
            if rule.kind != "technical" or symbol not in rule_symbols(rule):
                return None
            now = int(time.time() * 1000)
            if rule.expiresAt is not None and rule.expiresAt <= now:
                db.execute("UPDATE push_rules SET enabled=0 WHERE id=?", (alert_id,))
                return None
            state = json.loads(row["technical_state"])
            saved = state["symbols"][symbol]
            if result.through <= saved["through"]:
                return None
            last = saved.get("last_triggered")
            triggered = row["triggered_at"]
            enabled = True
            spec = technical_spec(rule)
            for event in result.alerts:
                if (
                    event.time <= saved["through"]
                    or event.time > result.through
                    or last is not None
                    and event.time - last < rule.cooldownMinutes * 60000
                ):
                    continue
                last = event.time
                triggered = max(triggered or 0, last)
                notification = PushEvent(
                    id=uuid4().hex,
                    kind="technical",
                    ruleId=rule.id,
                    ruleVersion=rule.version,
                    title=rule.name,
                    body=f"{symbol} · {spec.timeframe} · {event.title or event.type}"
                    + (f" · {event.message}" if event.message else ""),
                    symbol=symbol,
                    time=event.time,
                    price=event.price,
                    once=rule.once,
                    timeframe=spec.timeframe,
                    technicalType=spec.kind,
                    sourceEvent=event.model_dump(exclude_none=True),
                )
                self._enqueue(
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
                if rule.once:
                    enabled = False
                    break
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
            errors = json.loads(row["technical_errors"])
            errors.pop(symbol, None)
            db.execute(
                "UPDATE push_rules SET enabled=?,technical_state=?,technical_errors=?,evaluated_at=?,triggered_at=?,last_value=? WHERE id=?",
                (
                    int(enabled),
                    json.dumps(state, separators=(",", ":")),
                    json.dumps(errors, ensure_ascii=False),
                    result.through,
                    triggered,
                    1 if triggered else 0,
                    alert_id,
                ),
            )
            return {"id": alert_id, "enabled": enabled}

    def record_technical_error(self, alert_id, *, symbol, message, expected_version):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT r.* FROM push_rules r JOIN push_devices d ON d.id=r.device WHERE r.id=? AND r.enabled=1 AND d.enabled=1",
                (alert_id,),
            ).fetchone()
            if not row or row["version"] != expected_version:
                return
            rule = self._rule(row["rule"])
            if rule.kind != "technical" or symbol not in rule_symbols(rule):
                return
            errors = json.loads(row["technical_errors"])
            errors[symbol] = str(message)[:2000]
            db.execute(
                "UPDATE push_rules SET technical_errors=? WHERE id=?",
                (json.dumps(errors, ensure_ascii=False), alert_id),
            )

    def pending(self, now: int):
        with self.connect() as db:
            return [
                dict(row)
                for row in db.execute(
                    "SELECT o.*,d.subscription FROM push_outbox o JOIN push_devices d ON d.id=o.device WHERE o.delivered_at IS NULL AND o.retry_at<=? AND d.enabled=1 AND d.subscription!='null' ORDER BY o.created_at LIMIT 50",
                    (now,),
                )
            ]

    def delivered(self, identity: str, now: int):
        with self.connect() as db:
            db.execute("UPDATE push_outbox SET delivered_at=? WHERE id=?", (now, identity))

    def failed(self, identity: str, now: int, *, expired=False, subscription=None):
        with self.connect() as db:
            row = db.execute("SELECT device,attempts FROM push_outbox WHERE id=?", (identity,)).fetchone()
            if not row:
                return
            if expired:
                remote = any(
                    rule.remote and (rule.remote.email or rule.remote.webhook)
                    for rule in [
                        self._rule(r[0])
                        for r in db.execute("SELECT rule FROM push_rules WHERE device=?", (row["device"],))
                    ]
                )
                db.execute(
                    "UPDATE push_devices SET enabled=?,subscription='null' WHERE id=? AND (? IS NULL OR subscription=?)",
                    (int(remote), row["device"], subscription, subscription),
                )
            else:
                db.execute(
                    "UPDATE push_outbox SET attempts=attempts+1,retry_at=? WHERE id=?",
                    (now + min(300000, 5000 * 2 ** min(row["attempts"], 6)), identity),
                )

    def _enqueue(self, db, row, rule, event, now, metadata=None):
        event = event.model_copy(update={"createdAt": event.createdAt or now})
        stored = db.execute("SELECT metadata FROM push_symbols WHERE symbol=?", (event.symbol,)).fetchone()
        meta = metadata or (json.loads(stored[0]) if stored else {})
        db.execute(
            "INSERT INTO push_outbox(id,device,rule_id,event,created_at,delivered_at) VALUES(?,?,?,?,?,?)",
            (event.id, row["device"], rule.id, event.model_dump_json(), now, None if rule.push else now),
        )
        if not rule.remote:
            return
        destinations = [
            ("email", rule.remote.email),
            ("webhook", rule.remote.webhook.model_dump() if rule.remote.webhook else None),
        ]
        for channel, destination in destinations:
            if destination is None:
                continue
            payload = {"destination": destination, "event": event.model_dump(), "metadata": meta}
            db.execute(
                "INSERT INTO alert_deliveries(id,device,event_id,rule_id,channel,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                (
                    uuid4().hex,
                    row["device"],
                    event.id,
                    rule.id,
                    channel,
                    json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                    now,
                    now,
                ),
            )

    @staticmethod
    def _delivery_state(row):
        return AlertDeliveryState(
            id=row["id"],
            eventId=row["event_id"],
            ruleId=row["rule_id"],
            channel=row["channel"],
            status=row["status"],
            attempts=row["attempts"],
            error=row["error"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
            retryAt=row["retry_at"] if row["status"] == "pending" else None,
            title=json.loads(row["payload"])["event"]["title"],
        )

    def delivery_page(self, device, token, *, rule_id=None, before=None, limit=50):
        limit = max(1, min(100, limit))
        where = "device=?"
        values = [device]
        if rule_id:
            where += " AND rule_id=?"
            values.append(rule_id)
        if before:
            try:
                stamp, identity = json.loads(base64.urlsafe_b64decode(before + "=" * ((4 - len(before) % 4) % 4)))
                if not isinstance(stamp, int) or not isinstance(identity, str):
                    raise ValueError()
            except (ValueError, TypeError, UnicodeError):
                raise ValueError("发送记录游标无效") from None
            where += " AND (created_at<? OR (created_at=? AND id<?))"
            values.extend([stamp, stamp, identity])
        with self.connect() as db:
            self.authorize(db, device, token)
            rows = db.execute(
                "SELECT * FROM alert_deliveries WHERE " + where + " ORDER BY created_at DESC,id DESC LIMIT ?",
                [*values, limit + 1],
            ).fetchall()
            page = rows[:limit]
            cursor = (
                base64.urlsafe_b64encode(json.dumps([page[-1]["created_at"], page[-1]["id"]]).encode())
                .decode()
                .rstrip("=")
                if len(rows) > limit
                else None
            )
            return AlertDeliveryPage(items=[self._delivery_state(row) for row in page], nextCursor=cursor)

    def pending_remote(self, now):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT o.* FROM alert_deliveries o JOIN push_devices d ON d.id=o.device WHERE o.status='pending' AND o.retry_at<=? AND o.lease_until<=? AND d.enabled=1 ORDER BY o.created_at,o.id LIMIT 50",
                (now, now),
            ).fetchall()
            for row in rows:
                db.execute("UPDATE alert_deliveries SET lease_until=? WHERE id=?", (now + 60000, row["id"]))
            return [dict(row) for row in rows]

    def remote_sent(self, identity, now):
        with self.connect() as db:
            db.execute(
                "UPDATE alert_deliveries SET status='sent',attempts=attempts+1,error='',lease_until=0,updated_at=? WHERE id=? AND status='pending'",
                (now, identity),
            )

    def remote_failed(self, identity, now, *, message, retryable=False, retry_after=5):
        with self.connect() as db:
            row = db.execute("SELECT * FROM alert_deliveries WHERE id=?", (identity,)).fetchone()
            if not row or row["status"] != "pending":
                return
            again = retryable and row["attempts"] + 1 < row["max_attempts"]
            db.execute(
                "UPDATE alert_deliveries SET status=?,attempts=attempts+1,error=?,lease_until=0,retry_at=?,updated_at=? WHERE id=?",
                (
                    "pending" if again else "failed",
                    str(message)[:1000],
                    now + min(300, max(5, retry_after)) * 1000,
                    now,
                    identity,
                ),
            )

    def retry_delivery(self, device, token, identity):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, device, token)
            row = db.execute("SELECT * FROM alert_deliveries WHERE id=? AND device=?", (identity, device)).fetchone()
            if not row:
                raise PushDeviceNotFound(identity)
            if row["status"] != "failed":
                raise ValueError("该发送记录不需要重试")
            now = int(time.time() * 1000)
            db.execute(
                "UPDATE alert_deliveries SET status='pending',max_attempts=attempts+4,retry_at=0,lease_until=0,error='',updated_at=? WHERE id=?",
                (now, identity),
            )
            return self._delivery_state(db.execute("SELECT * FROM alert_deliveries WHERE id=?", (identity,)).fetchone())

    def begin_email_verification(self, device, token, email, code, *, global_limit=20):
        email = email_address(email)
        now = int(time.time() * 1000)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, device, token)
            recent = db.execute(
                "SELECT MAX(created_at),COUNT(*) FROM alert_email_verifications WHERE device=? AND created_at>?",
                (device, now - 3600000),
            ).fetchone()
            total = db.execute(
                "SELECT COUNT(*) FROM alert_email_verifications WHERE created_at>?", (now - 3600000,)
            ).fetchone()[0]
            if recent[1] >= 5 or recent[0] is not None and now - recent[0] < 60000 or total >= global_limit:
                raise ValueError("验证邮件发送过于频繁，请稍后重试")
            identity = uuid4().hex
            digest = self.digest(identity + ":" + code)
            db.execute(
                "INSERT INTO alert_email_verifications(id,device,email,code_hash,created_at,expires_at) VALUES(?,?,?,?,?,?)",
                (identity, device, email, digest, now, now + 600000),
            )
            return EmailVerificationState(id=identity, email=email, expiresAt=now + 600000)

    def confirm_email(self, device, token, identity, code):
        error = None
        now = int(time.time() * 1000)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, device, token)
            row = db.execute(
                "SELECT * FROM alert_email_verifications WHERE device=? AND id=?", (device, identity)
            ).fetchone()
            if not row or row["expires_at"] <= now or row["attempts"] >= 5:
                error = "验证码已过期或尝试次数过多，请重新发送"
            elif not hmac.compare_digest(row["code_hash"], self.digest(identity + ":" + code)):
                db.execute("UPDATE alert_email_verifications SET attempts=attempts+1 WHERE id=?", (identity,))
                error = "验证码不正确"
            else:
                db.execute("UPDATE alert_email_verifications SET verified_at=? WHERE id=?", (now, identity))
            state = self._state(db, device)
        if error:
            raise ValueError(error)
        return state

    def local_cursor(self):
        with self.connect() as db:
            row = db.execute("SELECT value FROM alert_delivery_metadata WHERE key='local-cursor'").fetchone()
            return datetime.fromisoformat(row[0]) if row else datetime(1970, 1, 1)

    def import_local_events(self, events):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            now = int(time.time() * 1000)
            for item in events:
                if db.execute("SELECT 1 FROM alert_source_receipts WHERE source_id=?", (item["id"],)).fetchone():
                    continue
                payload = item["payload"]
                device = payload.get("deliveryDevice")
                owner = db.execute("SELECT * FROM push_devices WHERE id=? AND enabled=1", (device,)).fetchone()
                if owner:
                    raw = payload.get("delivery") or {}
                    remote = (
                        AlertRemoteDelivery.model_validate_json(raw)
                        if isinstance(raw, str)
                        else AlertRemoteDelivery.model_validate(raw)
                    )
                    channels = payload.get("notificationChannels", [])
                    remote = remote.model_copy(
                        update={
                            "email": remote.email if "email" in channels else None,
                            "webhook": remote.webhook if "webhook" in channels else None,
                        }
                    )
                    registered = db.execute(
                        "SELECT rule FROM push_rules WHERE device=? AND client_id=? AND version=?",
                        (device, item["entityId"], payload.get("ruleVersion", 1)),
                    ).fetchone()
                    push = (
                        self._rule(registered[0]).push if registered else bool(payload.get("deliveryPush"))
                    ) and owner["subscription"] != "null"
                    target = SimpleNamespace(id=item["entityId"], push=push, remote=remote)
                    stamp = item["occurredAt"]
                    stamp = stamp.replace(tzinfo=timezone.utc) if stamp.tzinfo is None else stamp
                    created = item["createdAt"].replace(tzinfo=timezone.utc)
                    event = PushEvent(
                        id=hashlib.sha256(("local:" + item["id"] + ":" + device).encode()).hexdigest()[:32],
                        ruleId=item["entityId"],
                        ruleVersion=payload.get("ruleVersion", 1),
                        title=item["title"],
                        body=item["body"],
                        symbol=payload.get("chartSymbolId") or item["symbol"],
                        time=int(stamp.timestamp() * 1000),
                        price=(payload.get("sourceEvent") or {}).get("price")
                        if payload.get("metric") == "chart_technical"
                        else payload.get("value"),
                        once=False,
                        createdAt=int(created.timestamp() * 1000),
                        kind="technical" if payload.get("metric") == "chart_technical" else "price",
                        sourceEvent=payload.get("sourceEvent"),
                        timeframe=payload.get("timeframe"),
                        technicalType=payload.get("technicalType"),
                    )
                    self._enqueue(db, {"device": device}, target, event, now)
                db.execute("INSERT INTO alert_source_receipts VALUES(?,?)", (item["id"], now))
            if events:
                value = events[-1]["createdAt"].isoformat()
                db.execute(
                    "INSERT INTO alert_delivery_metadata VALUES('local-cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (value,),
                )
