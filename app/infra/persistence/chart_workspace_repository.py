"""Versioned workspace documents. Deliberately separate from research records."""
from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from app.domain.chart_workspace import WorkspaceDocument, WorkspaceWrite, WorkspaceConflict as WorkspaceConflict

class ChartWorkspaceStore:
    def __init__(self, root: Path | None = None):
        if root is None:
            from config import settings
            root = settings.CHART_WORKSPACE_DIR
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "workspace.sqlite3"
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS documents (
                    kind TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
                    version INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
                    readonly INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(kind,id));
                CREATE TABLE IF NOT EXISTS revisions (
                    kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
                    payload TEXT NOT NULL, PRIMARY KEY(kind,id,version));
                CREATE INDEX IF NOT EXISTS workspace_run_created ON documents
                    (CAST(json_extract(data,'$.created_at') AS INTEGER) DESC, id)
                    WHERE kind='runs' AND archived=0;
            """)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def document(row) -> WorkspaceDocument:
        return WorkspaceDocument(id=row["id"], name=row["name"], version=row["version"],
                                 data=json.loads(row["data"]), updated_at=row["updated_at"],
                                 readonly=bool(row["readonly"]))

    def list(self, kind: str) -> list[WorkspaceDocument]:
        with self.connect() as db:
            return [self.document(r) for r in db.execute(
                "SELECT * FROM documents WHERE kind=? AND archived=0 ORDER BY updated_at DESC,id", (kind,))]

    def run_page(self, *, query='', status=None, symbol=None, offset=0, limit=20):
        clauses, values = ["kind='runs'", 'archived=0'], []
        if query:
            escaped = query.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
            clauses.append("(name LIKE ? ESCAPE '\\' OR json_extract(data,'$.request.symbol') LIKE ? ESCAPE '\\')")
            values.extend(['%' + escaped + '%'] * 2)
        if status:
            clauses.append("json_extract(data,'$.status')=?")
            values.append(status)
        if symbol:
            clauses.append("json_extract(data,'$.request.symbol')=?")
            values.append(symbol)
        where = ' AND '.join(clauses)
        with self.connect() as db:
            db.execute('BEGIN')
            total = db.execute('SELECT COUNT(*) FROM documents WHERE ' + where, values).fetchone()[0]
            rows = db.execute('SELECT * FROM documents WHERE ' + where +
                " ORDER BY CAST(json_extract(data,'$.created_at') AS INTEGER) DESC,id LIMIT ? OFFSET ?", [*values, limit, offset]).fetchall()
            return [self.document(row) for row in rows], total

    def remove_runs(self, keys):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            for key in keys:
                db.execute("DELETE FROM revisions WHERE kind='runs' AND id=?", (key,))
                db.execute("DELETE FROM documents WHERE kind='runs' AND id=?", (key,))

    def get(self, kind: str, key: str, version: int | None = None) -> WorkspaceDocument:
        with self.connect() as db:
            if version is not None:
                row = db.execute("SELECT payload FROM revisions WHERE kind=? AND id=? AND version=?",
                                 (kind, key, version)).fetchone()
                if row:
                    return WorkspaceDocument.model_validate_json(row[0])
            else:
                row = db.execute("SELECT * FROM documents WHERE kind=? AND id=? AND archived=0", (kind, key)).fetchone()
                if row:
                    return self.document(row)
        raise KeyError(key)

    def put(self, kind: str, key: str, write: WorkspaceWrite, *, readonly=False) -> WorkspaceDocument:
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            return self._put(db, kind, key, write, readonly=readonly)

    def _put(self, db, kind, key, write, *, readonly=False):
        old = db.execute("SELECT * FROM documents WHERE kind=? AND id=?", (kind, key)).fetchone()
        if old and old["readonly"]:
            raise WorkspaceConflict("原版脚本只读，请另存副本")
        if old and old["archived"]:
            raise WorkspaceConflict("内容已归档，请另存副本")
        if (old["version"] if old else 0) != write.expected_version:
            raise WorkspaceConflict("内容已在另一窗口更新，请重新载入后保存；本地草稿仍保留")
        doc = WorkspaceDocument(id=key, name=write.name, data=write.data,
            version=write.expected_version + 1, updated_at=int(time.time() * 1000), readonly=readonly)
        db.execute("INSERT OR REPLACE INTO documents VALUES (?,?,?,?,?,?,?,0)",
            (kind, key, doc.name, doc.version, json.dumps(doc.data, ensure_ascii=False), doc.updated_at, int(readonly)))
        # Run progress is mutable status, not an editable user document. Saving
        # every progress tick as a revision duplicates reports indefinitely.
        if kind != "runs":
            db.execute("INSERT INTO revisions VALUES (?,?,?,?)", (kind, key, doc.version, doc.model_dump_json()))
        return doc

    def patch_run(self, key, values):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM documents WHERE kind='runs' AND id=? AND archived=0", (key,)).fetchone()
            if not row:
                raise KeyError(key)
            doc = self.document(row)
            if doc.data['status'] not in {'queued', 'loading', 'running'}:
                return doc
            doc.data.update(values)
            return self._put(db, 'runs', key, WorkspaceWrite(name=doc.name, data=doc.data, expected_version=doc.version))

    def migrate_run_progress(self):
        # Old percentages have no trustworthy phase/work denominator. Preserve
        # every report, but retire that scalar once at the storage boundary.
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("PRAGMA user_version").fetchone()[0] >= 1:
                return
            for row in db.execute("SELECT id,data FROM documents WHERE kind='runs'").fetchall():
                data = json.loads(row["data"])
                if "progress" not in data or isinstance(data["progress"], (int, float)):
                    data["progress"] = None
                    db.execute("UPDATE documents SET data=? WHERE kind='runs' AND id=?", (json.dumps(data, ensure_ascii=False), row["id"]))
            db.execute("PRAGMA user_version=1")

    def archive(self, kind: str, key: str, expected_version: int):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT readonly, version, archived FROM documents WHERE kind=? AND id=?", (kind, key)).fetchone()
            if not row:
                raise KeyError(key)
            if row["readonly"]:
                raise WorkspaceConflict("原版脚本只读")
            if row["archived"] or row["version"] != expected_version:
                raise WorkspaceConflict("内容已在另一窗口更新或归档，请重新载入")
            db.execute("UPDATE documents SET archived=1, version=version+1, updated_at=? WHERE kind=? AND id=?",
                       (int(time.time() * 1000), kind, key))

    def ensure_defaults(self, scripts, watchlist: WorkspaceWrite, *, retired_scripts=()):
        """Insert defaults atomically while retaining all user revisions and archives."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for key, write in scripts:
                if not db.execute("SELECT 1 FROM documents WHERE kind='scripts' AND id=?", (key,)).fetchone():
                    self._put(db, "scripts", key, write, readonly=True)
            for key in retired_scripts:
                db.execute("UPDATE documents SET archived=1 WHERE kind='scripts' AND id=? AND readonly=1", (key,))
            if not db.execute("SELECT 1 FROM documents WHERE kind='watchlists' AND archived=0").fetchone():
                key = "default"
                if db.execute("SELECT 1 FROM documents WHERE kind='watchlists' AND id=?", (key,)).fetchone():
                    from uuid import uuid4
                    key = uuid4().hex
                self._put(db, "watchlists", key, watchlist)
