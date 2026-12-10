"""Bounded local snapshots of shared server responses, separate from user records."""
from __future__ import annotations

from dataclasses import dataclass
from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3
import zlib


@dataclass(frozen=True)
class RemoteSnapshot:
    content: bytes | None
    headers: dict[str, str]
    updated_at: float
    attempted_at: float
    error: str | None


class RemoteDataCache:
    def __init__(self, path: Path, *, max_bytes: int = 64 * 1024**2):
        self.path, self.max_bytes = path, max_bytes
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as database:
            database.execute("PRAGMA auto_vacuum=FULL")
            database.execute("""CREATE TABLE IF NOT EXISTS snapshots (
                key TEXT PRIMARY KEY, content BLOB, headers TEXT NOT NULL DEFAULT '{}',
                updated_at REAL NOT NULL DEFAULT 0, attempted_at REAL NOT NULL, error TEXT)""")

    @contextmanager
    def _connect(self):
        database = sqlite3.connect(self.path, timeout=10)
        try:
            with database:
                yield database
        finally:
            database.close()

    def get(self, key: str) -> RemoteSnapshot | None:
        with self._connect() as database:
            row = database.execute(
                "SELECT content, headers, updated_at, attempted_at, error FROM snapshots WHERE key=?", (key,)
            ).fetchone()
        return None if row is None else RemoteSnapshot(
            zlib.decompress(row[0]) if row[0] is not None else None, json.loads(row[1]), *row[2:])

    def save(self, key: str, content: bytes, headers: dict[str, str], now: float) -> None:
        packed = zlib.compress(content, level=1)
        if len(packed) > self.max_bytes:
            return
        with self._connect() as database:
            database.execute("""INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, NULL)
                ON CONFLICT(key) DO UPDATE SET content=excluded.content, headers=excluded.headers,
                updated_at=excluded.updated_at, attempted_at=excluded.attempted_at, error=NULL""",
                (key, packed, json.dumps(headers), now, now))
            self._trim(database)

    def failed(self, key: str, message: str, now: float) -> None:
        with self._connect() as database:
            database.execute("""INSERT INTO snapshots (key, attempted_at, error) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at, error=excluded.error""",
                (key, now, message))
            self._trim(database)

    def _trim(self, database):
        # Bound both response bytes and failed/empty keys. Eviction never touches the application DB.
        rows = database.execute(
            "SELECT key, COALESCE(length(content),0) FROM snapshots ORDER BY attempted_at DESC"
        ).fetchall()
        used = 0
        for index, (key, size) in enumerate(rows):
            used += size
            if used > self.max_bytes or index >= 512:
                database.execute("DELETE FROM snapshots WHERE key=?", (key,))
