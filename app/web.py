from __future__ import annotations

from pathlib import Path
import os

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse

from app.exceptions import NotFoundError
from app.infra.executor import run_database
from app.lifecycle import build_health_payload
from app.product import API_PREFIX
from app.runtime import RuntimeRole, runtime_role_has_target
from app.routers import config_router, market, research, tools, chart_workspace, strategy_comparison
from config import settings

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIST_DIR = BASE_DIR / "frontend" / "dist"
FRONTEND_INDEX_FILE = FRONTEND_DIST_DIR / "index.html"


def _resolve_frontend_asset(path: str) -> Path | None:
    if not FRONTEND_DIST_DIR.exists():
        return None

    candidate = (FRONTEND_DIST_DIR / path).resolve()
    frontend_root = FRONTEND_DIST_DIR.resolve()
    if frontend_root not in candidate.parents and candidate != frontend_root:
        return None
    if candidate.is_file():
        return candidate
    return None


def _frontend_not_ready_payload() -> dict[str, str]:
    return {
        "message": "OpenTrading API is running",
        "docs": "/docs",
        "frontend_dev": f"http://127.0.0.1:{settings.FRONTEND_DEV_PORT}",
    }


def _frontend_dev_redirect(request: Request):
    target = os.environ.get("OPENTRADING_FRONTEND_DEV_URL", "").rstrip("/")
    if not target:
        return None
    destination = target + request.url.path
    if request.url.query:
        destination += "?" + request.url.query
    return RedirectResponse(destination, status_code=307, headers={"Cache-Control": "no-store"})


async def root(request: Request):
    redirect = _frontend_dev_redirect(request)
    if redirect is not None:
        return redirect
    if FRONTEND_INDEX_FILE.exists():
        return FileResponse(str(FRONTEND_INDEX_FILE))
    return _frontend_not_ready_payload()


async def health_check(request: Request):
    payload, status_code = await run_database(lambda: build_health_payload(request.app))
    return JSONResponse(status_code=status_code, content=payload)


async def liveness_check(request: Request):
    payload, status_code = build_health_payload(request.app, include_background=False)
    return JSONResponse(status_code=status_code, content=payload)


async def frontend_fallback(full_path: str, request: Request):
    reserved_paths = {"api", "docs", "redoc", "openapi.json", "health"}
    if full_path in reserved_paths or any(full_path.startswith(f"{prefix}/") for prefix in reserved_paths):
        raise NotFoundError("Not found")

    redirect = _frontend_dev_redirect(request)
    if redirect is not None:
        return redirect

    if not FRONTEND_INDEX_FILE.exists():
        raise NotFoundError("Frontend build not found")

    asset = _resolve_frontend_asset(full_path)
    if asset:
        return FileResponse(str(asset))
    return FileResponse(str(FRONTEND_INDEX_FILE))


def remote_data_routes():
    # Match the tracker and continuous collectors skipped by the local runtime.
    # Public access is independent of data ownership. New routes stay local.
    # The immutable history belongs to this app release, even with a remote live ledger.
    reads = {
        "get_strategy_comparison",
        "get_strategy_comparison_curve",
        "get_strategy_comparison_fills",
        "get_market_indicators",
        "get_binance_market_page",
        "get_binance_market_snapshot",
        "get_market_observations",
    }
    # The relay rejects these commands locally, without contacting the server.
    controls = {"start_strategy_comparison", "stop_strategy_comparison"}
    routes = []
    for source in (strategy_comparison.router, *market.MARKET_ROUTERS):
        for route in source.routes:
            methods = getattr(route, "methods", None) or set()
            name = getattr(route, "name", "")
            if name in reads and "GET" in methods:
                routes.append((API_PREFIX + route.path, {"GET"}, name))
            elif name in controls and "POST" in methods:
                routes.append((API_PREFIX + route.path, {"POST"}, name))
    return routes


def register_app_routes(app: FastAPI, *, role: RuntimeRole) -> None:
    if runtime_role_has_target(role, "api"):
        if settings.PUBLIC_SITE:
            from app.public_site import public_route
            # Select the leaf routes before inclusion. FastAPI may defer nested
            # router resolution; inspecting app.routes after inclusion misses it.
            for source in (chart_workspace.router, strategy_comparison.router, *market.MARKET_ROUTERS, tools.router, research.router, config_router.router):
                selected = APIRouter()
                selected.routes.extend(route for route in source.routes if public_route(route))
                app.include_router(selected, prefix=f"{API_PREFIX}/tools" if source is tools.router else API_PREFIX)
        else:
            app.include_router(chart_workspace.router, prefix=API_PREFIX)
            app.include_router(strategy_comparison.router, prefix=API_PREFIX)
            app.include_router(market.router, prefix=API_PREFIX, tags=["市场数据"])
            app.include_router(tools.router, prefix=f"{API_PREFIX}/tools", tags=["工具"])
            app.include_router(research.router, prefix=API_PREFIX, tags=["研究追踪"])
            app.include_router(config_router.router, prefix=API_PREFIX, tags=["配置"])
    app.add_api_route("/", root, methods=["GET"], include_in_schema=False)
    app.add_api_route("/health", health_check, methods=["GET"])
    app.add_api_route("/health/live", liveness_check, methods=["GET"], include_in_schema=False)
    if runtime_role_has_target(role, "api"):
        app.add_api_route("/{full_path:path}", frontend_fallback, methods=["GET"], include_in_schema=False)
