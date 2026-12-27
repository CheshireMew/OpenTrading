"""Read the AlphaPilot mirror in place. Times in its Parquet files are naive UTC."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

from app.domain.market.candles import utc_datetime


@lru_cache(maxsize=4)
def _index(path, mtime_ns, size):
    return json.loads(path.read_text(encoding="utf-8"))


def datasets(root: Path):
    path = root / "alphapilot" / "index.json"
    if not path.is_file():
        return {}
    stat = path.stat()
    index = _index(path, stat.st_mtime_ns, stat.st_size)
    return {
        key: (section, info)
        for section in ("series", "tables")
        for key, info in index.get(section, {}).items()
        if re.fullmatch(r"[\w-]+(?:/[\w-]+)+", key)
    }


def partitions(root, key, section, info, start=None, stop=None):
    base = root / "alphapilot" / key
    periods = info.get("periods", [])
    if not periods and section == "tables":
        yield base.with_suffix(".parquet")
    for period in sorted(periods):
        if not re.fullmatch(r"\d{4}(-\d{2})?", period):
            raise ValueError("Invalid AlphaPilot partition")
        # Table partitions can describe a reporting year, not the publication year.
        if section == "series":
            if start is not None and period < utc_datetime(start).isoformat()[: len(period)]:
                continue
            if stop is not None and period > utc_datetime(stop - 1).isoformat()[: len(period)]:
                continue
        yield base / f"{period}.parquet"


def milliseconds(dt):
    if isinstance(dt, str):
        dt = datetime.fromisoformat(dt)
    return int((dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp() * 1000)


def read(root, key, symbol=None, start=None, stop=None, *, columns=None, limit=None, latest=False, issues):
    """Stream filtered row groups. Only the series partition key is a UTC time."""
    import pyarrow as pa
    import pyarrow.dataset as ds

    section, info = datasets(root)[key]
    paths = list(partitions(root, key, section, info, start, stop))
    if latest:
        paths.reverse()
    for path in paths:
        try:
            dataset = ds.dataset(str(path), format="parquet")
            schema = dataset.schema
            identifier = next((k for k in ("coin", "symbol", "cik") if k in schema.names), None)
            date = next(
                (
                    k
                    for k in ("datetime", "available", "filing_date", "announced", "date", "start", "from")
                    if k in schema.names
                    and (pa.types.is_timestamp(schema.field(k).type) or pa.types.is_date(schema.field(k).type))
                ),
                None,
            )
            predicate = ds.scalar(True)
            if symbol:
                if not identifier:
                    raise ValueError("No identifier column")
                predicate = predicate & (ds.field(identifier) == symbol)
            if start is not None or stop is not None:
                if not date:
                    raise ValueError("No observation date")
                for stamp, lower in ((start, True), (stop, False)):
                    if stamp is None:
                        continue
                    value = utc_datetime(stamp).replace(tzinfo=None)
                    predicate = predicate & ((ds.field(date) >= value) if lower else (ds.field(date) < value))
            batches = dataset.to_batches(
                columns=columns, filter=predicate, batch_size=4096, batch_readahead=1, fragment_readahead=1
            )
            if latest:
                # Only used for one coin in the hourly Binance mirror.
                records = [row for batch in batches for row in batch.to_pylist()]
                if symbol:
                    records.sort(key=lambda row: row["datetime"], reverse=True)
                groups = (records,)
            else:
                groups = (batch.to_pylist() for batch in batches)
            for records in groups:
                for row in records:
                    yield row
                    if limit is not None:
                        limit -= 1
                        if limit == 0:
                            return
        except (OSError, ValueError, TypeError, pa.ArrowException) as exc:
            issues.add(f"alphapilot/{key}/{path.name}: {type(exc).__name__}")


def binance_series(root, key, code, start, stop, issues, *, latest=False):
    entry = datasets(root).get(key)
    if not entry or not code.endswith("USDT"):
        return
    _, info = entry
    coin = code[:-4]
    market = info.get("market", {})
    if (market.get("kind"), market.get("quote"), info.get("interval")) != ("PERP", "USDT", "1h"):
        return
    if coin not in info["coins"]:
        return
    bounds = info["coins"][coin]
    if bounds:
        start = max(start, milliseconds(bounds[0]))
        stop = min(stop, milliseconds(bounds[1]) + 1)
    if start >= stop:
        return
    fields = (
        ["open", "high", "low", "close", "volume"]
        if key.startswith("kline/")
        else ["funding_rate", "interval_hours"]
    )
    yield from read(root, key, coin, start, stop, columns=["datetime", *fields], latest=latest, issues=issues)
