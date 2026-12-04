"""Immutable encrypted chunks and an atomic compare-and-swap snapshot pointer."""

import hashlib
import hmac
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from app.domain.personal_sync import (
    PersonalSyncCommit,
    PersonalSyncState,
    PersonalSyncLimits,
    PersonalSyncNotFound,
    PersonalSyncConflict,
    PersonalSyncLimit,
    encrypted_bytes,
    MAX_SYNC_BLOB_BYTES,
    MAX_SYNC_MANIFEST_BYTES,
    MAX_SYNC_BLOBS,
)


class PersonalSyncRepository:
    def __init__(self, root: Path, *, max_vault_bytes=256 * 1024 * 1024, max_total_bytes=2 * 1024**3, max_vaults=128):
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "personal-sync.sqlite3"
        self.max_vault_bytes, self.max_total_bytes, self.max_vaults = max_vault_bytes, max_total_bytes, max_vaults
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS sync_vaults(
                    id TEXT PRIMARY KEY,token_hash TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,
                    manifest TEXT,manifest_bytes INTEGER NOT NULL DEFAULT 0,bytes_used INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS sync_blobs(
                    vault TEXT NOT NULL REFERENCES sync_vaults(id) ON DELETE CASCADE,id TEXT NOT NULL,
                    data TEXT NOT NULL,size INTEGER NOT NULL,touched_at INTEGER NOT NULL,PRIMARY KEY(vault,id));
                CREATE TABLE IF NOT EXISTS sync_references(
                    vault TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(vault,id),
                    FOREIGN KEY(vault,id) REFERENCES sync_blobs(vault,id) ON DELETE CASCADE);
                CREATE INDEX IF NOT EXISTS sync_blob_age ON sync_blobs(touched_at);
            """)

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
    def digest(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def authorize(self, db, vault, token):
        row = db.execute("SELECT * FROM sync_vaults WHERE id=?", (vault,)).fetchone()
        if row is None or not hmac.compare_digest(row["token_hash"], self.digest(token)):
            raise PersonalSyncNotFound(vault)
        return row

    @staticmethod
    def _state(row):
        return PersonalSyncState(
            revision=row["revision"], manifest=row["manifest"], updatedAt=row["updated_at"], bytesUsed=row["bytes_used"]
        )

    def limits(self):
        return PersonalSyncLimits(maxVaultBytes=self.max_vault_bytes)

    def create(self, vault, token):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM sync_vaults WHERE id=?", (vault,)).fetchone():
                return self._state(self.authorize(db, vault, token))
            if db.execute("SELECT COUNT(*) FROM sync_vaults").fetchone()[0] >= self.max_vaults:
                raise PersonalSyncLimit("同步空间数量已满")
            db.execute(
                "INSERT INTO sync_vaults(id,token_hash,updated_at) VALUES(?,?,?)",
                (vault, self.digest(token), int(time.time() * 1000)),
            )
            return self._state(self.authorize(db, vault, token))

    def state(self, vault, token):
        with self.connect() as db:
            return self._state(self.authorize(db, vault, token))

    @staticmethod
    def collect(db, now):
        # Keep old snapshots readable by in-flight clients for a day.
        db.execute(
            """DELETE FROM sync_blobs WHERE touched_at<? AND NOT EXISTS(
            SELECT 1 FROM sync_references r WHERE r.vault=sync_blobs.vault AND r.id=sync_blobs.id)""",
            (now - 86400000,),
        )

    def put_blob(self, vault, token, identity, data):
        raw = encrypted_bytes(data, MAX_SYNC_BLOB_BYTES)
        if hashlib.sha256(raw).hexdigest() != identity:
            raise ValueError("同步数据块校验不一致")
        now = int(time.time() * 1000)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            self.authorize(db, vault, token)
            self.collect(db, now)
            old = db.execute("SELECT 1 FROM sync_blobs WHERE vault=? AND id=?", (vault, identity)).fetchone()
            if old:
                db.execute("UPDATE sync_blobs SET touched_at=? WHERE vault=? AND id=?", (now, vault, identity))
                return
            count, size = db.execute(
                "SELECT COUNT(*),COALESCE(SUM(size),0) FROM sync_blobs WHERE vault=?", (vault,)
            ).fetchone()
            total = (
                db.execute("SELECT COALESCE(SUM(size),0) FROM sync_blobs").fetchone()[0]
                + db.execute("SELECT COALESCE(SUM(manifest_bytes),0) FROM sync_vaults").fetchone()[0]
            )
            if (
                count >= MAX_SYNC_BLOBS * 2
                or size + len(raw) > self.max_vault_bytes * 2
                or total + len(raw) > self.max_total_bytes
            ):
                raise PersonalSyncLimit("同步空间已满，本机数据仍保留")
            db.execute("INSERT INTO sync_blobs VALUES(?,?,?,?,?)", (vault, identity, data, len(raw), now))

    def get_blob(self, vault, token, identity):
        with self.connect() as db:
            self.authorize(db, vault, token)
            row = db.execute("SELECT data FROM sync_blobs WHERE vault=? AND id=?", (vault, identity)).fetchone()
            if row is None:
                raise PersonalSyncNotFound(identity)
            return row[0]

    def commit(self, vault, token, write: PersonalSyncCommit):
        raw = encrypted_bytes(write.manifest, MAX_SYNC_MANIFEST_BYTES)
        now = int(time.time() * 1000)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = self.authorize(db, vault, token)
            prior = {row[0] for row in db.execute("SELECT id FROM sync_references WHERE vault=?", (vault,))}
            if old["manifest"] == write.manifest and prior == set(write.blobs):
                return self._state(old)
            if old["revision"] != write.expectedRevision:
                raise PersonalSyncConflict("同步内容已更新，请重新合并后重试")
            sizes = {
                row["id"]: row["size"] for row in db.execute("SELECT id,size FROM sync_blobs WHERE vault=?", (vault,))
            }
            if any(key not in sizes for key in write.blobs):
                raise ValueError("同步数据块尚未全部上传，请重试")
            size = len(raw) + sum(sizes[key] for key in write.blobs)
            if size > self.max_vault_bytes:
                raise PersonalSyncLimit("同步数据超过空间上限，本机数据仍保留")
            total = (
                db.execute("SELECT COALESCE(SUM(size),0) FROM sync_blobs").fetchone()[0]
                + db.execute("SELECT COALESCE(SUM(manifest_bytes),0) FROM sync_vaults").fetchone()[0]
                - old["manifest_bytes"]
                + len(raw)
            )
            if total > self.max_total_bytes:
                raise PersonalSyncLimit("同步服务空间已满，本机数据仍保留")
            db.execute(
                "UPDATE sync_blobs SET touched_at=? WHERE vault=? AND id IN (SELECT id FROM sync_references WHERE vault=?)",
                (now, vault, vault),
            )
            db.execute("DELETE FROM sync_references WHERE vault=?", (vault,))
            db.executemany("INSERT INTO sync_references VALUES(?,?)", [(vault, key) for key in write.blobs])
            db.execute(
                "UPDATE sync_vaults SET revision=revision+1,manifest=?,manifest_bytes=?,bytes_used=?,updated_at=? WHERE id=?",
                (write.manifest, len(raw), size, now, vault),
            )
            return self._state(self.authorize(db, vault, token))

    def remove(self, vault, token, expected_revision):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self.authorize(db, vault, token)
            if row["revision"] != expected_revision:
                raise PersonalSyncConflict("同步内容已更新，请刷新后重试")
            db.execute("DELETE FROM sync_vaults WHERE id=?", (vault,))
