"""Index immutable run snapshots once; serve subsequent pages with indexed reads."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path


class PineRecordStore:
    def __init__(self, folder: Path):
        self.folder = folder
        self.path = folder / "records.sqlite3"

    def consume_report(self, stream):
        """Commit streamed results once, without keeping duplicate JSON files."""
        counts = {key: 0 for key in ("equity", "trades", "open_trades", "orders", "fills", "warnings")}
        completed = None
        with sqlite3.connect(self.path, timeout=30) as db:
            db.execute("CREATE TABLE IF NOT EXISTS records(kind TEXT, ordinal INTEGER, payload TEXT, PRIMARY KEY(kind,ordinal))")
            db.execute("CREATE TABLE IF NOT EXISTS totals(kind TEXT PRIMARY KEY, count INTEGER NOT NULL)")
            for line in stream:
                if not line.startswith(b"OPENTRADING_REPORT\t"):
                    continue
                frame = json.loads(line.split(b"\t", 1)[1])
                kind = frame["kind"]
                if kind == "summary":
                    completed = (frame["summary"], frame["provenance"])
                elif kind in counts:
                    offset = counts[kind]
                    db.executemany("INSERT INTO records VALUES(?,?,?)", (
                        (kind, offset + index, json.dumps(row, ensure_ascii=False, allow_nan=False))
                        for index, row in enumerate(frame["items"])))
                    counts[kind] += len(frame["items"])
                else:
                    raise ValueError("回测报告包含未知记录类型")
            if completed is None:
                raise ValueError("回测进程未返回完整报告")
            db.executemany("INSERT INTO totals VALUES(?,?)", counts.items())
        return completed

    def _bar_page(self, db, offset, limit):
        # The worker uses this fixed sidecar, never an arbitrary input path.
        # Index byte offsets once so paging doesn't duplicate the snapshot.
        source = self.folder / "bars.ndjson"
        if not source.is_file() or source.is_symlink():
            raise ValueError("回测行情快照文件不可用")
        stat = source.stat()
        identity = f"{stat.st_size}:{stat.st_mtime_ns}"
        previous = db.execute("SELECT identity FROM sources WHERE name='bars.ndjson'").fetchone()
        with source.open("rb") as stream:
            if not previous or previous[0] != identity:
                db.execute("CREATE TABLE IF NOT EXISTS bar_offsets(ordinal INTEGER PRIMARY KEY, position INTEGER)")
                db.execute("DELETE FROM bar_offsets")

                def offsets():
                    position = ordinal = 0
                    for line in stream:
                        if line.strip():
                            yield ordinal, position
                            ordinal += 1
                        position += len(line)

                db.executemany("INSERT INTO bar_offsets VALUES(?,?)", offsets())
                db.execute("INSERT OR REPLACE INTO sources VALUES('bars.ndjson',?)", (identity,))
                db.execute("INSERT OR REPLACE INTO totals SELECT 'bars',count(*) FROM bar_offsets")
            total = db.execute("SELECT count FROM totals WHERE kind='bars'").fetchone()[0]
            positions = db.execute("SELECT position FROM bar_offsets WHERE ordinal>=? ORDER BY ordinal LIMIT ?",
                                   (offset, limit))
            items = []
            for (position,) in positions:
                stream.seek(position)
                items.append(json.loads(stream.readline()))
            return {"items": items, "total": total, "offset": offset}

    def _index_snapshot(self, db, name: str) -> bool:
        """Index a changed snapshot and remember whether bars live in the sidecar."""
        source = self.folder / f"{name}.json"
        if not source.is_file():
            return False
        stat = source.stat()
        # Earlier indexes treated external bars and absent order details as empty lists.
        identity = f"v2:{stat.st_size}:{stat.st_mtime_ns}"
        previous = db.execute("SELECT identity FROM sources WHERE name=?", (name,)).fetchone()
        if previous and previous[0] in (identity, identity + ":ndjson"):
            return previous[0].endswith(":ndjson")

        payload = json.loads(source.read_text(encoding="utf-8"))
        external = name == "input" and bool(payload.get("bars_file"))
        if external:
            identity += ":ndjson"
        db.execute("INSERT OR REPLACE INTO sources VALUES(?,?)", (name, identity))
        if name == "input":
            db.execute("DELETE FROM sources WHERE name='bars.ndjson'")
            groups = {"bars": None if external else payload.get("bars", [])}
        else:
            groups = {key: payload.get(key) for key in ("equity", "trades", "open_trades", "orders", "fills", "warnings")}
        for key, rows in groups.items():
            db.execute("DELETE FROM records WHERE kind=?", (key,))
            if rows is None:
                db.execute("DELETE FROM totals WHERE kind=?", (key,))
                continue
            db.executemany("INSERT INTO records VALUES(?,?,?)", (
                (key, index, json.dumps(row, ensure_ascii=False, allow_nan=False)) for index, row in enumerate(rows)
            ))
            db.execute("INSERT OR REPLACE INTO totals VALUES(?,?)", (key, len(rows)))
        return external

    def page(self, kind: str, offset: int, limit: int) -> dict:
        if offset < 0 or not 1 <= limit <= 10000:
            raise ValueError("记录分页范围无效")
        with sqlite3.connect(self.path, timeout=30) as db:
            db.execute("CREATE TABLE IF NOT EXISTS records(kind TEXT, ordinal INTEGER, payload TEXT, PRIMARY KEY(kind,ordinal))")
            db.execute("CREATE TABLE IF NOT EXISTS sources(name TEXT PRIMARY KEY, identity TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS totals(kind TEXT PRIMARY KEY, count INTEGER NOT NULL)")
            # The write lock also serializes concurrent first access to a legacy run.
            db.execute("BEGIN IMMEDIATE")
            external_bars = self._index_snapshot(db, "input")
            if kind == "bars" and external_bars:
                return self._bar_page(db, offset, limit)
            self._index_snapshot(db, "result")
            db.commit()
            total = db.execute("SELECT count FROM totals WHERE kind=?", (kind,)).fetchone()
            if total is None and kind in {"orders", "fills"}:
                raise ValueError("此报告未记录订单或成交明细，请使用新版引擎重新运行")
            rows = db.execute("SELECT payload FROM records WHERE kind=? AND ordinal>=? ORDER BY ordinal LIMIT ?", (kind, offset, limit))
            return {"items": [json.loads(row[0]) for row in rows], "total": total[0] if total else 0, "offset": offset}

    def sampled_equity(self, limit: int) -> dict:
        total = self.page("equity", 0, 1)["total"]
        width = max(1, (total + max(1, limit // 4) - 1) // max(1, limit // 4))
        selected, bucket = [], []

        def flush():
            if bucket:
                indices = {0, len(bucket) - 1,
                           min(range(len(bucket)), key=lambda i: bucket[i]["equity"]),
                           max(range(len(bucket)), key=lambda i: bucket[i]["equity"])}
                selected.extend(bucket[i] for i in sorted(indices))
                bucket.clear()

        with sqlite3.connect(self.path, timeout=30) as db:
            for (payload,) in db.execute("SELECT payload FROM records WHERE kind='equity' ORDER BY ordinal"):
                bucket.append(json.loads(payload))
                if len(bucket) >= width:
                    flush()
        flush()
        return {"items": selected, "total": total, "offset": 0}
