"""Workspace request lifetime, service lookup and error translation."""

from __future__ import annotations
import asyncio
from typing import Literal
from fastapi import HTTPException
from starlette.requests import HTTPConnection
from app.contracts.frontend import FrontendContractRouter
from app.domain.chart_workspace import WorkspaceConflict
from app.infra.market_requests import run_until_disconnected
from app.services.chart_workspace_runs import PineCapacityError


Kind = Literal["layouts", "watchlists", "scripts"]


async def services(connection: HTTPConnection):
    runtime = connection.app.state.runtime_services.require_api().chart_workspace
    if runtime is None or runtime.closed:
        raise HTTPException(503, "图表工作台尚未就绪")
    return runtime


def document_error(exc):
    if isinstance(exc, KeyError):
        return HTTPException(404, "记录不存在")
    if isinstance(exc, WorkspaceConflict):
        return HTTPException(409, str(exc))
    if isinstance(exc, PineCapacityError):
        return HTTPException(429, str(exc))
    return HTTPException(422, str(exc))


def document_call(fn):
    try:
        return fn()
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc


def workspace_router():
    return FrontendContractRouter(
        frontend_contract_target="chartWorkspace", prefix="/chart-workspace", tags=["图表工作台"]
    )


async def run_connected(operation, request, cancelled):
    """Cancel expensive work on disconnect, and always drain both tasks."""
    async def disconnected():
        while not await request.is_disconnected():
            await asyncio.sleep(0.2)

    try:
        completed, result = await run_until_disconnected(
            operation, disconnected() if request is not None else None
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if not completed:
        raise HTTPException(499, cancelled)
    return result
