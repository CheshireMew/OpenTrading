"""Bounded local cache of closed Binance bars. The exchange remains authoritative."""
from __future__ import annotations

import json
import sqlite3
import zlib
from contextlib import closing
from pathlib import Path


class BinanceWindowStore:
    def __init__(self, path: Path, *, read_history=None):
        self.path = path
        self.read_history = read_history
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS windows (
                pair TEXT PRIMARY KEY, last_open INTEGER NOT NULL, payload BLOB NOT NULL
            )""")
            db.execute("CREATE INDEX IF NOT EXISTS window_age ON windows(last_open)")

    def read(self, key: str, after: int) -> dict | None:
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT payload FROM windows WHERE pair=? AND last_open>?", (key, after)).fetchone()
        return json.loads(zlib.decompress(row[0])) if row else None

    def save(self, key: str, last_open: int, payload: dict) -> None:
        packed = zlib.compress(json.dumps(payload, separators=(",", ":"), allow_nan=False).encode(), 1)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""INSERT INTO windows VALUES (?, ?, ?)
                ON CONFLICT(pair) DO UPDATE SET last_open=excluded.last_open, payload=excluded.payload
                WHERE excluded.last_open >= windows.last_open""", (key, last_open, packed))
            # A linkage backfill must not evict the warm score/chart windows.
            db.execute("""DELETE FROM windows WHERE pair IN
                (SELECT pair FROM windows WHERE (pair LIKE 'link:%') = ?
                 ORDER BY last_open DESC LIMIT -1 OFFSET 1500)""", (key.startswith("link:"),))
