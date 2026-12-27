"""One startup-owned chart workspace and run owner, never built by requests."""
from app.infra.executor import run_workspace
from app.infra.async_cleanup import AsyncCleanup
from app.infra.research_files import lock
from app.services.chart_workspace_seed import seed_workspace
from app.infra.persistence.chart_workspace_repository import ChartWorkspaceStore
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.services.chart_onchain_market import ChartOnchainMarket
from app.services.chart_hyperliquid import ChartHyperliquidMarket
from app.services.chart_daily_history import ChartDailyHistory
from app.services.chart_workspace_runs import ChartPineRuns
from app.services.chart_pattern_search import ChartPatternSearch
from app.services.web_push_runtime import WebPushRuntime
from app.services.chart_technical_alerts import ChartTechnicalAlerts
from app.infra.persistence.personal_sync_repository import PersonalSyncRepository
from config import settings


class ChartWorkspaceRuntime:
    def __init__(self, binance, indexes, *, root=None, kline_store=None, market_data=None):
        self.store = ChartWorkspaceStore(root)
        self._ownership = lock(self.store.root / "runtime-owner")
        try:
            self._ownership.__enter__()
        except OSError as exc:
            raise RuntimeError("已有 API 进程持有图表工作台，请先停止旧进程") from exc
        try:
            seed_workspace(self.store)
            self.runs = ChartPineRuns(self.store, None)
            client = getattr(getattr(binance, "spot", None), "client", None)
            self.market = ChartWorkspaceMarket(binance, indexes, kline_store=kline_store,
                daily_history=ChartDailyHistory(market_data) if market_data is not None else None,
                hyperliquid=ChartHyperliquidMarket(),
                onchain=ChartOnchainMarket(cache_service=getattr(client, "cache_service", None)))
            self.runs.market = self.market
            # Live alerts cannot queue behind historical backtests.
            self.technical = ChartTechnicalAlerts(self.market)
            self.patterns = ChartPatternSearch(self.market)
            self.sync=PersonalSyncRepository(self.store.root/'sync',max_vault_bytes=settings.PERSONAL_SYNC_MAX_VAULT_BYTES,
                max_total_bytes=settings.PERSONAL_SYNC_MAX_TOTAL_BYTES,max_vaults=settings.PERSONAL_SYNC_MAX_VAULTS)
            self.push = WebPushRuntime(self.store.root / 'push', self.market,
                subject=settings.WEB_PUSH_SUBJECT or 'https://' + settings.PUBLIC_HOST,max_symbols=settings.WEB_PUSH_MAX_SYMBOLS,technical=self.technical)
            self.closed = False
        except BaseException:
            self._ownership.__exit__(None, None, None)
            raise

    async def close(self):
        # closed stops admission; cleanup completion is tracked separately so
        # a failed release can be retried without reopening the workspace.
        self.closed = True
        if not hasattr(self, "_worker_cleanup"):
            self._worker_cleanup = AsyncCleanup((
                ("workspace.push", self.push.close),
                ("workspace.technical", self.technical.close),
                ("workspace.patterns", self.patterns.close),
                ("workspace.runs", self.runs.close),
            ))
            self._market_cleanup = AsyncCleanup((("workspace.market", self.market.close),))
            self._ownership_cleanup = AsyncCleanup((("workspace.ownership",
                lambda: run_workspace(lambda: self._ownership.__exit__(None, None, None))),))
            self._cleanup = AsyncCleanup((("workspace", self._close_resources),))
        await self._cleanup.close()

    async def _close_resources(self):
        # Market access and process ownership outlive every worker using them.
        await self._worker_cleanup.close()
        await self._market_cleanup.close()
        await self._ownership_cleanup.close()
