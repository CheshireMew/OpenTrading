"""Versioned coverage of overlapping immutable Parquet segments."""
from contextlib import closing
from hashlib import sha256
import json
import sqlite3
import time
import zlib

import numpy as np

from app.infra.executor import check_external_cancellation

BUDGET = 128 * 1024**2
BLOCK_MS = 65_536 * 60_000


def execute_ready(connection, sql):
    while True:
        check_external_cancellation()
        try:
            return connection.execute(sql)
        except sqlite3.OperationalError as exc:
            if 'locked' not in str(exc).lower():
                raise
            time.sleep(.025)


def _project(archive, segment):
    if segment.row_count <= 4096:
        rows = np.fromiter(archive._coverage_flags(segment), dtype=[('time', '<i8'), ('final', '?')])
        yield rows['time'], rows['final']
    else:
        yield from archive._coverage_batches(segment)


def _unpack(data):
    return np.frombuffer(zlib.decompress(data), dtype='<i8').cumsum(dtype=np.int64)


def _build(archive, ordered):
    # Each block holds exact timestamps, including off-grid values. Keep only
    # one file open and expand only the affected blocks for a new revision.
    blocks = {}
    for segment in ordered:
        check_external_cancellation()
        for stamps, final in _project(archive, segment):
            if not len(stamps):
                continue
            if np.any(stamps[1:] <= stamps[:-1]):
                order = np.argsort(stamps, kind='stable')
                stamps, final = stamps[order], final[order]
                keep = np.r_[stamps[:-1] != stamps[1:], True]
                stamps, final = stamps[keep], final[keep]
            keys = stamps // BLOCK_MS
            start = 0
            for stop in np.r_[np.flatnonzero(keys[1:] != keys[:-1]) + 1, len(keys)]:
                key = int(keys[start])
                times, visible = stamps[start:stop], final[start:stop]
                start = stop
                previous = blocks.get(key)
                current = times[visible]
                if previous:
                    old = _unpack(previous)
                    if times[0] > old[-1]:
                        current = np.concatenate((old, current))
                    else:
                        # A newer unconfirmed correction masks an earlier close.
                        if not visible.all():
                            old = np.setdiff1d(old, times[~visible], assume_unique=True)
                        current = np.union1d(old, current)
                if len(current):
                    delta = np.diff(current, prepend=np.int64(0)).astype('<i8', copy=False)
                    blocks[key] = zlib.compress(delta.tobytes(), level=1)
                else:
                    blocks.pop(key, None)
    return blocks


def _save(connection, version, blocks):
    size = sum(len(payload) + 96 for payload in blocks.values())
    if size > BUDGET:
        return
    # Never hold the write lock while reading Parquet or the caller's snapshot.
    execute_ready(connection, 'BEGIN IMMEDIATE')
    if connection.execute('SELECT 1 FROM versions WHERE version=?', (version,)).fetchone():
        connection.rollback()
        return
    remaining = BUDGET - size
    for old, weight in connection.execute('SELECT version,weight FROM versions ORDER BY created DESC').fetchall():
        remaining -= weight
        if remaining < 0:
            connection.execute('DELETE FROM blocks WHERE version=?', (old,))
            connection.execute('DELETE FROM versions WHERE version=?', (old,))
    connection.executemany('INSERT INTO blocks VALUES (?,?,?)', ((version, k, v) for k, v in blocks.items()))
    connection.execute('INSERT INTO versions VALUES (?,?,?)', (version, size, time.time()))
    connection.commit()


def cold_coverage(archive, segments, hot_times):
    ordered = sorted(segments, key=lambda s: (s.archived_at, s.id))
    identity = [(s.id, str(s.archived_at), archive._segment_path(s).stat().st_mtime_ns,
                 s.size_bytes, s.file_sha256) for s in ordered]
    version = sha256(json.dumps(identity).encode()).hexdigest()
    with closing(sqlite3.connect(archive.root / '.coverage-v2.sqlite3', timeout=.25)) as connection:
        execute_ready(connection, 'PRAGMA journal_mode=WAL')
        execute_ready(connection, 'CREATE TABLE IF NOT EXISTS versions (version TEXT PRIMARY KEY, weight INTEGER, created REAL)')
        execute_ready(connection, 'CREATE TABLE IF NOT EXISTS blocks (version TEXT, bucket INTEGER, data BLOB, PRIMARY KEY(version,bucket)) WITHOUT ROWID')
        # A single statement also distinguishes a cached empty projection.
        entries = connection.execute('SELECT bucket,data FROM versions LEFT JOIN blocks USING(version) WHERE version=?', (version,)).fetchall()
        if entries:
            blocks = {key: data for key, data in entries if key is not None}
        else:
            blocks = _build(archive, ordered)
            _save(connection, version, blocks)

    count, first, last = 0, None, None
    hot = next(hot_times, None)
    for key in sorted(blocks):
        check_external_cancellation()
        times = _unpack(blocks[key])
        if first is None:
            first = int(times[0])
        last = int(times[-1])
        count += len(times)
        # Both streams are sorted. Never materialize the entire hot series.
        while hot is not None and hot <= last:
            batch = [hot]
            hot = next(hot_times, None)
            while len(batch) < 4096 and hot is not None and hot <= last:
                batch.append(hot)
                hot = next(hot_times, None)
            count -= int(np.count_nonzero(times[times.searchsorted(batch)] == batch))
    return count, first, last
