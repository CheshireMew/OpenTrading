from typing import Literal

from fastapi import Depends, Query, Request

from app.contracts.dto.equity_catalog import EquityCatalogResponse, EquityFinancialBatchResponse, EquityScreenResponse
from app.contracts.frontend import FrontendContractRouter
from app.dependencies import get_equity_catalog_service
from app.routers.chart_access import run_connected, services


router = FrontendContractRouter(frontend_contract_target="market", tags=["Market Data"])


@router.get("/equities/catalog", response_model=EquityCatalogResponse)
async def get_equity_catalog(
    refresh: bool = Query(False),
    service=Depends(get_equity_catalog_service),
):
    return await service.get_catalog(refresh=refresh)


@router.get("/equities/screener", response_model=EquityScreenResponse)
async def get_equity_screen(
    request: Request,
    symbols: str = Query(..., min_length=1, max_length=1400),
    timeframe: Literal["5m", "15m", "1h", "4h", "1d"] = Query("15m"),
    close_time: int | None = Query(None, ge=1),
    bars: bool = Query(False),
    service=Depends(get_equity_catalog_service),
    workspace=Depends(services),
):
    catalog = await service.get_catalog()
    return await run_connected(
        workspace.market.equity_screener.screen(catalog, symbols, timeframe, close_time, bars),
        request, "股票代币行情请求已取消",
    )


@router.get("/equities/financials", response_model=EquityFinancialBatchResponse)
async def get_equity_financials(
    request: Request,
    tickers: str = Query(..., min_length=1, max_length=100),
    service=Depends(get_equity_catalog_service),
    workspace=Depends(services),
):
    catalog = await service.get_catalog()
    return await run_connected(
        workspace.market.equity_screener.financials(catalog, tickers), request, "股票财报请求已取消"
    )
