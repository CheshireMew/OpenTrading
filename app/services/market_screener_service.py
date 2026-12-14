from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from operator import ge, le
from typing import Any

from app.application.persistence_ports import MarketScreenerRepositoryPort
from app.contracts.research import (
    MarketScreenerRunCommand,
    MarketScreenerRunPageResponse,
    MarketScreenerRunResponse,
    ResearchArchiveCommand,
    SavedMarketScreenerCreateCommand,
    SavedMarketScreenerListResponse,
    SavedMarketScreenerResponse,
    SavedMarketScreenerUpdateCommand,
)
from app.infra.executor import run_database
from app.services.market.binance_market_observations import BinanceMarketObservations
from app.services.market.research_inputs import research_page, research_snapshot
from app.exceptions import ServiceUnavailableError


class MarketScreenerService:
    def delete(self, screener_id: str, expected_version: int) -> None:
        self._repository.delete_screener(screener_id, expected_version)

    def __init__(
        self,
        *,
        repository: MarketScreenerRepositoryPort,
        binance_market_service,
        market_query_service=None,
        binance_web3_heat_rank_service=None,
    ) -> None:
        self._repository = repository
        self._binance = binance_market_service
        self._market_query = market_query_service
        self._web3_heat_ranks = binance_web3_heat_rank_service

    def list_screeners(self, *, include_archived: bool) -> SavedMarketScreenerListResponse:
        return SavedMarketScreenerListResponse(items=self._repository.list_screeners(include_archived=include_archived))

    def create(self, command: SavedMarketScreenerCreateCommand) -> SavedMarketScreenerResponse:
        return SavedMarketScreenerResponse.model_validate(self._repository.create_screener(self._payload(command)))

    def update(self, screener_id: str, command: SavedMarketScreenerUpdateCommand) -> SavedMarketScreenerResponse:
        return SavedMarketScreenerResponse.model_validate(
            self._repository.update_screener(screener_id, command.expectedVersion, self._payload(command))
        )

    def archive(
        self, screener_id: str, command: ResearchArchiveCommand, *, archived: bool
    ) -> SavedMarketScreenerResponse:
        return SavedMarketScreenerResponse.model_validate(
            self._repository.set_screener_archived(screener_id, command.expectedVersion, archived)
        )

    def list_runs(self, screener_id: str, *, offset: int, limit: int) -> MarketScreenerRunPageResponse:
        rows, total = self._repository.list_runs(screener_id, offset=offset, limit=limit)
        return MarketScreenerRunPageResponse(items=rows, total=total)

    async def run(self, screener_id: str, command: MarketScreenerRunCommand) -> MarketScreenerRunResponse:
        if command.asOf is not None:
            as_of = command.asOf.astimezone(timezone.utc).replace(tzinfo=None) if command.asOf.tzinfo else command.asOf
            return MarketScreenerRunResponse.model_validate(
                await run_database(lambda: self._repository.get_run_as_of(screener_id, as_of))
            )
        screener = await run_database(lambda: self._repository.get_screener(screener_id))
        result = await self.preview(screener["filters"])
        row = await run_database(lambda: self._repository.save_run(screener_id, result, expected_version=screener["version"]))
        return MarketScreenerRunResponse.model_validate(row)

    async def preview(self, filters: dict[str, Any]) -> dict[str, Any]:
        """Evaluate filters without saving a visitor's configuration or results."""
        page = await research_page(self._binance, quote=filters.get("quoteAsset", "USDT"), ready=True)
        required = {"spot_ticker", "usdm_ticker"} if filters.get("market", "all") == "all" else {filters["market"] + "_ticker"}
        if filters.get("minOiChange1hPct") is not None:
            required.add("usdm_ticker")
        snapshot = await research_snapshot(self._binance, required=required)
        observations = BinanceMarketObservations(snapshot, page)
        if any(not observations.groups[source] for source in required):
            raise ServiceUnavailableError("筛选所需的行情快照为空，未保存本次筛选")
        basic = {**filters, "minOiChange1hPct": None, "minBreakoutScore": None}
        candidates = self._filter(snapshot, page, basic, apply_limit=False, observations=observations, strict=True)
        await observations.enrich(
            self._binance.page, [(item["market"], item["symbol"]) for item in candidates],
            quote=filters.get("quoteAsset", "USDT"), oi=filters.get("minOiChange1hPct") is not None,
            breakout=filters.get("minBreakoutScore") is not None,
        )
        exchange_items = self._filter(snapshot, page, filters, apply_limit=False, observations=observations, strict=True)
        exchange_items = await self._apply_rsi_filters(exchange_items, filters)
        web3_items = await self._load_web3_items(filters)
        items = sorted(
            [*exchange_items, *web3_items],
            key=lambda item: (
                item.get("breakoutScore") if item.get("breakoutScore") is not None else -1,
                item.get("heatScore") if item.get("heatScore") is not None else -1,
                item.get("priceChangePct") if item.get("priceChangePct") is not None else -999,
                item.get("quoteVolume") or 0,
            ),
            reverse=True,
        )[: int(filters.get("limit") or 100)]
        evaluated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        updated_ms = max(int(snapshot.get("updated_at") or 0), int(page.updated_at or 0))
        snapshot_as_of = (
            datetime.fromtimestamp(updated_ms / 1000, tz=timezone.utc).replace(tzinfo=None)
            if updated_ms
            else evaluated_at
        )
        return {
            "filters_snapshot": filters,
            "result_items": items,
            "result_count": len(items),
            "snapshot_as_of": snapshot_as_of,
            "evaluated_at": evaluated_at,
        }

    async def _apply_rsi_filters(
        self,
        items: list[dict[str, Any]],
        filters: dict[str, Any],
    ) -> list[dict[str, Any]]:
        minimum = filters.get("minRsi")
        maximum = filters.get("maxRsi")
        if minimum is None and maximum is None:
            return items
        if self._market_query is None:
            raise ServiceUnavailableError("RSI 行情服务尚未就绪")
        semaphore = asyncio.Semaphore(8)

        async def enrich(item: dict[str, Any]) -> dict[str, Any] | None:
            async with semaphore:
                symbol = str(item["symbol"])
                quote = str(filters.get("quoteAsset") or "USDT").upper()
                normalized = f"{symbol[:-len(quote)]}/{quote}" if symbol.endswith(quote) else symbol
                if item.get("market") == "usdm":
                    normalized += ":PERPETUAL"
                try:
                    response = await self._market_query.get_realtime(symbol=normalized, timeframe="1h", limit=200, use_ai=False)
                    rsi = self._number(response.indicators.rsi if response.indicators else None)
                except Exception as exc:
                    raise ServiceUnavailableError(f"{normalized} 的 RSI 暂时无法计算，请稍后重试") from exc
                if getattr(response, "status", "fresh") != "fresh" or rsi is None or not 0 <= rsi <= 100:
                    raise ServiceUnavailableError(f"{normalized} 的 RSI 缺失或过期，未保存本次筛选")
                if minimum is not None and (rsi is None or rsi < minimum):
                    return None
                if maximum is not None and (rsi is None or rsi > maximum):
                    return None
                return {**item, "rsi": rsi}

        # The result limit applies after every eligibility condition. Keep work
        # bounded without making lower-ranked candidates unreachable.
        results = [None] * len(items)
        pending = iter(enumerate(items))

        async def worker():
            for index, item in pending:
                results[index] = await enrich(item)

        tasks = [asyncio.create_task(worker()) for _ in range(min(8, len(items)))]
        try:
            await asyncio.gather(*tasks)
        except BaseException:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise
        return [row for row in results if row is not None]

    async def _load_web3_items(self, filters: dict[str, Any]) -> list[dict[str, Any]]:
        if not filters.get("includeWeb3") or self._web3_heat_ranks is None:
            return []
        response = await self._web3_heat_ranks.get_web3_heat_rank_boards(
            chain_id=filters.get("web3ChainId"),
            size=min(100, max(30, int(filters.get("limit") or 100))),
        )
        board = response.boards.get("heat_score_desc")
        allow = {str(value).upper() for value in filters.get("symbols") or []}
        result: list[dict[str, Any]] = []
        for item in board.items if board else []:
            metrics = item.metrics
            symbol = str(item.symbol or "").upper()
            address = str(item.contract_address or "")
            if allow and symbol not in allow and address.upper() not in allow:
                continue
            change = self._number(metrics.percent_change_24h)
            volume = self._number(metrics.volume_24h)
            risk = self._number(metrics.smart_money_risk_level)
            if filters.get("minPriceChangePct") is not None and (
                change is None or change < filters["minPriceChangePct"]
            ):
                continue
            if filters.get("maxPriceChangePct") is not None and (
                change is None or change > filters["maxPriceChangePct"]
            ):
                continue
            if filters.get("minQuoteVolume") is not None and (
                volume is None or volume < filters["minQuoteVolume"]
            ):
                continue
            if filters.get("maxWeb3RiskLevel") is not None and (
                risk is None or risk > filters["maxWeb3RiskLevel"]
            ):
                continue
            if any(
                filters.get(key) is not None
                for key in (
                    "maxFundingRatePct",
                    "minBreakoutScore",
                    "minOiChange1hPct",
                    "minRsi",
                    "maxRsi",
                )
            ):
                continue
            result.append({
                "market": "web3",
                "assetClass": "web3",
                "symbol": symbol or address,
                "chainId": item.chain_id,
                "platform": item.platform,
                "contractAddress": address,
                "lastPrice": self._number(metrics.price),
                "priceChangePct": change,
                "quoteVolume": volume,
                "heatScore": item.heat_score,
                "web3RiskLevel": int(risk) if risk is not None else None,
                "rank": item.rank,
            })
        return result

    @staticmethod
    def _payload(command: SavedMarketScreenerCreateCommand) -> dict[str, Any]:
        return {
            "name": command.name.strip(),
            "description": command.description.strip(),
            "filters": command.filters.model_dump(),
        }

    @classmethod
    def _filter(cls, snapshot: dict[str, Any], page, filters: dict[str, Any], *, apply_limit=True,
                observations=None, strict=False) -> list[dict[str, Any]]:
        market = filters.get("market", "all")
        observations = observations or BinanceMarketObservations(snapshot, page)
        quote = str(filters.get("quoteAsset") or "USDT").upper()
        allow = set(filters.get("symbols") or [])
        result = []
        for source, symbol, metrics, score_item in observations.rows(market):
            if not symbol.endswith(quote) or (allow and symbol not in allow):
                continue
            change, volume = metrics["price_change_24h"], metrics["quote_volume"]
            funding, breakout, oi_change = metrics["funding_rate_pct"], metrics["breakout_score"], metrics["oi_change_1h_pct"]
            # A known failed condition rules out the instrument. Only require
            # extra observations for candidates which could still match.
            checks = [
                ("minPriceChangePct", change, ge, "涨跌幅"), ("maxPriceChangePct", change, le, "涨跌幅"),
                ("minQuoteVolume", volume, ge, "成交额"), ("minBreakoutScore", breakout, ge, "突破评分"),
                ("minOiChange1hPct", oi_change, ge, "持仓量变化"),
            ]
            if source == "usdm":
                checks.append(("maxFundingRatePct", funding, le, "资金费率"))
            active = [(value, compare, filters[key], label)
                      for key, value, compare, label in checks if filters.get(key) is not None]
            if any(value is not None and not compare(value, limit) for value, compare, limit, _ in active):
                continue
            if strict and filters.get("minOiChange1hPct") is not None and symbol not in observations.groups["usdm_ticker"]:
                if allow:
                    raise ServiceUnavailableError(f"{symbol} 未取得对应合约的持仓量，未保存本次筛选")
                continue
            missing = next((label for value, _, _, label in active if value is None), None)
            if missing:
                if strict:
                    raise ServiceUnavailableError(f"{symbol} 缺少{missing}，未保存不完整的筛选结果")
                continue
            result.append(
                {
                    "market": source,
                    "symbol": symbol,
                    "lastPrice": metrics["price"],
                    "priceChangePct": change,
                    "quoteVolume": volume,
                    "fundingRatePct": funding,
                    "breakoutScore": breakout,
                    "oiChange1hPct": oi_change,
                    "verdict": score_item.get("verdict") if score_item else None,
                }
            )
        result.sort(
            key=lambda item: (
                item.get("breakoutScore") if item.get("breakoutScore") is not None else -1,
                item.get("priceChangePct") if item.get("priceChangePct") is not None else -999,
                item.get("quoteVolume") or 0,
            ),
            reverse=True,
        )
        return result[: int(filters.get("limit") or 100)] if apply_limit else result

    @staticmethod
    def _number(value: Any) -> float | None:
        try:
            return float(value)
        except (TypeError, ValueError):
            return None
