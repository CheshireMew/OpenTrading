from __future__ import annotations

import asyncio
from app.infra.async_cleanup import AsyncCleanup
import math
from datetime import datetime, timezone
from typing import Any

from app.application.persistence_ports import ResearchAlertEvaluationPort
from app.contracts.research import ResearchAlertEvaluationResponse
from app.infra.executor import run_database
from config import settings
from utils.logger import logger
from app.services.periodic_task import PeriodicTask
from app.domain.research_alerts import should_trigger
from app.services.market.binance_market_observations import BinanceMarketObservations
from app.services.market.research_inputs import research_page, research_snapshot


class ResearchAlertRuntime:
    @property
    def notification_source(self):
        return self._research_repository

    def __init__(
        self,
        *,
        research_repository: ResearchAlertEvaluationPort,
        market_query_service,
        binance_market_service,
    ) -> None:
        self._research_repository = research_repository
        self._market_query = market_query_service
        self._binance_market = binance_market_service
        self._evaluation_lock = asyncio.Lock()
        self._chart_prices = None
        self._chart_technical = None
        self._periodic = PeriodicTask(
            "research-alert-runtime",
            self.evaluate_once,
            lambda: max(float(settings.RESEARCH_ALERT_INTERVAL_SECONDS), 10.0),
        )

    def monitor_health(self):
        states = {"research": self._periodic.health()}
        if self._chart_prices is not None:
            states["prices"] = self._chart_prices.health()
        if self._chart_technical is not None:
            states["technical"] = self._chart_technical.health()
        return states

    async def start(self, chart_market=None, chart_technical=None) -> None:
        if getattr(self, "_cleanup", None) is not None:
            await self._cleanup.close()
            self._cleanup = None
        if chart_market is not None and self._chart_prices is None:
            from app.services.chart_price_alert_runtime import ChartPriceAlertRuntime

            self._chart_prices = ChartPriceAlertRuntime(self._research_repository, chart_market)
            await self._chart_prices.start()
        if chart_technical is not None and self._chart_technical is None:
            from app.services.chart_technical_alert_runtime import ChartTechnicalAlertRuntime

            self._chart_technical = ChartTechnicalAlertRuntime(self._research_repository, chart_technical)
            await self._chart_technical.start()
        await self._periodic.start()

    async def shutdown(self) -> None:
        if getattr(self, "_cleanup", None) is None:
            actions = [("research.periodic", self._periodic.shutdown)]
            for name in ("_chart_technical", "_chart_prices"):
                owner = getattr(self, name)
                if owner is not None:
                    async def close_owner(name=name, owner=owner):
                        await owner.shutdown()
                        setattr(self, name, None)
                    actions.append((f"research.{name}", close_owner))
            self._cleanup = AsyncCleanup(actions)
        await self._cleanup.close()

    async def evaluate_once(self) -> ResearchAlertEvaluationResponse:
        async with self._evaluation_lock:
            evaluated_at = datetime.now(timezone.utc).replace(tzinfo=None)
            rules = await run_database(self._research_repository.list_enabled_alerts)
            rules = [
                rule
                for rule in rules
                if not rule.get("configuration", {}).get("chartSymbolId") and rule["metric"] != "portfolio_drift_pct"
            ]
            if not rules:
                return ResearchAlertEvaluationResponse(
                    evaluatedAt=evaluated_at,
                    ruleCount=0,
                    evaluatedCount=0,
                    triggeredCount=0,
                    unavailableCount=0,
                )

            snapshot, market_page = {}, None
            symbols = {rule["symbol"] for rule in rules if rule["metric"] != "rsi"}
            if symbols:
                try:
                    snapshot = await research_snapshot(self._binance_market, symbols=symbols)
                except Exception as exc:
                    logger.warning("Research snapshot unavailable: %s", exc)
            needs_market_page = any(rule["metric"] in {"breakout_score", "oi_change_1h_pct"} for rule in rules)
            if needs_market_page:
                try:
                    market_page = await research_page(self._binance_market)
                except Exception as exc:
                    logger.warning("Research monitor unavailable: %s", exc)

            observations = BinanceMarketObservations(snapshot, market_page)
            if needs_market_page:
                pairs = [(kind, key) for rule in rules if rule["metric"] in {"breakout_score", "oi_change_1h_pct"}
                         for key, kind in [observations.identity(rule["symbol"])] if key]
                try:
                    await observations.enrich(
                        self._binance_market.page, pairs, oi=any(r["metric"] == "oi_change_1h_pct" for r in rules),
                        breakout=any(r["metric"] == "breakout_score" for r in rules))
                except Exception as exc:
                    logger.warning("Research observation enrichment failed: %s", exc)
            evaluated_count = 0
            triggered_count = 0
            unavailable_count = 0
            for rule in rules:
                try:
                    value = await self._resolve_value(
                        rule,
                        snapshot=snapshot,
                        market_page=market_page,
                        observations=observations,
                    )
                    if value is None or not math.isfinite(value):
                        unavailable_count += 1
                        continue
                    saved = await run_database(
                        lambda rule=rule, value=value: self._research_repository.record_alert_evaluation(
                            rule["id"],
                            value=value,
                            evaluated_at=evaluated_at,
                            expected_version=rule["version"],
                        )
                    )
                    if saved is None:
                        unavailable_count += 1
                        continue
                    evaluated_count += 1
                    if saved["lastTriggeredAt"] == evaluated_at:
                        triggered_count += 1
                except Exception as exc:
                    unavailable_count += 1
                    logger.warning("Research alert evaluation failed for %s: %s", rule.get("id"), exc)

            return ResearchAlertEvaluationResponse(
                evaluatedAt=evaluated_at,
                ruleCount=len(rules),
                evaluatedCount=evaluated_count,
                triggeredCount=triggered_count,
                unavailableCount=unavailable_count,
            )

    async def _resolve_value(self, rule: dict[str, Any], *, snapshot, market_page, observations=None) -> float | None:
        if rule["metric"] == "rsi":
            data = await self._market_query.get_realtime(symbol=rule["symbol"], timeframe="1h", limit=200, use_ai=False)
            return self._float(data.indicators.rsi) if data.status == "fresh" and data.indicators else None
        projection = observations or BinanceMarketObservations(snapshot, market_page)
        metrics = projection.metrics(rule["symbol"])
        metric = rule["metric"]
        if metric == "breakout_score":
            kind = str((rule.get("configuration") or {}).get("scoreKind") or "max")
            metric = kind if kind in {"natural", "momentum"} else metric
        value = metrics.get(metric)
        if value is None and metric == "price":
            response = await self._market_query.get_current_price(symbol=rule["symbol"], timeframe="1h")
            if response.status != "fresh":
                return None
            return self._float(response.current_price)
        return value

    @staticmethod
    def _should_trigger(rule: dict[str, Any], value: float, evaluated_at: datetime) -> bool:
        return should_trigger(rule, value, evaluated_at)

    @staticmethod
    def _float(value: Any) -> float | None:
        try:
            parsed = float(value)
        except (TypeError, ValueError):
            return None
        return parsed if math.isfinite(parsed) else None
