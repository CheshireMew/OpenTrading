from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Callable, Coroutine
from datetime import timedelta
from typing import Any

from app.application.errors import InvalidRequestError
from app.exceptions import AppError

from app.infra.cache import CacheService, optional_cache_aget, optional_cache_aset
from app.services.market.symbol_catalog import get_market_symbol_source, resolve_market_asset
from app.infra.executor import run_tool
from app.services.shared_requests import SharedRequests
from app.contracts.tools import ComparePairsCommand, DCA_MAX_DAYS, DCA_STRATEGY_KEYS, SimulateDcaCommand
from app.services.tools.dca_service import DCAService, resolve_dca_asset
from app.services.tools.pair_compare_service import PairCompareService
from config import settings
from utils.logger import logger
from utils.time import now_in_timezone


class ToolsAppService:
    def __init__(
        self,
        dca_service: DCAService,
        pair_compare_service: PairCompareService,
        cache_service: CacheService | None = None,
    ) -> None:
        self.dca_service = dca_service
        self.pair_compare_service = pair_compare_service
        self.cache_service = cache_service
        self._reads = SharedRequests()

    async def _shared_request(self, key: str, action: Callable[[], Coroutine[Any, Any, dict]]) -> dict:
        try:
            async with asyncio.timeout(settings.TOOL_REQUEST_TIMEOUT_SECONDS):
                return await self._reads.run(
                    key, action, limit=max(1, settings.BLOCKING_TOOL_MAX_WORKERS) * 2,
                    busy=lambda: AppError("工具计算队列已满，请稍后重试", status_code=429),
                )
        except TimeoutError as exc:
            raise AppError("工具计算超时，请缩短时间范围后重试", status_code=504) from exc

    @staticmethod
    def _dca_cache_key(command: SimulateDcaCommand, start_date_str: str) -> str:
        raw = (
            f"{command.symbol}:{start_date_str}:{command.amount}:{command.investment_time}:"
            f"{command.timezone}:{command.strategy}:{json.dumps(command.strategy_params or {}, sort_keys=True)}"
        )
        return f"dca:v5:{hashlib.md5(raw.encode()).hexdigest()}"

    def _validate_dca(self, command: SimulateDcaCommand) -> None:
        try:
            resolve_dca_asset(command.symbol)
        except ValueError as exc:
            raise InvalidRequestError(str(exc)) from exc
        if command.strategy not in DCA_STRATEGY_KEYS:
            raise InvalidRequestError(f"无效策略。可选: {list(DCA_STRATEGY_KEYS)}")

    def _validate_compare(self, command: ComparePairsCommand) -> tuple[str, str]:
        if command.timeframe not in {"5m", "15m", "1h", "4h", "1d", "1w", "1M"}:
            raise InvalidRequestError("对比周期不受支持")
        symbol_a = command.symbol_a.strip().upper()
        symbol_b = command.symbol_b.strip().upper()
        resolved_a = resolve_market_asset(symbol_a)
        resolved_b = resolve_market_asset(symbol_b)
        # Configured favourites are not the exchange's listing universe. Use
        # the same resolver as the history reader, including qualified venues.
        if resolved_a is None or resolved_a["asset_class"] == "cash":
            raise InvalidRequestError(f"无效标的 {symbol_a}")
        if resolved_b is None or resolved_b["asset_class"] == "cash":
            raise InvalidRequestError(f"无效标的 {symbol_b}")
        source_a = get_market_symbol_source(symbol_a) if resolved_a["asset_class"] == "crypto" else None
        source_b = get_market_symbol_source(symbol_b) if resolved_b["asset_class"] == "crypto" else None
        if resolved_a["symbol"] == resolved_b["symbol"] or (
            source_a is not None and source_b is not None and source_a.storage_symbol == source_b.storage_symbol
        ):
            raise InvalidRequestError("两个标的不能相同")
        if source_a and source_b:
            try:
                PairCompareService.validate_window(command.days, command.timeframe)
            except ValueError as exc:
                raise InvalidRequestError(str(exc)) from exc
        return symbol_a, symbol_b

    async def simulate_dca(self, command: SimulateDcaCommand) -> dict:
        self._validate_dca(command)
        try:
            today = now_in_timezone(command.timezone).date()
        except Exception as exc:
            raise InvalidRequestError("无效时区") from exc
        start_date = command.start_date or (today - timedelta(days=command.days or 365))
        if start_date > today:
            raise InvalidRequestError("定投开始日期不能晚于今天")
        if (today - start_date).days > DCA_MAX_DAYS:
            raise InvalidRequestError(f"定投历史范围不能超过 {DCA_MAX_DAYS} 天")
        start_date_str = start_date.isoformat()
        cache_key = self._dca_cache_key(command, start_date_str)
        cached = await optional_cache_aget(self.cache_service, cache_key)
        if cached:
            return cached

        return await self._shared_request(cache_key, lambda: self._calculate_dca(command, start_date_str, cache_key))

    async def _calculate_dca(self, command: SimulateDcaCommand, start_date_str: str, cache_key: str) -> dict:
        result = await run_tool(
            lambda: self.dca_service.calculate_dca(
                symbol=command.symbol,
                start_date_str=start_date_str,
                end_date_str=None,
                daily_investment=command.amount,
                target_time_str=command.investment_time,
                timezone=command.timezone,
                strategy=command.strategy,
                strategy_params=command.strategy_params,
            ),
        )
        if "error" in result:
            raise InvalidRequestError(str(result.get("error")))
        await optional_cache_aset(
            self.cache_service,
            cache_key,
            result,
            ttl=settings.DCA_CACHE_TTL,
            default_ttl=settings.DCA_CACHE_TTL,
        )
        return result

    async def compare_pairs(self, command: ComparePairsCommand) -> dict:
        symbol_a, symbol_b = self._validate_compare(command)
        key = json.dumps(["compare", symbol_a, symbol_b, command.days, command.timeframe])
        return await self._shared_request(key, lambda: self._compare_pairs(command, symbol_a, symbol_b))

    async def _compare_pairs(self, command: ComparePairsCommand, symbol_a: str, symbol_b: str) -> dict:
        logger.info(f"标的对比请求: {symbol_a} vs {symbol_b}, {command.days}天, {command.timeframe}")
        result = await run_tool(
            lambda: self.pair_compare_service.compare_pairs(symbol_a, symbol_b, command.days, command.timeframe),
        )
        if "error" in result:
            raise InvalidRequestError(str(result.get("error")))
        return result
