"""Register devices and reconcile rule revisions."""

from __future__ import annotations
import json
import time
from uuid import uuid4
from app.domain.web_push import PushDeviceWrite, PushDeviceState, PushEvent, PushRuleState
from app.domain.web_push import rule_symbols, handoff_state
from app.domain.chart_workspace import WorkspaceConflict
from app.infra.persistence.push_database import PushDatabase, PushDeviceNotFound, delivery_state, decode_rule


class PushDeviceStore:
    def __init__(self, database: PushDatabase):
        self.database = database

    def read_state(self, db, device: str):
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
                delivery_state(r)
                for r in db.execute(
                    "SELECT * FROM alert_deliveries WHERE device=? ORDER BY created_at DESC,id DESC LIMIT 200",
                    (device,),
                )
            ],
            pushActive=db.execute("SELECT subscription FROM push_devices WHERE id=?", (device,)).fetchone()[0]
            != "null",
        )

    def state(self, device: str, token: str):
        with self.database.connect() as db:
            db.execute("BEGIN")
            self.database.authorize(db, device, token)
            return self.read_state(db, device)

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
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            exists = db.execute("SELECT id FROM push_devices WHERE id=?", (device,)).fetchone()
            if exists:
                row = self.database.authorize(db, device, token)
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
                decode_rule(row["rule"])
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
                    self.database.digest(token),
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
            return self.read_state(db, device)

    def remove(self, device: str, token: str):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.database.authorize(db, device, token)
            db.execute("DELETE FROM push_devices WHERE id=?", (device,))

    def pause(self, device: str, token: str):
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.database.authorize(db, device, token)
            db.execute("UPDATE push_devices SET enabled=0,revision=revision+1 WHERE id=?", (device,))
            return self.read_state(db, device)
