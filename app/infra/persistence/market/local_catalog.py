"""Discover and read local datasets without starting collectors or materializing copies."""

from __future__ import annotations

from datetime import date, datetime, timedelta
import math
import sqlite3
from urllib.parse import unquote

import pyarrow.parquet as pq
from sqlalchemy import inspect, select, text

from app.domain.market.candles import utc_datetime
from app.infra.db.schema import BinanceMarketResearchSeries as Research
from app.infra.persistence.market import alphapilot, market_windows
from app.infra.persistence.market.local_candles import identity


def _exports(directory, kind):
    for path in (directory / "exports" / kind).glob("*/*/*/history.parquet"):
        symbol, tf, snapshot = path.parts[-4:-1]
        symbol = unquote(symbol)
        yield (symbol.removeprefix("FRED:") if kind == "macro" else symbol, tf, snapshot), path


def _snapshots(connection, tables, directory, kind):
    files = dict(_exports(directory, kind))
    table = "signal_lab_price_snapshots" if kind == "prices" else "signal_lab_macro_history_snapshots"
    if table in tables:
        fields = (
            "canonical_code AS symbol,timeframe AS tf,price_basis"
            if kind == "prices"
            else ("series_id AS symbol,'1d' AS tf,'value' AS price_basis")
        )
        query = f"""SELECT {fields},snapshot_hash AS snapshot,provider,retrieved_at,row_count,
                    actual_start,actual_end,is_latest FROM {table} ORDER BY is_latest DESC,retrieved_at DESC"""
        for row in connection.execute(text(query)).mappings():
            path = files.pop((row["symbol"], row["tf"], row["snapshot"]), None)
            yield dict(feed=kind, **row, database=True, parquet=bool(path)), path
    for (symbol, tf, snapshot), path in files.items():
        yield dict(feed=kind, symbol=symbol, tf=tf, snapshot=snapshot, database=False, parquet=True), path


def _inventory(connection, tables):
    for table, first, last, source in (
        ("klines", "timestamp", "timestamp", "shared"),
        ("kline_archive_segments", "first_timestamp", "last_timestamp", "archive"),
    ):
        if table in tables:
            condition = "finalized=TRUE" if table == "klines" else "finalized_count>0"
            query = f"""SELECT symbol,timeframe,min({first}),max({last}) FROM {table}
                        WHERE {condition} GROUP BY symbol,timeframe"""
            for symbol, tf, left, right in connection.execute(text(query)):
                yield dict(feed="candles", symbol=symbol, tf=tf, source=source, first=left, last=right)
    if Research.__tablename__ in tables:
        for market, series, code, tf, contract, left, right in connection.execute(
            text("""
                SELECT market,series,symbol,period,contract_type,min(timestamp),max(timestamp)
                FROM binance_market_research_series WHERE substr(symbol,1,2)<>'__'
                GROUP BY market,series,symbol,period,contract_type""")
        ):
            if series == "klines" and not contract:
                yield dict(
                    feed="candles",
                    symbol=f"binance:{market}:{code}",
                    tf=tf,
                    source="binance.research",
                    first=left,
                    last=right,
                )
            else:
                yield dict(
                    feed=f"binance/{market}/{series}", symbol=code, tf=tf, contract=contract, first=left, last=right
                )
    for feed, table, obs, key, at in (
        ("indicator", "market_indicator_meta", "market_indicator_data", "id", "timestamp"),
        (
            "liquidity",
            "signal_lab_indicator_series",
            "signal_lab_indicator_observations",
            "indicator_id",
            "observation_date",
        ),
    ):
        if {table, obs} <= tables:
            query = f"""SELECT m.{key},m.name,m.unit,m.frequency,min(d.{at}),max(d.{at})
                        FROM {table} m JOIN {obs} d ON d.indicator_id=m.{key}
                        GROUP BY m.{key},m.name,m.unit,m.frequency"""
            for symbol, name, unit, tf, left, right in connection.execute(text(query)):
                yield dict(feed=feed, symbol=symbol, name=name, unit=unit, tf=tf, first=left, last=right)


def _caches(root, issues):
    path = market_windows.window_path(root)
    if path.is_file():
        with market_windows.connect(path) as db:
            for pair, last in db.execute("SELECT pair,last_open FROM windows"):
                symbol = "binance:" + pair
                if identity(symbol, "binance") is not None:
                    yield dict(feed="candles", symbol=symbol, source="binance.window", tf="5m", last=last)
    seen = set()
    for symbol, tf, observed, bars in market_windows.remote(root, issues):
        if (symbol, tf) not in seen and bars and symbol.startswith(("binance:spot:", "binance:usdm:", "okx:spot:")):
            seen.add((symbol, tf))
            yield dict(feed="candles", symbol=symbol, tf=tf, source="remote", observed=observed)


