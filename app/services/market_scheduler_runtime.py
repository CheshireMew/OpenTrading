from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from app.application.indicators.market_cron import MarketIndicatorCronJob, IndicatorSourcesUnavailable
from app.infra.executor import run_background, run_database
from app.application.persistence_ports import DataRetentionCleanup, IndicatorRepositoryPort
from config import settings
from app.infra.persistence.runtime_status_repository import (
    BACKGROUND_COMPONENT,
    MARKET_INDICATORS_COMPONENT,
    RuntimeStatusRepository,
)

logger = logging.getLogger(__name__)


class MarketSchedulerRuntime:
    def __init__(
        self,
        *,
        indicator_repository: IndicatorRepositoryPort,
        cleanup_old_data: DataRetentionCleanup,
        runtime_status_repository: RuntimeStatusRepository | None = None,
        derivatives_collector=None,
    ) -> None:
        self._cleanup_old_data_callback = cleanup_old_data
        self.scheduler = AsyncIOScheduler()
        self._runtime_status = runtime_status_repository
        self._owner_id = ""
        self.derivatives_collector = derivatives_collector
        self._indicator_lock = asyncio.Lock()
        self._bootstrap_task: asyncio.Task[None] | None = None
        self._indicator_repository = indicator_repository
        self._job = None if settings.uses_remote_data else MarketIndicatorCronJob(
            repository=indicator_repository,
            providers=_build_indicator_providers(),
        )

    async def start(self, owner_id: str = "") -> None:
        if self.scheduler.running:
            logger.info("Market Indicator Scheduler already running, skip duplicate start.")
            if self._bootstrap_task is not None and not self._owner_id:
                await self._bootstrap_task
            return

        self._owner_id = owner_id
        if not settings.uses_remote_data:
            self.scheduler.add_job(
                self._run_market_indicator_job,
                'interval',
                hours=settings.MARKET_CRON_INTERVAL_HOURS,
                id='fetch_market_indicators',
                replace_existing=True,
                coalesce=True,
                max_instances=1,
            )

        self.scheduler.add_job(
            self._cleanup_old_data,
            'interval',
            hours=24,
            next_run_time=datetime.now(timezone.utc),
            id='data_retention_cleanup',
            replace_existing=True,
            coalesce=True,
            max_instances=1,
        )

        if self._runtime_status is not None and owner_id:
            self.scheduler.add_job(
                self._heartbeat,
                'interval',
                seconds=settings.BACKGROUND_HEARTBEAT_INTERVAL_SECONDS,
                id='background_heartbeat',
                replace_existing=True,
                coalesce=True,
                max_instances=1,
            )

        self.scheduler.start()
        if self.derivatives_collector is not None:
            await self.derivatives_collector.start()
        if not settings.uses_remote_data:
            self._bootstrap_task = asyncio.create_task(
                self._run_first_collection(),
                name="market-indicators-first-collection",
            )
            if not owner_id:
                await self._bootstrap_task
            else:
                # The worker owns a running scheduler even during a slow seed.
                # Keep reporting provider failures via the component health.
                self._bootstrap_task.add_done_callback(self._bootstrap_done)
        if settings.uses_remote_data:
            logger.info('Remote market data enabled; local indicator collection is on demand.')
        else:
            logger.info(f"Market Indicator Scheduler Started. Fetching every {settings.MARKET_CRON_INTERVAL_HOURS} hours.")

    async def _run_market_indicator_job(self) -> None:
        async with self._indicator_lock:
            if self._job is None:
                self._job = MarketIndicatorCronJob(repository=self._indicator_repository, providers=_build_indicator_providers())
            next_run_at = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(
                hours=settings.MARKET_CRON_INTERVAL_HOURS
            )
            if self._runtime_status is not None and self._owner_id:
                await run_background(
                    lambda: self._runtime_status.mark_running(
                        MARKET_INDICATORS_COMPONENT,
                        self._owner_id,
                        next_run_at=next_run_at,
                    )
                )
            try:
                data_points = await self._job.collect()
                await run_database(lambda: self._job.persist(data_points))
            except Exception as exc:
                error_detail = str(exc)
                if self._runtime_status is not None and self._owner_id:
                    await run_background(
                        lambda: self._runtime_status.mark_failed(
                            MARKET_INDICATORS_COMPONENT,
                            self._owner_id,
                            error_code="collection_failed",
                            error_detail=error_detail,
                            next_run_at=next_run_at,
                        )
                    )
                raise
            if self._runtime_status is not None and self._owner_id:
                await run_background(
                    lambda: self._runtime_status.mark_success(
                        MARKET_INDICATORS_COMPONENT,
                        self._owner_id,
                        next_run_at=next_run_at,
                    )
                )

    async def _heartbeat(self) -> None:
        if self._runtime_status is not None and self._owner_id:
            await run_background(
                lambda: self._runtime_status.heartbeat(BACKGROUND_COMPONENT, self._owner_id)
            )

    @staticmethod
    def _bootstrap_done(task):
        if not task.cancelled() and task.exception() is not None:
            logger.error("Initial indicator job failed: %s", task.exception())

    async def _run_first_collection(self) -> None:
        try:
            await self._run_market_indicator_job()
        except IndicatorSourcesUnavailable:
            logger.warning("Market data unavailable, retrying in one minute.")
            self.scheduler.add_job(
                self._run_first_collection, "date", run_date=datetime.now(timezone.utc) + timedelta(minutes=1),
                id="retry_market_indicators", replace_existing=True,
            )
        except Exception:
            logger.exception("Initial market indicator collection failed.")
            raise

    async def _cleanup_old_data(self) -> None:
        await run_background(self._cleanup_old_data_callback)

    async def shutdown(self) -> None:
        if self.derivatives_collector is not None:
            await self.derivatives_collector.shutdown()
        if self.scheduler.running:
            self.scheduler.shutdown(wait=False)
        if self._bootstrap_task is not None:
            if not self._bootstrap_task.done():
                self._bootstrap_task.cancel()
            await asyncio.gather(self._bootstrap_task, return_exceptions=True)
            self._bootstrap_task = None


def _build_indicator_providers():
    from app.infra.market_data.indicators.onchain_provider import OnchainProvider
    from app.infra.market_data.indicators.sentiment_provider import SentimentProvider
    from app.infra.market_data.indicators.tech_calculator import TechCalculatorProvider

    return [
        OnchainProvider(),
        SentimentProvider(),
        TechCalculatorProvider(),
    ]
