"""Exact, versioned cold visibility flags; no repeated writes to PostgreSQL.

The source Parquet files remain authoritative. Only their two identity columns
are merged, once per manifest/content version, using bounded local batches.
"""
from contextlib import closing
from hashlib import sha256
from itertools import islice
import json
import sqlite3
import time

from app.infra.executor import check_external_cancellation

BUDGET = 128 * 1024**2


def execute_ready(connection, sql):
    while True:
        check_external_cancellation()
        try:
            return connection.execute(sql)
        except sqlite3.OperationalError as exc:
            if 'locked' not in str(exc).lower():
                raise
            time.sleep(.025)


def cold_coverage(archive, segments, hot_times):
    ordered = sorted(segments, key=lambda s: (s.archived_at, s.id))
    identity = [(s.id, str(s.archived_at), archive._segment_path(s).stat().st_mtime_ns, s.size_bytes) for s in ordered]
    version = sha256(json.dumps(identity).encode()).hexdigest()
    scope = (ordered[0].symbol, ordered[0].timeframe,
             min(s.first_timestamp for s in ordered), max(s.last_timestamp for s in ordered))
    key = sha256(json.dumps(scope).encode()).hexdigest()
    archive.root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(archive.root / '.coverage.sqlite3', timeout=.25)) as connection:
        execute_ready(connection, 'PRAGMA journal_mode=WAL')
        connection.execute('PRAGMA cache_size=-4096')
        execute_ready(connection, '''CREATE TABLE IF NOT EXISTS versions (
            key TEXT PRIMARY KEY, version TEXT, count INTEGER, first INTEGER, last INTEGER, used REAL)''')
        execute_ready(connection, '''CREATE TABLE IF NOT EXISTS flags (
            key TEXT, timestamp INTEGER, finalized INTEGER, PRIMARY KEY(key,timestamp)) WITHOUT ROWID''')
        while True:
            check_external_cancellation()
            try:
                connection.execute('BEGIN IMMEDIATE')
                break
            except sqlite3.OperationalError as exc:
                if 'locked' not in str(exc).lower():
                    raise
                time.sleep(.025)
        try:
            saved = connection.execute('SELECT version,count,first,last FROM versions WHERE key=?', (key,)).fetchone()
            if saved is None or saved[0] != version:
                # Evict derived entries before replacing a component. Free SQLite
                # pages are reused; a single large component can exceed the budget.
                remaining = BUDGET - min(BUDGET, sum(s.row_count for s in ordered) * 32)
                entries = connection.execute('SELECT key,count FROM versions WHERE key<>? ORDER BY used DESC', (key,)).fetchall()
                for old_key, count in entries:
                    remaining -= count * 32
                    if remaining < 0:
                        connection.execute('DELETE FROM flags WHERE key=?', (old_key,))
                        connection.execute('DELETE FROM versions WHERE key=?', (old_key,))
                connection.execute('DELETE FROM flags WHERE key=?', (key,))
                for segment in ordered:
                    stream = archive._coverage_flags(segment)
                    try:
                        while batch := list(islice(stream, 4096)):
                            check_external_cancellation()
                            connection.executemany('''INSERT INTO flags VALUES (?,?,?)
                                ON CONFLICT(key,timestamp) DO UPDATE SET finalized=excluded.finalized''',
                                ((key, timestamp, int(finalized)) for timestamp, finalized in batch))
                    finally:
                        stream.close()
                connection.execute('DELETE FROM flags WHERE key=? AND finalized=0', (key,))
                count, first, last = connection.execute('SELECT COUNT(*),MIN(timestamp),MAX(timestamp) FROM flags WHERE key=?', (key,)).fetchone()
                connection.execute('INSERT OR REPLACE INTO versions VALUES (?,?,?,?,?,?)', (key, version, count, first, last, time.time()))
            else:
                _, count, first, last = saved
                connection.execute('UPDATE versions SET used=? WHERE key=?', (time.time(), key))
            # Keep this cache version pinned while subtracting the caller's hot
            # snapshot. Another process may be reconciling newer manifests.
            overlap = 0
            while batch := list(islice(hot_times, 512)):
                check_external_cancellation()
                overlap += connection.execute('SELECT COUNT(*) FROM flags WHERE key=? AND timestamp IN (' + ','.join('?' for _ in batch) + ')',
                                               (key, *batch)).fetchone()[0]
            connection.commit()
            return count - overlap, first, last
        except BaseException:
            connection.rollback()
            raise
