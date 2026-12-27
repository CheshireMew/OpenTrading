from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from app.application.data_health_ports import DataHealthRepositoryPort
from app.application.errors import InvalidRequestError
from app.contracts.data_health import (
    DataHealthResponse,
    DataRepairCommand,
    DataRepairCoverageResponse,
    DataRepairGapResponse,
    DataRepairResponse,
    DataSourceHealthResponse,
)
from app.infra.executor import run_database, run_compute, check_external_cancellation
from app.infra.persistence.runtime_status_repository import MARKET_INDICATORS_COMPONENT
from app.infra.market_calendar import session_dates
from app.domain.market.candles import candle_count_between
from app.domain.market.constants import timeframe_to_milliseconds
from app.services.market.history_ranges import merge_missing_ranges
from config import settings
from app.domain.market.index_catalog import get_stored_index_instrument
from app.services.market.symbol_catalog import resolve_market_asset
from app.services.runtime_health import component_status


class DataHealthService:
    def __init__(
        self,
        *,
        repository: DataHealthRepositoryPort,
        database_verifier: Callable[[], None],
        market_query_service,
        index_data_service,
        binance_market_service,
        research_alert_runtime,
        trade_signal_runtime,
        cache_service=None,
    ) -> None:
        self._repository = repository
        self._database_verifier = database_verifier
        self._market_query = market_query_service
        self._indexes = index_data_service
        self._binance = binance_market_service
        self._alerts = research_alert_runtime
        self._signals = trade_signal_runtime
        self._cache = cache_service

    async def get_health(self, *, observe_process: bool = True) -> DataHealthResponse:
        checked_at = datetime.now(timezone.utc).replace(tzinfo=None)
        snapshot = await run_database(self._repository.snapshot)
        sources = [
            self._database_source(snapshot),
            await run_compute(lambda: self._kline_source(snapshot, checked_at)),
            self._indicator_source(snapshot, checked_at),
            self._research_series_source(snapshot, checked_at),
        ]
        sources.extend(self._runtime_sources(snapshot, checked_at))
        if observe_process:
            if self._cache is not None:
                sources.append(self._cache_source())
            sources.append(await self._binance_source(checked_at))
        else:
            # The standalone CLI has no ownership or visibility of the API's
            # memory cache or live subscriptions.
            for name, label in (("runtime_cache", "运行缓存"), ("binance_live_snapshot", "币安实时市场快照")):
                sources.append(DataSourceHealthResponse(
                    id=name, name=label, status="unknown", recordCount=0,
                    detail="独立命令行无法观察 API 进程，请在数据健康页面查看", metadata={"observed": False},
                ))
        meaningful = [source for source in sources if source.id != "database" and source.status != "unknown"]
        if meaningful and all(source.status == "empty" for source in meaningful):
            status = "empty"
        elif any(source.status in {"stale", "failed", "stopped"} for source in sources):
            status = "degraded"
        else:
            status = "healthy"
        return DataHealthResponse(
            status=status,
            checkedAt=checked_at,
            databaseRevision=snapshot.get("databaseRevision"),
            sources=sources,
            summary={
                **snapshot["counts"],
                "sourceCount": len(sources),
                "scope": "api" if observe_process else "persisted",
                "unobservedSourceCount": sum(source.status == "unknown" for source in sources),
                "problemSourceCount": sum(source.status not in {"ready", "running", "starting", "empty", "unknown"} for source in sources),
            },
        )

    async def repair(self, command: DataRepairCommand) -> DataRepairResponse:
        started = datetime.now(timezone.utc).replace(tzinfo=None)
        result: dict[str, Any] = {}
        coverage = None
        repair_status = "completed"
        if command.action == "verify_database":
            await run_database(self._database_verifier)
            detail = "数据库迁移版本、表和模型结构一致"
        elif command.action == "refresh_binance_snapshot":
            outcomes = await self._binance.snapshot_service.seed(
                spot_ticker_loader=self._binance.spot.get_ticker_24hr,
                usdm_ticker_loader=self._binance.usdm.get_ticker_24hr,
                usdm_mark_loader=self._binance.usdm.get_mark_price,
                force=True,
            )
            result = self._binance.snapshot_service.health_snapshot()
            successes = sum(outcomes.values())
            failed = [name for name, ok in outcomes.items() if not ok]
            result.update(refreshSources=outcomes, failedSources=failed)
            if successes == 3:
                detail = "币安现货、合约与标记价格快照已重新拉取"
            else:
                repair_status = "partial" if successes else "failed"
                detail = f"币安快照刷新成功 {successes}/3，失败来源 {', '.join(failed)}"
        elif command.action == "hydrate_symbol_history":
            if not command.symbol:
                raise InvalidRequestError("补齐历史数据必须指定标的")
            resolved = resolve_market_asset(command.symbol)
            if resolved is None or resolved["asset_class"] == "cash":
                raise InvalidRequestError("该标的不支持历史数据补齐")
            end_day = datetime.now(timezone.utc).date()
            start_day = end_day - timedelta(days=command.days)
            complete = True
            gaps = []
            missing_sessions = []
            if resolved["asset_class"] == "index":
                response = await self._indexes.get_pricing_history_async(
                    symbol=resolved["symbol"], timeframe="1d", start_date=start_day.isoformat(),
                    end_date=end_day.isoformat(),
                )
                result = {"symbol": resolved["symbol"], "pointCount": len(response.data), "source": response.source}
                complete = response.coverage.complete
                missing_sessions = response.coverage.missing_sessions
            else:
                interval = timeframe_to_milliseconds(command.timeframe)
                if interval <= 0:
                    raise InvalidRequestError("不支持该历史数据周期")
                # Each inclusive date window fits the same public point limit
                # as a normal history query. Windows do not overlap, and rows
                # are released after counting rather than retaining ten years.
                chunk_days = max(1, (settings.FULL_HISTORY_MAX_POINTS - 1) * interval // 86_400_000)
                cursor = start_day
                point_count = 0
                while cursor <= end_day:
                    upper = min(end_day, cursor + timedelta(days=chunk_days - 1))
                    response = await self._market_query.get_full_history(
                        symbol=resolved["symbol"], timeframe=command.timeframe,
                        start_date=cursor.isoformat(), end_date=upper.isoformat(), fetch_policy="hydrate",
                    )
                    point_count += len(response.items)
                    complete = complete and response.coverage.complete
                    gaps.extend((gap.start_ts, gap.end_ts) for gap in response.coverage.missing_ranges)
                    cursor = upper + timedelta(days=1)
                result = {"symbol": resolved["symbol"], "pointCount": point_count}
            result["coverageComplete"] = complete
            coverage = DataRepairCoverageResponse(
                complete=complete, startDate=start_day, endDate=end_day,
                missingRanges=[DataRepairGapResponse(
                    start=datetime.fromtimestamp(left / 1000, timezone.utc),
                    end=datetime.fromtimestamp(right / 1000, timezone.utc),
                ) for left, right in merge_missing_ranges(gaps)],
                missingSessions=missing_sessions,
            )
            detail = (f"{resolved['symbol']} 的历史数据已补齐" if complete else
                      f"{resolved['symbol']} 已补齐可获取的历史数据，仍有缺失区间")
        elif command.action == "evaluate_research_alerts":
            response = await self._alerts.evaluate_once()
            result = response.model_dump(mode="json")
            detail = f"已检查 {response.evaluatedCount} 条提醒"
        else:
            response = await self._signals.evaluate_once(force=True)
            result = response.model_dump(mode="json")
            detail = f"已评估 {response.evaluatedCount} 条交易信号"
        completed = datetime.now(timezone.utc).replace(tzinfo=None)
        return DataRepairResponse(
            action=command.action,
            status="partial" if coverage is not None and not coverage.complete else repair_status,
            startedAt=started,
            completedAt=completed,
            detail=detail,
            result=result,
            coverage=coverage,
        )

    @staticmethod
    def _database_source(snapshot) -> DataSourceHealthResponse:
        return DataSourceHealthResponse(
            id="database",
            name="数据库结构",
            status="ready",
            recordCount=sum(snapshot["counts"].values()),
            detail=f"Alembic {snapshot.get('databaseRevision') or 'unknown'}",
            metadata=snapshot["counts"],
            repairActions=["verify_database"],
        )

    @classmethod
    def _kline_source(cls, snapshot, now) -> DataSourceHealthResponse:
        rows = snapshot["klines"]
        count = sum(row["count"] for row in rows)
        latest = max((row["last"] for row in rows if row["last"] is not None), default=None)
        first = min((row["first"] for row in rows if row["first"] is not None), default=None)
        end = cls._from_ms(latest)
        age = (now - end).total_seconds() if end else None
        series = []
        total_gaps = 0
        coverage_errors = 0
        # Build the calendar once for the combined span of each exchange.
        ranges = {}
        for row in rows:
            if row["timeframe"] != "1d" or row["first"] is None or row["last"] is None:
                continue
            instrument = get_stored_index_instrument(row["symbol"])
            if instrument:
                market = instrument.calendar or instrument.market
                left, right = ranges.get(market, (row["first"], row["last"]))
                ranges[market] = min(left, row["first"]), max(right, row["last"])
        for row in rows:
            check_external_cancellation()
            interval_ms = timeframe_to_milliseconds(row["timeframe"])
            expected, calendar_error = row["count"], None
            if interval_ms > 0 and row["first"] is not None and row["last"] is not None:
                instrument = get_stored_index_instrument(row["symbol"])
                try:
                    if instrument and row["timeframe"] == "1d":
                        market = instrument.calendar or instrument.market
                        left, right = ranges[market]
                        start, end_date = cls._from_ms(row["first"]).date(), cls._from_ms(row["last"]).date()
                        try:
                            dates = session_dates(market, cls._from_ms(left).date(), cls._from_ms(right).date())[1]
                        except (KeyError, ValueError, OSError):
                            # An unsupported historical span must not hide a valid shorter one.
                            dates = session_dates(market, start, end_date)[1]
                        expected = bisect_right(dates, end_date.isoformat()) - bisect_left(dates, start.isoformat())
                    else:
                        expected = candle_count_between(row["first"], row["last"], row["timeframe"])
                except (KeyError, ValueError, OSError) as exc:
                    expected, calendar_error = None, str(exc)
                    coverage_errors += 1
            gaps = max(expected - row["count"], 0) if expected is not None else None
            total_gaps += gaps or 0
            series.append({
                "symbol": row["symbol"],
                "timeframe": row["timeframe"],
                "count": row["count"],
                "expectedCount": expected,
                "gapCount": gaps,
                "coverageError": calendar_error,
            })
        status = "empty" if not rows else "failed" if coverage_errors else "stale" if total_gaps > 0 or (age is not None and age > 7 * 86400) else "ready"
        return DataSourceHealthResponse(
            id="klines",
            name="K 线缓存",
            status=status,
            recordCount=count,
            coverageStart=cls._from_ms(first),
            coverageEnd=end,
            ageSeconds=max(age, 0) if age is not None else None,
            gapCount=None if coverage_errors else total_gaps,
            detail=f"{len(rows)} 个标的/周期序列，{total_gaps} 个已确认缺口" + (f"，{coverage_errors} 组日历不可用" if coverage_errors else ""),
            metadata={"seriesCount": len(rows), "series": series},
            repairActions=["hydrate_symbol_history"],
        )

    @staticmethod
    def _indicator_source(snapshot, now) -> DataSourceHealthResponse:
        rows = snapshot["indicators"]
        count = sum(row["count"] for row in rows)
        latest = max((row["last"] for row in rows if row["last"]), default=None)
        first = min((row["first"] for row in rows if row["first"]), default=None)
        age = (now - latest).total_seconds() if latest else None
        status = "empty" if not rows else "stale" if age is not None and age > 48 * 3600 else "ready"
        return DataSourceHealthResponse(
            id="market_indicators",
            name="市场信号指标",
            status=status,
            recordCount=count,
            coverageStart=first,
            coverageEnd=latest,
            ageSeconds=max(age, 0) if age is not None else None,
            detail=f"{len(rows)} 个指标",
            metadata={"indicatorCount": len(rows)},
            repairActions=[],
        )

    @classmethod
    def _research_series_source(cls, snapshot, now) -> DataSourceHealthResponse:
        rows = snapshot["researchSeries"]
        count = sum(row["count"] for row in rows)
        latest = max((row["last"] for row in rows if row["last"]), default=None)
        first = min((row["first"] for row in rows if row["first"]), default=None)
        end = cls._from_ms(latest)
        age = (now - end).total_seconds() if end else None
        series = []
        computable = 0
        total_gaps = 0
        for row in rows:
            interval_ms = timeframe_to_milliseconds(row.get("period") or "")
            gaps = None
            expected = None
            if interval_ms > 0 and row["first"] is not None and row["last"] is not None:
                expected = int((row["last"] - row["first"]) // interval_ms) + 1
                gaps = max(expected - row["count"], 0)
                computable += 1
                total_gaps += gaps
            series.append({**row, "expectedCount": expected, "gapCount": gaps})
        status = "empty" if not rows else "stale" if total_gaps > 0 or (age is not None and age > 7 * 86400) else "ready"
        return DataSourceHealthResponse(
            id="binance_research_series",
            name="币安研究序列",
            status=status,
            recordCount=count,
            coverageStart=cls._from_ms(first),
            coverageEnd=end,
            ageSeconds=max(age, 0) if age is not None else None,
            gapCount=total_gaps if computable else None,
            detail=f"{len(rows)} 组持久化序列，{computable} 组可计算缺口",
            metadata={"seriesCount": len(rows), "gapComputableSeriesCount": computable, "series": series},
            repairActions=["refresh_binance_snapshot"],
        )

    @staticmethod
    def _runtime_sources(snapshot, now):
        result = []
        for row in snapshot["runtime"]:
            age = max((now - row["heartbeatAt"]).total_seconds(), 0)
            status = component_status(row["component"], row["status"], row["heartbeatAt"],
                                      row["lastSuccessAt"], row["nextRunAt"], now)
            indicator = row["component"] == MARKET_INDICATORS_COMPONENT
            details = {
                "ready": "已完成上次采集，等待下次调度" if indicator else "心跳正常",
                "running": "正在采集", "starting": "等待首次就绪", "stopped": "已停止",
                "failed": "运行异常", "stale": "采集已逾期" if indicator else "心跳已超时",
                "empty": "服务器数据模式，本地指标采集按需启用",
            }
            result.append(
                DataSourceHealthResponse(
                    id=f"runtime:{row['component']}",
                    name=f"运行组件：{row['component']}",
                    status=status,
                    recordCount=0,
                    coverageEnd=row["lastSuccessAt"],
                    ageSeconds=age,
                    lastSuccessAt=row["lastSuccessAt"],
                    lastFailureAt=row["lastFailureAt"],
                    nextRunAt=row["nextRunAt"],
                    detail=(row["errorDetail"] or row["errorCode"] or details[status])
                    if status == "failed" else details[status],
                    metadata={},
                    repairActions=[],
                )
            )
        return result

    def _cache_source(self) -> DataSourceHealthResponse:
        backend = self._cache.runtime_backend
        detail = "本地内存缓存可用" if backend == "memory" else "缓存不可用"
        return DataSourceHealthResponse(
            id="runtime_cache",
            name="运行缓存",
            status="ready",
            recordCount=int(self._cache.local_entry_count),
            detail=detail,
            metadata={
                "backend": backend,
                "localEntryCount": int(self._cache.local_entry_count),
                "localByteSize": int(self._cache.local_byte_size),
            },
            repairActions=[],
        )

    async def _binance_source(self, now):
        health = self._binance.snapshot_service.health_snapshot()
        data = await self._binance.snapshot_service.get_market_page_snapshot_data()
        count = sum(len(data.get(key, {}).get("items", [])) for key in ("spot_ticker", "usdm_ticker", "usdm_mark"))
        updated = data.get("updated_at")
        end = self._from_ms(updated)
        age = (now - end).total_seconds() if end else None
        raw = health.get("status")
        status = raw if raw in {"ready", "failed", "stopped", "starting", "stale"} else "failed"
        on_demand = settings.uses_remote_data and raw == 'stopped'
        if on_demand:
            status = 'empty'
        return DataSourceHealthResponse(
            id="binance_live_snapshot",
            name="币安实时市场快照",
            status=status,
            recordCount=count,
            coverageEnd=end,
            ageSeconds=max(age, 0) if age is not None else None,
            detail='服务器数据模式，本地快照按需启用' if on_demand else health.get("error") or f"{health.get('activeStreams', 0)} 条活动流",
            metadata={
                "activeStreams": health.get("activeStreams", 0),
                "seedSuccessCount": health.get("seedSuccessCount", 0),
            },
            repairActions=["refresh_binance_snapshot"],
        )

    @staticmethod
    def _from_ms(value):
        # Windows' C runtime rejects dates before 1970. Arithmetic also handles
        # the epoch itself and retains millisecond precision.
        return datetime(1970, 1, 1) + timedelta(milliseconds=int(value)) if value is not None else None
