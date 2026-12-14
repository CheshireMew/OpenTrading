"""Schema, device authorization and stored push row decoding."""

from __future__ import annotations
import hmac
import json
from pathlib import Path
from app.domain.web_push import PushPriceRule, PushTechnicalRule
from app.domain.alert_delivery import AlertDeliveryState
from app.infra.persistence.device_sqlite import DeviceDatabase


class PushDeviceNotFound(KeyError):
    pass


class PushDatabase(DeviceDatabase):
    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True)
        super().__init__(root / "web-push.sqlite3")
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

    def authorize(self, db, device: str, token: str):
        row = db.execute("SELECT * FROM push_devices WHERE id=?", (device,)).fetchone()
        if row is None or not hmac.compare_digest(row["token_hash"], self.digest(token)):
            raise PushDeviceNotFound(device)
        return row

def decode_rule(encoded):
    value = json.loads(encoded)
    return (PushTechnicalRule if value.get("kind") == "technical" else PushPriceRule).model_validate(value)

def delivery_state(row):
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
