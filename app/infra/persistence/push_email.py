"""Email verification per device."""

from __future__ import annotations
import hmac
import time
from uuid import uuid4
from app.domain.alert_delivery import EmailVerificationState, email_address
from app.infra.persistence.push_database import PushDatabase


class PushEmailStore:
    def __init__(self, database: PushDatabase, read_state):
        self.database = database
        self.read_state = read_state

    def begin_email_verification(self, device, token, email, code, *, global_limit=20):
        email = email_address(email)
        now = int(time.time() * 1000)
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.database.authorize(db, device, token)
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
            digest = self.database.digest(identity + ":" + code)
            db.execute(
                "INSERT INTO alert_email_verifications(id,device,email,code_hash,created_at,expires_at) VALUES(?,?,?,?,?,?)",
                (identity, device, email, digest, now, now + 600000),
            )
            return EmailVerificationState(id=identity, email=email, expiresAt=now + 600000)

    def confirm_email(self, device, token, identity, code):
        error = None
        now = int(time.time() * 1000)
        with self.database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.database.authorize(db, device, token)
            row = db.execute(
                "SELECT * FROM alert_email_verifications WHERE device=? AND id=?", (device, identity)
            ).fetchone()
            if not row or row["expires_at"] <= now or row["attempts"] >= 5:
                error = "验证码已过期或尝试次数过多，请重新发送"
            elif not hmac.compare_digest(row["code_hash"], self.database.digest(identity + ":" + code)):
                db.execute("UPDATE alert_email_verifications SET attempts=attempts+1 WHERE id=?", (identity,))
                error = "验证码不正确"
            else:
                db.execute("UPDATE alert_email_verifications SET verified_at=? WHERE id=?", (now, identity))
            state = self.read_state(db, device)
        if error:
            raise ValueError(error)
        return state