def catalog(runtime, directory, query=""):
    root = runtime.runtime_root
    issues, items = set(), []
    needle = query.strip().casefold()
    coin = needle.split(":")[-1].replace("/", "").removesuffix(".p").removesuffix("usdt").removesuffix(".us")
    with runtime.engine.connect() as connection:
        tables = set(inspect(connection).get_table_names())
        items.extend(_inventory(connection, tables))
        for kind in ("prices", "macro"):
            items.extend(row for row, _ in _snapshots(connection, tables, directory, kind))
    for item in items:
        if item["feed"] == "candles" and item["source"] in {"shared", "archive"}:
            scope = identity(item["symbol"], runtime.default_exchange)
            if scope:
                item["storage"] = item["symbol"]
                item["symbol"] = ":".join(scope)
    if needle:
        items = [item for item in items if _matches(item, needle)]
    for label, load in (
        ("cache", lambda: _caches(root, issues)),
        ("alphapilot", lambda: _alpha(root, needle, coin)),
    ):
        try:
            items.extend(item for item in load() if not needle or item.get("matched") or _matches(item, needle))
        except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
            issues.add(f"{label}: {type(exc).__name__}")
    return {"items": items, "issues": sorted(issues)}


def _matches(item, needle):
    token = needle.replace("/", "").removesuffix(".p")
    if item["feed"].startswith("binance/usdm/"):
        if token.removeprefix("binance:usdm:") == item.get("symbol", "").casefold():
            return True
    if needle.endswith(".p") and not item.get("symbol", "").startswith("binance:usdm:"):
        return False
    return any(token in str(value).casefold().replace("/", "") for value in item.values())


def _alpha(root, needle, coin):
    for key, (section, info) in alphapilot.datasets(root).items():
        paths = list(alphapilot.partitions(root, key, section, info))
        coins = info.get("coins", {})
        match = next((k for k in coins if k.casefold() == coin), None) if coin else None
        if needle.startswith(("binance:spot:", "okx:")) or (needle.endswith(".us") and not key.endswith("/us")):
            continue
        if (needle.endswith(".p") or needle.startswith("binance:usdm:")) and not key.endswith("/binance"):
            continue
        item = dict(
            feed="alphapilot/" + key,
            kind=section,
            tf=info.get("interval"),
            market=info.get("market"),
            files=sum(p.is_file() for p in paths),
            expectedFiles=len(paths),
            symbols=len(coins),
            columns=info.get("columns", []),
            syncedUntil=info.get("synced_until") or info.get("updated"),
        )
        if match:
            item.update(matched=match, bounds=coins[match])
        yield item


def _daily_bound(stamp):
    """A daily observation is a point at 00:00 UTC. Round both half-open bounds up."""
    dt = utc_datetime(stamp)
    return dt.date() + timedelta(days=int(bool(dt.hour or dt.minute or dt.second or dt.microsecond)))


def _snapshot_rows(connection, tables, directory, kind, symbol, tf, snapshot, start, stop, n):
    candidates = [
        (item, path)
        for item, path in _snapshots(connection, tables, directory, kind)
        if item["symbol"] == symbol and item["tf"] == tf and (not snapshot or item["snapshot"] == snapshot)
    ]

    # Prefer a single vintage covering the requested range over a newer, shorter export.
    def covers(candidate):
        item, _ = candidate
        return (
            start is None or (item.get("actual_start") or "9999") <= (
                _daily_bound(start) if kind == "macro" else utc_datetime(start).date()
            ).isoformat()
        ) and (stop is None or (item.get("actual_end") or "") >= utc_datetime(stop - 1).date().isoformat())

    for item, path in sorted(candidates, key=covers, reverse=True):
        table, key = (
            ("signal_lab_price_bars", "observed_at")
            if kind == "prices"
            else ("signal_lab_macro_history_values", "observation_date")
        )
        if item["database"] and table in tables:
            args = {"id": item["snapshot"], "n": n}
            conditions = ["snapshot_hash=:id"]
            for name, value, op in (("start", start, ">="), ("stop", stop, "<")):
                if value is not None:
                    t = utc_datetime(value)
                    args[name] = (t if kind == "prices" else _daily_bound(value)).isoformat()
                    conditions.append(f"{key}{op}:{name}")
            sql = f"SELECT * FROM {table} WHERE {' AND '.join(conditions)} ORDER BY {key} LIMIT :n"
            rows = [dict(row) for row in connection.execute(text(sql), args).mappings()]
            if rows:
                return rows, {**item, "source": "database"}
        if path:
            parquet = pq.ParquetFile(path)
            embedded = parquet.schema_arrow.metadata or {}
            if embedded.get(b"signal_lab_snapshot_hash", item["snapshot"].encode()) != item["snapshot"].encode():
                raise ValueError("历史快照文件标识不匹配")
            rows = []
            for batch in parquet.iter_batches(batch_size=2048):
                for row in batch.to_pylist():
                    at = row.get("observed_at") or row["date"]
                    if isinstance(at, date) and not isinstance(at, datetime):
                        at = at.isoformat()
                    stamp = alphapilot.milliseconds(at)
                    if (start is None or stamp >= start) and (stop is None or stamp < stop):
                        rows.append(row)
                        if len(rows) == n:
                            return rows, {**item, "source": "parquet"}
            if rows:
                return rows, {**item, "source": "parquet"}
    return [], {}


