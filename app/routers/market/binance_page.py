from __future__ import annotations

from typing import Literal

from fastapi import Depends, Query

from config import settings

from app.contracts.frontend import FrontendContractRouter
from app.dependencies import get_binance_market_intel_service
from app.contracts.dto.binance.page import (
    BinanceLinkageRequest,
    BinanceLinkageResponse,
    BinanceMarketPageResponse,
    BinanceMarketPairsResponse,
    BinanceMarketScoresResponse,
    BinanceMarketSourceSnapshotResponse,
)
from app.contracts.dto.binance.usdm import BinanceContractResearchDetailResponse
from app.contracts.dto.market_history import MarketHistoryResponse


router = FrontendContractRouter(frontend_contract_target="market", tags=["Market Data"])

BINANCE_CHART_INTERVALS = {"5m", "15m", "1h", "4h", "1d"}


@router.get("/binance/market/snapshot", response_model=BinanceMarketSourceSnapshotResponse)
async def get_binance_market_snapshot(service=Depends(get_binance_market_intel_service)):
    return await service.snapshot_service.get_market_page_snapshot_data()


@router.get("/binance/market/observations", response_model=dict[str, dict[str, float | None]])
async def get_market_observations(symbols: str = Query(max_length=4096), extended: bool = False,
        service=Depends(get_binance_market_intel_service)):
    """Shared public observations. Visitors evaluate their own alert rules."""
    # Qualified spot/perpetual identities need their slash for the shared
    # market resolver. Only bare spot pairs use the compact legacy key.
    requested = {value if ":" in value else value.replace("/", "")
                 for symbol in symbols.split(",") if (value := symbol.strip().upper())}
    if len(requested) > 100:
        from fastapi import HTTPException
        raise HTTPException(422, "At most 100 symbols are allowed")
    return await service.observations.get_many(requested, extended=extended)


@router.get("/binance/market/pairs", response_model=BinanceMarketPairsResponse)
async def get_binance_market_pairs(service=Depends(get_binance_market_intel_service)):
    return await service.page.get_pairs()


@router.get("/binance/market/scores", response_model=BinanceMarketScoresResponse)
async def get_binance_market_scores(
    since: int = Query(0, ge=0),
    min_change_pct: float = Query(5.0, ge=1, le=30),
    asset_class: Literal["crypto", "tradfi", "all"] = Query("all"),
    view_id: str = Query("", max_length=64),
    priority: str = Query("", max_length=1500),
    service=Depends(get_binance_market_intel_service),
):
    return service.page.get_scores(
        since, min_change_pct=min_change_pct, view_id=view_id, asset_class=asset_class,
        priority=tuple(priority.split(",")[:20]) if priority else (),
    )


@router.post("/binance/market/linkage", response_model=BinanceLinkageResponse)
async def get_binance_market_linkage(
    request: BinanceLinkageRequest, service=Depends(get_binance_market_intel_service),
):
    return await service.page.get_linkage(request, listed_only=settings.PUBLIC_SITE)


@router.get("/binance/market/page", response_model=BinanceMarketPageResponse)
async def get_binance_market_page(
    min_rise_pct: float = Query(5.0, ge=0.5, le=50.0),
    limit: int = Query(24, ge=1, le=30),
    quote_asset: str = Query("USDT", min_length=2, max_length=10),
    service = Depends(get_binance_market_intel_service),
):
    return await service.page.get_page(
        min_rise_pct=min_rise_pct,
        limit=limit,
        quote_asset=quote_asset,
    )


@router.get("/binance/market/contract_detail", response_model=BinanceContractResearchDetailResponse)
async def get_binance_market_contract_detail(
    symbol: str = Query(..., min_length=3, max_length=32),
    period: str = Query("1h"),
    limit: int = Query(72, ge=1, le=500),
    service = Depends(get_binance_market_intel_service),
):
    return await service.usdm.get_contract_research_detail(symbol=symbol, period=period, limit=limit)


@router.get("/binance/market/klines", response_model=MarketHistoryResponse)
async def get_binance_market_klines(
    symbol: str = Query(..., min_length=3, max_length=32),
    market: str = Query("spot", pattern="^(spot|usdm)$"),
    interval: str = Query("15m"),
    limit: int = Query(1000, ge=1, le=1000),
    start_time: int | None = Query(None, ge=0),
    end_time: int | None = Query(None, ge=0),
    service = Depends(get_binance_market_intel_service),
):
    if interval not in BINANCE_CHART_INTERVALS:
        from app.exceptions import AppError
        raise AppError("Unsupported Binance chart interval", status_code=400)
    return await service.page.get_chart_klines(
        market=market,
        symbol=symbol,
        interval=interval,
        limit=limit,
        start_time=start_time,
        end_time=end_time,
    )
