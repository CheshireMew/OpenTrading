"""Chart workspace data endpoints."""

from __future__ import annotations
from typing import Literal
from fastapi import Depends, HTTPException, Query, Request, Response
from app.infra.market_data.chart import MarketHttpError
from app.infra.market_data.exchange import MarketDataError
from app.contracts.chart_alerts import TechnicalPreviewRequest, TechnicalPreview
from app.contracts.chart_workspace import ChartIntervalWindow
from app.contracts.chart_ticks import ChartTrades, ChartTickBars, TickTimeframe
from app.contracts.chart_footprint import FootprintRequest, ChartFootprints
from app.contracts.chart_derivatives import ChartDerivatives, DerivativesCollection
from app.routers.chart_access import services, workspace_router, run_connected


router = workspace_router()


@router.get("/derivatives", response_model=ChartDerivatives)
async def chart_derivatives(response: Response, symbol: str, hours: int = Query(24, ge=1, le=168),
                            at: int | None = Query(None, ge=1504224000000), service=Depends(services)):
    response.headers["Cache-Control"] = "no-store"
    if hours not in {1, 4, 24, 168}:
        raise HTTPException(422, "观察窗口支持 1 小时、4 小时、24 小时和 7 天")
    try:
        return await service.market.derivatives.get(symbol, hours, at)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/derivatives/track", response_model=DerivativesCollection)
async def chart_derivatives_track(symbol: str, service=Depends(services)):
    try:
        return await service.market.derivatives.track(symbol)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/interval-window", response_model=ChartIntervalWindow)
async def chart_interval_window(symbol: str, timeframe: str, time: int, service=Depends(services)):
    from app.services.chart_custom_intervals import interval_window
    from app.infra.executor import run_external_io

    try:
        info = await service.market.resolve(symbol)
        return await run_external_io(lambda: interval_window(info, timeframe, time))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


async def _tick_read(operation, request):
    try:
        return await run_connected(operation, request, "逐笔行情读取已取消")
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "逐笔行情不完整或暂时加载失败，请重试") from exc


@router.get("/trades", response_model=ChartTrades)
async def chart_trades(
    response: Response,
    symbol: str,
    limit: int = Query(1000, ge=1, le=1000),
    before: str | None = Query(None, pattern=r"^(0|[1-9]\d{0,18})$"),
    after: str | None = Query(None, pattern=r"^(0|[1-9]\d{0,18})$"),
    service=Depends(services),
    request: Request = None,
):
    response.headers["Cache-Control"] = "no-store"
    return await _tick_read(service.market.ticks.trades(symbol, limit=limit, before=before, after=after), request)


@router.post("/footprints", response_model=ChartFootprints)
async def chart_footprints(
    body: FootprintRequest, response: Response, service=Depends(services), request: Request = None
):
    response.headers["Cache-Control"] = "no-store"
    return await _tick_read(service.market.ticks.footprints(body), request)


@router.get("/tick-bars", response_model=ChartTickBars)
async def chart_tick_bars(
    response: Response,
    symbol: str,
    timeframe: TickTimeframe = "1T",
    limit: int = Query(1000, ge=1, le=1000),
    before: str | None = Query(None, pattern=r"^(0|[1-9]\d{0,18})$"),
    end: int | None = Query(None, ge=0),
    through: str | None = Query(None, pattern=r"^(0|[1-9]\d{0,18})$"),
    boundary: Literal["closed", "asof", "containing"] = "closed",
    service=Depends(services),
    request: Request = None,
):
    response.headers["Cache-Control"] = "no-store"
    return await _tick_read(
        service.market.ticks.bars(
            symbol, timeframe, limit=limit, before=before, end=end, through=through, boundary=boundary
        ),
        request,
    )


@router.post("/technical-alerts/preview", response_model=TechnicalPreview)
async def chart_technical_preview(
    body: TechnicalPreviewRequest, response: Response, service=Depends(services), request: Request = None
):
    response.headers["Cache-Control"] = "no-store"
    return await run_connected(service.technical.preview(body.symbol, body.spec), request, "技术警报核验已取消")
