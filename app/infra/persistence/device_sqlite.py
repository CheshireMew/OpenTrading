"""Short-lived transactions for device-local SQLite stores."""

import hashlib
import sqlite3
from contextlib import contextmanager
from pathlib import Path


class DeviceDatabase:
    def __init__(self, path: Path):
        self.path = path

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
