from __future__ import annotations

import json
import time
from functools import lru_cache
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy import inspect, or_, select, text
from typing import List

from config import settings
from config.settings import DATA_DIR
from app.infra.db.database import DatabaseRuntime
from app.infra.db.schema import Kline
from app.domain.market.candles import candle_end_ms, current_candle_open_ms
from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.resampling import aggregate_complete, synthesis_sources
from app.infra.persistence.market.kline_archive import KlineArchive, record_bytes, ARCHIVE_LOCK_KEY
from app.infra.persistence.market.local_candles import LocalRead, merge_local
from utils.logger import logger


@lru_cache(maxsize=1)
def _load_early_btc_history() -> List[List]:
    file_path = DATA_DIR / "btc_history_early.json"
    if file_path.exists():
        with file_path.open("r", encoding="utf-8") as f:
            data = json.load(f)
            logger.info(f"加载早期 BTC 历史代理数据: {len(data)} 条 (含合成区间，内存缓存)")
            return data
    return []


class KlineStore:
    def __init__(self, *, database_runtime: DatabaseRuntime) -> None:
        self.database_runtime = database_runtime
        self.archive = KlineArchive(database_runtime)

    def get_before(self, symbol: str, timeframe: str, end_ts: int, limit: int) -> list[list[float]]:
        return self.before_with_sources(symbol, timeframe, end_ts, limit).rows

    def before_with_sources(self, symbol, timeframe, end_ts, limit):
        if limit <= 0:
            return LocalRead([], {})
        with self.database_runtime.session_scope() as session:
            origins = {}
            direct = self._exact(session, symbol, timeframe, None, end_ts - 1, limit=limit, origins=origins)
            if len(direct) >= limit:
                # There are already enough real candles. Only a newer bar or a
                # hole inside this tail can change the answer; smaller periods
                # outside that window cannot displace any returned candle.
                first = min(int(row[0]) for row in direct)
                rows = self._fill_from_smaller(session, symbol, timeframe, first, end_ts - 1, direct)
                return self._local(session, symbol, timeframe, first, end_ts - 1, rows[-limit:], direct,
                                   limit=limit, direct_origins=origins)
            merged = {int(row[0]): row for row in direct}
            duration = timeframe_to_milliseconds(timeframe)
            for source in synthesis_sources(symbol, timeframe):
                ratio = duration // timeframe_to_milliseconds(source)
                size = min(50_000, max(1000, (limit + 2) * ratio))
                before, carry = end_ts - 1, []
                while True:
                    rows = self._exact(session, symbol, source, None, before, limit=size)
                    if not rows:
                        break
                    combined = rows + carry
                    for row in aggregate_complete(combined, source, timeframe):
                        if int(row[0]) < end_ts:
                            merged.setdefault(int(row[0]), row)
                    first = int(rows[0][0])
                    bucket = current_candle_open_ms(first, timeframe)
                    carry = [r for r in combined if current_candle_open_ms(int(r[0]), timeframe) == bucket]
                    if len(rows) < size or (len(merged) >= limit and bucket < sorted(merged)[-limit]):
                        break
                    before = first - 1
            tail = [merged[t] for t in sorted(merged)[-limit:]]
            return self._local(session, symbol, timeframe, tail[0][0] if len(tail) == limit else 0,
                               end_ts - 1, tail, direct, limit=limit, direct_origins=origins)

    def _local(self, session, symbol, timeframe, start, end, rows, direct, *, persistent_only=False, **options):
        runtime = self.database_runtime
        return merge_local(
            session.connection(), None if persistent_only else runtime.runtime_root, symbol, timeframe, start, end, rows,
            default_exchange=runtime.default_exchange, direct_times={r[0] for r in direct},
            lower_read=lambda tf, a, b: self._exact(session, symbol, tf, a, b), **options,
        )

    def read_existing(self, symbol: str, timeframe: str, start_ts: int, end_ts: int) -> list[list[float]]:
        """Inspect stored and derivable rows without seeding the legacy BTC proxy."""
        return self.read_with_sources(symbol, timeframe, start_ts, end_ts, audit=False).rows

    def read_with_sources(self, symbol, timeframe, start_ts, end_ts, *, audit=True, persistent_only=False):
        with self.database_runtime.session_scope() as session:
            origins = {}
            direct = self._exact(session, symbol, timeframe, start_ts, end_ts, origins=origins)
            rows = self._fill_from_smaller(session, symbol, timeframe, start_ts, end_ts, direct)
            return self._local(session, symbol, timeframe, start_ts, end_ts, rows, direct,
                               audit=audit, persistent_only=persistent_only, direct_origins=origins)

    def equity_snapshot(self, ticker, first_date, last_date, closed_at):
        """Read one Yahoo daily vintage. Never splice differently split-adjusted prices."""
        with self.database_runtime.engine.connect() as connection:
            if not inspect(connection).has_table("signal_lab_price_snapshots"):
                return None
            params = {"ticker": ticker, "first": first_date, "last": last_date, "closed": closed_at}
            snapshot = connection.scalar(text("""
                SELECT snapshot_hash FROM signal_lab_price_snapshots
                WHERE provider='yfinance' AND provider_symbol=:ticker AND timeframe='1d'
                  AND price_basis IN ('both','raw') AND is_latest=1 AND retrieved_at>=:closed
                  AND actual_start<=:first AND actual_end>=:last
                ORDER BY retrieved_at DESC LIMIT 1
            """), params)
            if not snapshot:
                return None
            bars = connection.execute(text("""
                SELECT observation_date,open,high,low,close,volume FROM signal_lab_price_bars
                WHERE snapshot_hash=:id AND observation_date BETWEEN :first AND :last
                ORDER BY observed_at
            """), {**params, "id": snapshot})
            return snapshot, {day: values for day, *values in bars}

    def get_range(self, symbol: str, timeframe: str, start_ts: int, end_ts: int) -> list[list[float]]:
        return self.range_with_sources(symbol, timeframe, start_ts, end_ts).rows

    def get_minute_closes(self, symbol: str, windows: list[tuple[int, int]]) -> dict[int, float]:
        """Read disjoint [start, end) windows together. Recheck revisions on every call."""
        if not windows:
            return {}
        windows = sorted(windows)
        if any(a >= b or a % 60_000 or b % 60_000 for a, b in windows) or any(
            right > left for (_, right), (left, _) in zip(windows, windows[1:])
        ):
            raise ValueError("分钟参考价区间须对齐且互不重叠")
        with self.database_runtime.session_scope() as session:
            hot = session.execute(select(Kline.timestamp, Kline.close).where(
                Kline.symbol == symbol, Kline.timeframe == "1m", Kline.finalized.is_(True),
                or_(*(Kline.timestamp.between(a, b - 1) for a, b in windows))
            )).all()
            cold = self.archive.read(session, symbol, "1m", windows[0][0], windows[-1][1] - 1,
                                     windows=windows, closes_only=True)
            result = {t: close for t, close, _ in cold}
            result.update(hot)
            for a, b in windows:
                if all(t in result for t in range(a, b, 60_000)):
                    continue
                # Preserve the normal supplementary source policy for incomplete windows.
                direct = self._exact(session, symbol, "1m", a, b - 1)
                page = self._local(session, symbol, "1m", a, b - 1, direct, direct)
                result.update((r[0], r[4]) for r in page.rows)
            return result

    def range_with_sources(self, symbol, timeframe, start_ts, end_ts):
        with self.database_runtime.session_scope() as session:
            origins = {}
            cached_klines = self._exact(session, symbol, timeframe, start_ts, end_ts, origins=origins)

            if symbol == "BTC/USDT" and timeframe == "1d" and start_ts < settings.BTC_EARLY_HISTORY_CUTOFF_TS:
                early_in_db = (
                    session.query(Kline)
                    .filter(
                        Kline.symbol == symbol,
                        Kline.timeframe == timeframe,
                        Kline.timestamp < settings.BTC_EARLY_HISTORY_CUTOFF_TS,
                        Kline.finalized.is_(True),
                    )
                    .count()
                )

                early_in_archive = self.archive.read(
                    session, symbol, timeframe, None, settings.BTC_EARLY_HISTORY_CUTOFF_TS - 1, limit=1
                )
                if early_in_db == 0 and not early_in_archive:
                    early_history = _load_early_btc_history()
                    if early_history:
                        self._save_with_session(session, symbol, timeframe, early_history)
                        logger.info(f"早期 BTC 历史代理数据已写入 DB: {len(early_history)} 条 (含合成区间)")
                        cached_klines = self._exact(session, symbol, timeframe, start_ts, end_ts)
            rows = self._fill_from_smaller(session, symbol, timeframe, start_ts, end_ts, cached_klines)
            return self._local(session, symbol, timeframe, start_ts, end_ts, rows, cached_klines,
                               direct_origins=origins)

    def _exact(self, session, symbol, timeframe, start, end, *, limit=None, windows=None, origins=None):
        query = session.query(Kline.timestamp, Kline.open, Kline.high, Kline.low, Kline.close, Kline.volume).filter(
            Kline.symbol == symbol, Kline.timeframe == timeframe, Kline.timestamp <= end, Kline.finalized.is_(True)
        )
        if start is not None:
            query = query.filter(Kline.timestamp >= start)
        if windows:
            query = query.filter(or_(*(Kline.timestamp.between(a, b - 1) for a, b in windows)))
        if limit:
            query = query.order_by(Kline.timestamp.desc()).limit(limit)
        # Read hot rows before archive references: an atomic archival commit
        # between the two reads can create overlap, but cannot create a gap.
        hot = [list(row) for row in query.all()]
        cold_start = max(start or 0, min(int(r[0]) for r in hot)) if limit and len(hot) == limit else start
        cold = self.archive.read(session, symbol, timeframe, cold_start, end, limit=limit, windows=windows,
                                 origins=origins)
        if origins:
            for row in hot:
                origins.pop(row[0], None)
        merged = {int(row[0]): list(row[:6]) for row in cold}
        merged.update({int(row[0]): row for row in hot})
        rows = [merged[t] for t in sorted(merged)]
        return rows[-limit:] if limit else rows

    def _fill_from_smaller(self, session, symbol, timeframe, start, end, direct):
        sources = synthesis_sources(symbol, timeframe)
        if not sources or end < start:
            return direct
        first = current_candle_open_ms(start, timeframe)
        if first < start:
            first = candle_end_ms(first, timeframe)
        now = int(time.time() * 1000)
        last = current_candle_open_ms(min(end, now), timeframe)
        if candle_end_ms(last, timeframe) > now:
            last = current_candle_open_ms(last - 1, timeframe)
        if first > last:
            return direct
        if not timeframe.endswith("M"):
            duration = timeframe_to_milliseconds(timeframe)
            expected = (last - first) // duration + 1
            # Exact reads are ordered and deduplicated. A complete regular page
            # needs no missing-timestamp map or per-candle boundary calculation.
            # Check the grid too: an off-grid row cannot stand in for a gap.
            if len(direct) == expected and all(
                int(row[0]) == first + index * duration for index, row in enumerate(direct)
            ):
                return direct
        merged = {int(row[0]): row for row in direct}
        missing = []
        timestamp = first
        while timestamp <= last:
            if timestamp not in merged:
                missing.append(timestamp)
            timestamp = candle_end_ms(timestamp, timeframe)
        for source in sources:
            if not missing:
                break
            # Only hydrate gaps, in bounded windows. Never re-read years of
            # already present higher-timeframe candles to compose a few bars.
            ranges = []
            for timestamp in missing:
                right = candle_end_ms(timestamp, timeframe)
                if ranges and timestamp == ranges[-1][1] and timestamp - ranges[-1][0] < 30 * 86400000:
                    ranges[-1] = (ranges[-1][0], right)
                else:
                    ranges.append((timestamp, right))
            # Keep the same per-read data budget while batching scattered gaps.
            index = 0
            while index < len(ranges):
                batch, span = [], 0
                while index < len(ranges) and len(batch) < 64:
                    left, right = ranges[index]
                    if batch and span + right - left > 30 * 86400000:
                        break
                    batch.append((left, right))
                    span += right - left
                    index += 1
                rows = self._exact(session, symbol, source, batch[0][0], batch[-1][1] - 1,
                                   windows=batch if len(batch) > 1 else None)
                for row in aggregate_complete(rows, source, timeframe):
                    merged.setdefault(int(row[0]), row)
            missing = [t for t in missing if t not in merged]
        return [merged[t] for t in sorted(merged) if start <= t <= end]

    def archive_missing(self, symbol: str, timeframe: str, klines: list[list[float]], *, provenance: dict) -> int:
        """Insert one verified source at a time, rechecking hot and cold rows under the writer lock."""
        if not klines:
            return 0
        with self.database_runtime.session_scope() as session:
            if session.bind.dialect.name == "postgresql":
                session.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ARCHIVE_LOCK_KEY})
            elif session.bind.dialect.name == "sqlite":
                session.execute(text("BEGIN IMMEDIATE"))
            else:
                raise RuntimeError("Unsupported history database")
            start, end = int(klines[0][0]), int(klines[-1][0])
            known = set(session.scalars(select(Kline.timestamp).where(
                Kline.symbol == symbol, Kline.timeframe == timeframe, Kline.timestamp.between(start, end))))
            known.update(r[0] for r in self.archive.read(session, symbol, timeframe, start, end, finalized_only=False))
            if timeframe != "1m":
                known.update(r[0] for r in self._fill_from_smaller(session, symbol, timeframe, start, end, []))
            now = int(time.time()*1000)
            rows = [(*r[:6], True) for r in klines if r[0] not in known and candle_end_ms(r[0], timeframe) <= now]
            if not rows:
                return 0
            if any(a[0] >= b[0] for a, b in zip(rows, rows[1:])):
                raise ValueError("K-line supplements must be unique and sorted")
            session.add(self.archive.write_verified(symbol, timeframe, rows, provenance=provenance))
            return len(rows)

    def save_missing(self, symbol: str, timeframe: str, klines: list[list[float]]) -> int:
        """Warm legacy history without replacing hot, archived or synthesized corrections."""
        if not klines:
            return 0
        with self.database_runtime.session_scope() as session:
            dialect = session.bind.dialect.name
            if dialect == "postgresql":
                from sqlalchemy.dialects.postgresql import insert

                session.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ARCHIVE_LOCK_KEY})
            elif dialect == "sqlite":
                from sqlalchemy.dialects.sqlite import insert

                session.execute(text("BEGIN IMMEDIATE"))
            else:
                raise RuntimeError(f"Legacy history warming does not support {dialect}")
            start, end = min(int(row[0]) for row in klines), max(int(row[0]) for row in klines)
            known = {int(row[0]) for row in self._exact(session, symbol, timeframe, start, end)}
            known.update(int(row[0]) for row in self._fill_from_smaller(session, symbol, timeframe, start, end, []))
            now = int(time.time() * 1000)
            pending = {
                int(row[0]): row
                for row in klines
                if int(row[0]) not in known and candle_end_ms(int(row[0]), timeframe) <= now
            }
            saved = 0
            batch_size = max(int(settings.KLINE_UPSERT_BATCH_SIZE), 1)
            rows = list(pending.values())
            for offset in range(0, len(rows), batch_size):
                values = [
                    {
                        "symbol": symbol,
                        "timeframe": timeframe,
                        "timestamp": int(row[0]),
                        **dict(zip(("open", "high", "low", "close", "volume"), row[1:6])),
                        "finalized": True,
                    }
                    for row in rows[offset : offset + batch_size]
                ]
                statement = (
                    insert(Kline)
                    .values(values)
                    .on_conflict_do_nothing(index_elements=["symbol", "timeframe", "timestamp"])
                )
                saved += max(session.execute(statement).rowcount, 0)
            return saved

    def save(
        self, symbol: str, timeframe: str, klines: list[list[float]], *, close_times: dict[int, int] | None = None
    ) -> None:
        if not klines:
            return
        if close_times and any(
            isinstance(end, bool) or not isinstance(end, int) or end <= start for start, end in close_times.items()
        ):
            raise ValueError("K 线实际收盘时间无效")
        with self.database_runtime.session_scope() as session:
            by_time = {int(row[0]): row for row in klines}
            start, end = min(by_time), max(by_time)
            hot_times = set(
                session.scalars(
                    select(Kline.timestamp).where(
                        Kline.symbol == symbol,
                        Kline.timeframe == timeframe,
                        Kline.timestamp >= start,
                        Kline.timestamp <= end,
                    )
                )
            )
            cold = {
                int(row[0]): row
                for row in self.archive.read(session, symbol, timeframe, start, end, finalized_only=False)
            }
            synthesized = {
                int(row[0]): row for row in self._fill_from_smaller(session, symbol, timeframe, start, end, [])
            }
            now = int(time.time() * 1000)
            pending = []
            for timestamp, row in sorted(by_time.items()):
                finalized = (close_times or {}).get(timestamp, candle_end_ms(timestamp, timeframe)) <= now
                previous = cold.get(timestamp)
                if previous is not None and timestamp not in hot_times:
                    if previous[6] and not finalized:
                        continue
                    if record_bytes((*row, finalized)) == record_bytes(previous):
                        continue
                # Avoid a second physical copy only when a complete, confirmed
                # lower series reproduces every value exactly. Originals with
                # different rounding/volume remain stored without alteration.
                # A different archived original wins over synthesized rows on
                # read. Keep its correction in the hot store even when reproducible.
                if previous is None and timestamp not in hot_times and finalized and synthesized.get(timestamp) == row:
                    continue
                pending.append(row)
            self._save_with_session(session, symbol, timeframe, pending, close_times=close_times)

    def _save_with_session(
        self, session, symbol: str, timeframe: str, klines: list[list[float]], *, close_times=None
    ) -> None:
        if not klines:
            return
        try:
            dialect_name = session.bind.dialect.name
            batch_size = max(int(settings.KLINE_UPSERT_BATCH_SIZE), 1)
            observed_at = int(time.time() * 1000)

            def values_for(batch):
                return [
                    {
                        "symbol": symbol,
                        "timeframe": timeframe,
                        "timestamp": k[0],
                        "open": k[1],
                        "high": k[2],
                        "low": k[3],
                        "close": k[4],
                        "volume": k[5],
                        "finalized": (close_times or {}).get(int(k[0]), candle_end_ms(int(k[0]), timeframe))
                        <= observed_at,
                    }
                    for k in batch
                ]

            if dialect_name in {"postgresql", "sqlite"}:
                if dialect_name == "postgresql":
                    from sqlalchemy.dialects.postgresql import insert as upsert
                else:
                    from sqlalchemy.dialects.sqlite import insert as upsert

                fields = ("open", "high", "low", "close", "volume", "finalized")
                for start in range(0, len(klines), batch_size):
                    stmt = upsert(Kline).values(values_for(klines[start : start + batch_size]))
                    updated = {field: getattr(stmt.excluded, field) for field in fields}
                    changed = or_(*(getattr(Kline, field).is_distinct_from(value) for field, value in updated.items()))
                    session.execute(stmt.on_conflict_do_update(
                        index_elements=["symbol", "timeframe", "timestamp"],
                        set_=updated,
                        where=(~Kline.finalized | stmt.excluded.finalized) & changed,
                    ))
            else:
                from sqlalchemy.exc import IntegrityError as SAIntegrityError

                for start in range(0, len(klines), batch_size):
                    values = values_for(klines[start : start + batch_size])
                    for value in values:
                        try:
                            session.execute(Kline.__table__.insert().values(**value))
                            session.flush()
                        except SAIntegrityError:
                            session.rollback()
        except SQLAlchemyError as exc:
            session.rollback()
            logger.error(
                "保存 K 线缓存失败: "
                f"symbol={symbol} timeframe={timeframe} rows={len(klines)} reason={self._safe_db_error(exc)}"
            )
            raise
        except Exception as exc:
            session.rollback()
            logger.error(
                "保存 K 线缓存失败: "
                f"symbol={symbol} timeframe={timeframe} rows={len(klines)} reason={self._safe_db_error(exc)}"
            )
            raise

    @staticmethod
    def _safe_db_error(exc: Exception) -> str:
        original = getattr(exc, "orig", None)
        message = str(original or exc).splitlines()[0]
        if len(message) > 240:
            return f"{message[:240]}..."
        return message
