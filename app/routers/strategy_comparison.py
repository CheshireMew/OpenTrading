"""Shared comparison reads; activation is an explicit local/admin operation."""
from fastapi import Depends, HTTPException, Query, Request, Response

from app.contracts.frontend import FrontendContractRouter
from app.contracts.strategy_comparison import ComparisonStatus, ComparisonCurve, ComparisonFills, ComparisonStartCommand, ComparisonStopCommand, ComparisonHistory
from app.infra.executor import run_workspace
from app.services.strategy_comparison_history import comparison_history
from app.infra.persistence.strategy_comparison_repository import ComparisonConflict
from config import settings

router = FrontendContractRouter(frontend_contract_target="tools", prefix="/strategy-comparison", tags=["策略跟踪"])


async def service(request: Request):
    runtime = request.app.state.runtime_services.require_api().strategy_comparison
    if runtime is None:
        raise HTTPException(503, "策略跟踪服务尚未就绪")
    return runtime


@router.get("", response_model=ComparisonStatus)
async def get_strategy_comparison(response: Response, runtime=Depends(service)):
    response.headers["Cache-Control"] = "no-store"
    return await runtime.status(controls=not settings.PUBLIC_SITE)


@router.get("/curve", response_model=ComparisonCurve)
async def get_strategy_comparison_curve(since: int | None = Query(None, ge=0),
        until: int | None = Query(None, ge=0), limit: int = Query(1800, ge=100, le=4000), runtime=Depends(service)):
    return await runtime.curve(since, until=until, limit=limit)


@router.get("/history", response_model=ComparisonHistory)
async def get_strategy_comparison_history(since: int | None = Query(None, ge=0),
        until: int | None = Query(None, ge=0), limit: int = Query(1800, ge=100, le=4000)):
    try:
        return await run_workspace(lambda: comparison_history(since, until=until, limit=limit))
    except (OSError, ValueError) as exc:
        raise HTTPException(503, "历史回测结果暂不可用") from exc


@router.get("/fills", response_model=ComparisonFills)
async def get_strategy_comparison_fills(offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100), runtime=Depends(service)):
    return await runtime.fills(offset, limit)


async def control(runtime, operation):
    if settings.PUBLIC_SITE:
        raise HTTPException(403, "公开页面只展示跟踪结果")
    try:
        await operation()
    except ComparisonConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except (ValueError, TimeoutError) as exc:
        raise HTTPException(422, str(exc)) from exc
    return await runtime.status()


@router.post("/start", response_model=ComparisonStatus)
async def start_strategy_comparison(body: ComparisonStartCommand, runtime=Depends(service)):
    return await control(runtime, runtime.begin)


@router.post("/stop", response_model=ComparisonStatus)
async def stop_strategy_comparison(body: ComparisonStopCommand, runtime=Depends(service)):
    return await control(runtime, runtime.stop_tracking)
