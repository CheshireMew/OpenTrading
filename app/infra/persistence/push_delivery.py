"""Local delivery import, durable outbox and delivery attempts."""

from __future__ import annotations
import hashlib
import json
import time
import base64
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4
from app.domain.web_push import PushEvent
from app.domain.alert_delivery import AlertDeliveryPage, AlertRemoteDelivery
from app.infra.persistence.push_database import PushDatabase, PushDeviceNotFound, delivery_state, decode_rule


class PushDeliveryStore:
    def __init__(self, database: PushDatabase):
        self.database = database

    def pending(self, now: int):
        with self.database.connect() as db:
            return [
                dict(row)
                for row in db.execute(
                    "SELECT o.*,d.subscription FROM push_outbox o JOIN push_devices d ON d.id=o.device WHERE o.delivered_at IS NULL AND o.retry_at<=? AND d.enabled=1 AND d.subscription!='null' ORDER BY o.created_at LIMIT 50",
                    (now,),
                )
            ]

    def delivered(self, identity: str, now: int):
        with self.database.connect() as db:
            db.execute("UPDATE push_outbox SET delivered_at=? WHERE id=?", (now, identity))

    def failed(self, identity: str, now: int, *, expired=False, subscription=None):
        with self.database.connect() as db:
            row = db.execute("SELECT device,attempts FROM push_outbox WHERE id=?", (identity,)).fetchone()
            if not row:
                return
            if expired:
                remote = any(
                    rule.remote and (rule.remote.email or rule.remote.webhook)
                    for rule in [
                        decode_rule(r[0])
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

    def enqueue(self, db, row, rule, event, now, metadata=None):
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
        with self.database.connect() as db:
            self.database.authorize(db, device, token)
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
            return AlertDeliveryPage(items=[delivery_state(row) for row in page], nextCursor=cursor)

    def pending_remote(self, now):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT o.* FROM alert_deliveries o JOIN push_devices d ON d.id=o.device WHERE o.status='pending' AND o.retry_at<=? AND o.lease_until<=? AND d.enabled=1 ORDER BY o.created_at,o.id LIMIT 50",
                (now, now),
            ).fetchall()
            for row in rows:
                db.execute("UPDATE alert_deliveries SET lease_until=? WHERE id=?", (now + 60000, row["id"]))
            return [dict(row) for row in rows]

    def remote_sent(self, identity, now):
        with self.database.connect() as db:
            db.execute(
                "UPDATE alert_deliveries SET status='sent',attempts=attempts+1,error='',lease_until=0,updated_at=? WHERE id=? AND status='pending'",
                (now, identity),
            )

    def remote_failed(self, identity, now, *, message, retryable=False, retry_after=5):
        with self.database.connect() as db:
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
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.database.authorize(db, device, token)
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
            return delivery_state(db.execute("SELECT * FROM alert_deliveries WHERE id=?", (identity,)).fetchone())

    @staticmethod
    def _position(db):
        state = dict(db.execute("SELECT key, value FROM alert_delivery_metadata WHERE key LIKE 'local-%'"))
        epoch = datetime(1970, 1, 1), ""
        # Legacy installations have a timestamp only. Re-read that timestamp once.
        forward = (datetime.fromisoformat(state["local-cursor"]), state.get("local-cursor-id", "")) \
            if "local-cursor" in state else epoch
        if "local-recheck" not in state:
            return forward, epoch, forward
        stamp, identity, end, last = json.loads(state["local-recheck"])
        return forward, (datetime.fromisoformat(stamp), identity), (datetime.fromisoformat(end), last)

    def local_cursor(self):
        with self.database.connect() as db:
            return self._position(db)

    def import_local_events(self, events, *, recheck_until=None, finished=False):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            now = int(time.time() * 1000)
            known = set()
            if events:
                placeholders = ",".join("?" for _ in events)
                known = {row[0] for row in db.execute(
                    f"SELECT source_id FROM alert_source_receipts WHERE source_id IN ({placeholders})",
                    [item["id"] for item in events],
                )}
            for item in events:
                if item["id"] in known:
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
                        decode_rule(registered[0]).push if registered else bool(payload.get("deliveryPush"))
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
                    self.enqueue(db, {"device": device}, target, event, now)
                db.execute("INSERT INTO alert_source_receipts VALUES(?,?)", (item["id"], now))
                known.add(item["id"])
            # Receipts, queued notifications and the page boundary commit together.
            if recheck_until is not None and finished:
                db.execute("DELETE FROM alert_delivery_metadata WHERE key='local-recheck'")
            elif events:
                stamp, identity = events[-1]["createdAt"], events[-1]["id"]
                if recheck_until is not None:
                    end, last = recheck_until
                    values = [("local-recheck", json.dumps([stamp.isoformat(), identity, end.isoformat(), last]))]
                elif (stamp, identity) > self._position(db)[0]:
                    values = [("local-cursor", stamp.isoformat()), ("local-cursor-id", identity)]
                else:
                    return
                db.executemany(
                    "INSERT INTO alert_delivery_metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    values,
                )
