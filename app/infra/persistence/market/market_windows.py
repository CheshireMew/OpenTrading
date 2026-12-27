"""Read-only views of the rolling dashboard and remote HTTP caches."""

from __future__ import annotations

from contextlib import closing
import json
import sqlite3
from threading import Lock
import zlib


def window_path(root):
    return root / "market-cache" / "binance-windows-v1.sqlite3"


def connect(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1))


def board(root, market, code):
    path = window_path(root)
    if not path.is_file():
        return []
    with connect(path) as db:
        row = db.execute("SELECT payload FROM windows WHERE pair=?", (f"{market}:{code}",)).fetchone()
    # The separate 'hours' preview lacks volume and cannot stand in for OHLCV.
    return json.loads(zlib.decompress(row[0]))["bars"] if row else []


_lock = Lock()
_path = None
_snapshots = {}


def _compact(blob, updated):
    content = zlib.decompress(blob)
    if not content.lstrip().startswith(b"{"):
        return
    body = json.loads(content)
    if not isinstance(body, dict):
        return
    page = body["data"] if isinstance(body.get("data"), dict) else body
    if not isinstance(page.get("symbol"), dict) or not isinstance(page.get("bars"), list):
        return
    symbol = page["symbol"]
    if not symbol.get("id") or not page.get("timeframe") or not page.get("observed_at"):
        return
    observed = min(int(page["observed_at"]), int(updated * 1000))
    bars = tuple(
        (
            b.get("time"),
            b.get("open"),
            b.get("high"),
            b.get("low"),
            b.get("close"),
            b.get("volume"),
            b.get("closeTime"),
        )
        for b in page["bars"]
        if isinstance(b, dict)
        and b.get("closed") is True
        and not b.get("closeOnly")
        and not symbol.get("close_only")
    )
    return symbol["id"], page["timeframe"], observed, bars


def remote(root, issues, *, since=0):
    """The HTTP keys are opaque. Decode only changed entries, evict with the SQLite cache."""
    global _path, _snapshots
    path = root / "remote-data" / "cache.sqlite3"
    if not path.is_file():
        return []
    with _lock, connect(path) as db:
        db.execute("BEGIN")
        if since and (db.execute("SELECT max(updated_at) FROM snapshots").fetchone()[0] or 0) * 1000 < since:
            return []
        current = {}
        for key, updated, size in db.execute(
            "SELECT key,updated_at,length(content) FROM snapshots WHERE content IS NOT NULL ORDER BY updated_at DESC"
        ):
            identity = (key, updated, size)
            if path == _path and identity in _snapshots:
                current[identity] = _snapshots[identity]
                continue
            (blob,) = db.execute("SELECT content FROM snapshots WHERE key=?", (key,)).fetchone()
            try:
                current[identity] = _compact(blob, updated)
            except (ValueError, TypeError, OverflowError, zlib.error):
                issues.add("remote: invalid snapshot")
        _path, _snapshots = path, current
        return sorted((page for page in current.values() if page), key=lambda p: p[2], reverse=True)
