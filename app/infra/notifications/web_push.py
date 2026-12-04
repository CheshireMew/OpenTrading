"""VAPID identity and the Web Push transport, independent of alert orchestration."""

import base64
import hashlib
import json
import threading
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import webpush


class WebPushClient:
    def __init__(self, path: Path, subject: str):
        self.path, self.subject, self.lock = path, subject, threading.Lock()

    def public_key(self):
        with self.lock:
            if not self.path.exists():
                key = ec.generate_private_key(ec.SECP256R1())
                encoded = key.private_bytes(
                    serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
                )
                try:
                    with self.path.open("xb") as target:
                        target.write(encoded)
                except FileExistsError:
                    pass
            key = serialization.load_pem_private_key(self.path.read_bytes(), password=None)
            public = key.public_key().public_bytes(
                serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
            )
            return base64.urlsafe_b64encode(public).rstrip(b"=").decode()

    def send(self, row):
        event = json.loads(row["event"])
        identity = row["device"] + event["ruleId"] + (event["id"] if event.get("kind") == "technical" else "")
        topic = base64.urlsafe_b64encode(hashlib.sha256(identity.encode()).digest()).decode()[:32]
        # Persist the full signal for reconciliation; the encrypted OS message
        # must stay below the push service's payload limit, even for long Pine text.
        notification = {
            key: event[key]
            for key in ("id", "ruleId", "ruleVersion", "symbol", "time", "price", "kind")
            if key in event
        }
        for key, size in [("title", 240), ("body", 1600)]:
            text = event.get(key) or ""
            encoded = text.encode("utf-8")
            notification[key] = encoded[:size].decode("utf-8", "ignore") + ("…" if len(encoded) > size else "")
        return webpush(
            subscription_info=json.loads(row["subscription"]),
            data=json.dumps(notification, ensure_ascii=False, separators=(",", ":")),
            vapid_private_key=str(self.path),
            vapid_claims={"sub": self.subject},
            headers={"Topic": topic, "Urgency": "high"},
            ttl=86400,
            timeout=15,
        )
