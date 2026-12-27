"""配置相关API路由"""
from __future__ import annotations

from typing import Any

from fastapi import Query, Request, Response
import ipaddress
from urllib.parse import urlparse
from fastapi import Depends

from app.contracts.frontend import FrontendContractRouter
from app.dependencies import (
    get_currency_rate_service,
    get_database_runtime,
    get_llm_config_service,
    get_runtime_services,
    get_data_health_service,
    get_binance_account_service,
)
from app.exceptions import AppError
from app.infra.executor import run_external_io
from app.services import fred_config_service
from app.services.market.symbol_catalog import get_supported_market_symbols
from app.contracts.dto.config import (
    FredConfigResponse,
    FredConfigUpdateRequest,
    LlmProviderConfigResponse,
    LlmProviderConfigUpdateRequest,
    SystemConfigResponse,
    CurrencyRatesResponse,
    BinanceAccountConfigResponse,
    BinanceAccountUpdateRequest,
    BinanceTradeHistoryResponse,
)
from app.contracts.data_health import AlphaPilotSyncResponse, DataHealthResponse, DataRepairCommand, DataRepairResponse
from app.product import APP_VERSION
from config import settings

router = FrontendContractRouter(frontend_contract_target="config")


def _require_private_account(request: Request, response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    if settings.PUBLIC_SITE:
        raise AppError("公开网站不提供本机账户和密钥接口", status_code=404)
    host = request.client.host if request.client else ""
    try:
        local = host in ("localhost", "testclient") or ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = False
    if not local:
        raise AppError("账户和密钥接口仅允许本机访问", status_code=403)
    origin = request.headers.get("origin")
    if origin:
        hostname = urlparse(origin).hostname or ""
        try:
            local_origin = hostname == "localhost" or ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            local_origin = False
        if not local_origin:
            raise AppError("不允许第三方网页访问本机账户和密钥", status_code=403)


@router.get("/fred-api-config", response_model=FredConfigResponse)
async def get_fred_config(request: Request, response: Response):
    _require_private_account(request, response)
    return await run_external_io(fred_config_service.read_config)


@router.put("/fred-api-config", response_model=FredConfigResponse)
async def update_fred_config(request: Request, response: Response, payload: FredConfigUpdateRequest):
    _require_private_account(request, response)
    return await run_external_io(lambda: fred_config_service.save_config(payload.apiKey.get_secret_value()))


@router.get("/fred-api-config/check", response_model=FredConfigResponse)
async def check_fred_config(request: Request, response: Response):
    _require_private_account(request, response)
    return await run_external_io(fred_config_service.check_config)


@router.get("/binance-account", response_model=BinanceAccountConfigResponse)
async def get_binance_account_config(request: Request, response: Response, service=Depends(get_binance_account_service)):
    _require_private_account(request, response)
    return await run_external_io(service.read_config)


@router.put("/binance-account", response_model=BinanceAccountConfigResponse)
async def update_binance_account_config(request: Request, response: Response, payload: BinanceAccountUpdateRequest,
                                        service=Depends(get_binance_account_service)):
    _require_private_account(request, response)
    changes = {"markets": payload.markets,
               "historyDays": payload.historyDays,
               "apiKey": payload.apiKey.get_secret_value() if payload.apiKey is not None else None,
               "apiSecret": payload.apiSecret.get_secret_value() if payload.apiSecret is not None else None}
    return await run_external_io(lambda: service.save_config(changes))


@router.get("/binance-account/check", response_model=BinanceAccountConfigResponse)
async def check_binance_account(request: Request, response: Response, service=Depends(get_binance_account_service)):
    _require_private_account(request, response)
    return await run_external_io(service.check_connection)


@router.get("/binance-trades", response_model=BinanceTradeHistoryResponse)
async def get_binance_trade_history(request: Request, response: Response,
                                   symbol: str = Query(pattern=r"^[\p{L}\p{N}/]{3,32}$"),
                                   days: int | None = Query(default=None, ge=1, le=90), refresh: bool = False,
                                   service=Depends(get_binance_account_service)):
    _require_private_account(request, response)
    return await service.history_async(symbol, days, refresh)


@router.get("/data-health", response_model=DataHealthResponse)
async def get_data_health(service=Depends(get_data_health_service)):
    return await service.get_health()


@router.post("/data-health/alphapilot/sync", response_model=AlphaPilotSyncResponse)
async def sync_alphapilot(request: Request, response: Response):
    _require_private_account(request, response)
    return {"status": request.app.state.alphapilot_sync.start()}


@router.post("/data-health/repair", response_model=DataRepairResponse)
async def repair_data_source(body: DataRepairCommand, service=Depends(get_data_health_service)):
    return await service.repair(body)


def _require_local_settings_request(request: Request) -> None:
    if settings.PUBLIC_SITE:
        raise AppError("公开网站不提供模型配置", status_code=404)
    host = request.client.host if request.client else ""
    if not host or host == "testclient":
        return
    if host == "localhost" or host == "::1" or host.startswith("127."):
        return
    raise AppError("配置接口仅允许本机访问", status_code=403)


def _read_local_config(request: Request, service) -> dict[str, Any]:
    _require_local_settings_request(request)
    return service.read_config()


def _save_local_config(request: Request, service, payload) -> dict[str, Any]:
    _require_local_settings_request(request)
    return service.save_config(payload.model_dump())


@router.get("/config", response_model=SystemConfigResponse)
async def get_config(
    database_runtime = Depends(get_database_runtime),
    runtime_services = Depends(get_runtime_services),
):
    """获取系统配置"""
    cache_service = runtime_services.infra.cache_service
    return SystemConfigResponse.model_validate({
        'version': APP_VERSION,
        'exchange': settings.EXCHANGE_ID,
        'symbols': get_supported_market_symbols(),
        'timeframe': settings.TIMEFRAME,
        'indicators': {
            'ema_period': settings.EMA_PERIOD,
            'rsi_period': settings.RSI_PERIOD,
            'macd_fast': settings.MACD_FAST,
            'macd_slow': settings.MACD_SLOW,
            'macd_signal': settings.MACD_SIGNAL
        },
        'runtime': {
            'app_role': settings.APP_RUNTIME_ROLE,
            'database_engine': database_runtime.engine.dialect.name,
            'database_source': database_runtime.source,
            'cache_backend': cache_service.runtime_backend if cache_service is not None else 'unavailable',
        },
    })


@router.get("/currencies", response_model=CurrencyRatesResponse)
async def get_currencies(
    currency_service = Depends(get_currency_rate_service),
):
    return await currency_service.get_rates()


@router.get("/llm-config", response_model=LlmProviderConfigResponse)
async def get_llm_config(
    request: Request,
    service = Depends(get_llm_config_service),
):
    return await run_external_io(lambda: _read_local_config(request, service))


@router.put("/llm-config", response_model=LlmProviderConfigResponse)
async def update_llm_config(
    request: Request,
    payload: LlmProviderConfigUpdateRequest,
    service = Depends(get_llm_config_service),
):
    return await run_external_io(lambda: _save_local_config(request, service, payload))