def _observations(connection, feed, symbol, start, stop, n):
    daily = feed == "liquidity"
    table, field = (
        ("signal_lab_indicator_observations", "observation_date")
        if daily
        else ("market_indicator_data", "timestamp")
    )
    stmt = f"SELECT * FROM {table} WHERE indicator_id=:symbol"
    args = dict(symbol=symbol, n=n)
    for key, value, op in (("start", start, ">="), ("stop", stop, "<")):
        if value is not None:
            dt = utc_datetime(value)
            args[key] = _daily_bound(value).isoformat() if daily else dt.replace(tzinfo=None)
            stmt += f" AND {field}{op}:{key}"
    return [dict(r) for r in connection.execute(text(stmt + f" ORDER BY {field} LIMIT :n"), args).mappings()]


def _derivatives(connection, feed, symbol, tf, contract, start, stop, n):
    _, market, series = feed.split("/")
    if market not in {"spot", "usdm"} or series == "klines" or symbol.startswith("__"):
        raise ValueError("普通 K 线请用 candles，衍生指标请按目录中的 feed 查询")
    stmt = select(Research.timestamp, Research.payload).where(
        Research.market == market,
        Research.series == series,
        Research.symbol == symbol,
        Research.period == tf,
        Research.contract_type == contract,
    )
    if start is not None:
        stmt = stmt.where(Research.timestamp >= start)
    if stop is not None:
        stmt = stmt.where(Research.timestamp < stop)
    return [dict(time=t, payload=v) for t, v in connection.execute(stmt.order_by(Research.timestamp).limit(n))]


def read_series(runtime, directory, feed, symbol, tf, start, stop, limit, *, contract="", snapshot=None):
    root = runtime.runtime_root
    issues, meta, n = set(), {}, limit + 1
    if feed.startswith("alphapilot/"):
        key = feed.split("/", 1)[1]
        if key not in alphapilot.datasets(root):
            raise ValueError("AlphaPilot 本地目录中没有这个数据集")
        section, info = alphapilot.datasets(root)[key]
        if tf and tf != info.get("interval"):
            raise ValueError("周期与 AlphaPilot 数据集不一致")
        if section == "series" and not symbol:
            raise ValueError("请用 --symbol 指定 AlphaPilot 的 coin，宏观序列可用 global")
        rows = list(alphapilot.read(root, key, symbol, start, stop, limit=n, issues=issues))
        meta = dict(market=info.get("market"), tf=info.get("interval"), kind=section)
    else:
        if not symbol:
            raise ValueError("请用 --symbol 指定目录中的品种或指标")
        with runtime.engine.connect() as connection:
            if feed in {"prices", "macro"}:
                tables = set(inspect(connection).get_table_names())
                rows, meta = _snapshot_rows(
                    connection, tables, directory, feed, symbol, tf or "1d", snapshot, start, stop, n
                )
            elif feed in {"indicator", "liquidity"}:
                rows = _observations(connection, feed, symbol, start, stop, n)
            elif feed.startswith("binance/"):
                rows = _derivatives(connection, feed, symbol, tf or "", contract, start, stop, n)
            else:
                raise ValueError("未知数据集，请先查询 data catalog")
    clean = [
        {k: None if isinstance(v, float) and not math.isfinite(v) else v for k, v in row.items()}
        for row in rows[:limit]
    ]
    return dict(
        feed=feed,
        symbol=symbol,
        metadata=meta,
        rows=clean,
        count=len(clean),
        truncated=len(rows) > limit,
        issues=sorted(issues),
    )
