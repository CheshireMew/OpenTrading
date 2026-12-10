from __future__ import annotations

import asyncio
import time
from typing import Literal
from anyio import CancelScope
from fastapi import Depends, Header, HTTPException, Path, Query, Request, Response, WebSocket, WebSocketDisconnect
from starlette.requests import HTTPConnection
from app.contracts.frontend import FrontendContractRouter
from app.contracts.chart_workspace import (
    ChartSymbol,
    ChartBars,
    ChartQuote,
    WorkspaceDocument,
    WorkspaceWrite,
    PineSeedData,
    PineRun,
    PineRunRequest,
    PineRecords,
    PineCapabilities,
    PineRunPage,
    PineRunDeleteRequest,
    PineRunDeleteResponse,
    FundingSettlements,
    PineCurrencyRates,
    PineExternalData,
)
from app.infra.executor import run_workspace
from app.infra.market_data.chart import MarketHttpError
from app.infra.market_data.exchange import MarketDataError
from app.infra.persistence.chart_workspace_repository import WorkspaceConflict
from app.services.chart_workspace_runs import PineCapacityError
from app.contracts.chart_patterns import PatternSearchRequest, PatternSearchJob
from app.services.chart_pattern_search import PatternSearchCapacityError
from app.contracts.web_push import PushDeviceWrite, PushDeviceState, PushOptions
from app.contracts.web_push import (
    AlertDeliveryState,
    AlertDeliveryPage,
    EmailVerificationRequest,
    EmailVerificationConfirm,
    EmailVerificationState,
)
from app.infra.notifications.alert_delivery import DeliveryFailure
from app.infra.persistence.web_push_repository import PushDeviceNotFound
from app.contracts.chart_alerts import TechnicalPreviewRequest, TechnicalPreview
from app.contracts.chart_workspace import ChartIntervalWindow
from app.contracts.chart_ticks import ChartTrades, ChartTickBars, TickTimeframe
from app.contracts.chart_footprint import FootprintRequest, ChartFootprints
from app.contracts.chart_derivatives import ChartDerivatives, DerivativesCollection
from app.contracts.personal_sync import PersonalSyncLimits, PersonalSyncBlob, PersonalSyncCommit, PersonalSyncState
from app.domain.personal_sync import PersonalSyncNotFound, PersonalSyncConflict, PersonalSyncLimit

router = FrontendContractRouter(
    frontend_contract_target="chartWorkspace", prefix="/chart-workspace", tags=["图表工作台"]
)
Kind = Literal["layouts", "watchlists", "scripts"]


async def services(connection: HTTPConnection):
    runtime = connection.app.state.runtime_services.require_api().chart_workspace
    if runtime is None or runtime.closed:
        raise HTTPException(503, "图表工作台尚未就绪")
    return runtime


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
    task = asyncio.create_task(operation)

    async def disconnected():
        while not await request.is_disconnected():
            await asyncio.sleep(0.2)

    monitor = asyncio.create_task(disconnected()) if request is not None else None
    try:
        if monitor:
            done, _ = await asyncio.wait([task, monitor], return_when=asyncio.FIRST_COMPLETED)
            if task not in done:
                raise HTTPException(499, "逐笔行情读取已取消")
        return await task
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "逐笔行情不完整或暂时加载失败，请重试") from exc
    finally:
        task.cancel()
        if monitor:
            monitor.cancel()
        await asyncio.gather(*([task, monitor] if monitor else [task]), return_exceptions=True)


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
    task = asyncio.create_task(service.technical.preview(body.symbol, body.spec))

    async def disconnected():
        while not await request.is_disconnected():
            await asyncio.sleep(0.2)

    monitor = asyncio.create_task(disconnected()) if request is not None else None
    try:
        if monitor:
            done, _ = await asyncio.wait([task, monitor], return_when=asyncio.FIRST_COMPLETED)
            if task not in done:
                raise HTTPException(499, "技术警报核验已取消")
        return await task
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        task.cancel()
        if monitor:
            monitor.cancel()
        await asyncio.gather(*([task, monitor] if monitor else [task]), return_exceptions=True)


def push_token(authorization: str = Header(default="")):
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not 40 <= len(token) <= 100:
        raise HTTPException(401, "需要本机推送订阅凭据")
    return token


@router.get("/push/options", response_model=PushOptions)
async def chart_push_options(service=Depends(services)):
    return await run_workspace(service.push.options)


@router.get("/push/devices/{device}", response_model=PushDeviceState)
async def chart_push_state(
    response: Response,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await run_workspace(lambda: service.push.repository.state(device, token))
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "推送订阅不存在") from exc


@router.put("/push/devices/{device}", response_model=PushDeviceState)
async def chart_push_save(
    body: PushDeviceWrite,
    response: Response,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    if len({rule.id for rule in body.rules}) != len(body.rules):
        raise HTTPException(422, "推送规则 ID 不能重复")
    try:
        # Resolve every symbol before committing the new monitoring snapshot.
        from app.services.web_push_rules import validate_push_rules

        if any(rule.local for rule in body.rules) and service.push.local_source is None:
            raise ValueError("本地警报通知来源尚未就绪")
        await service.push.import_local_events()
        if any(rule.kind == "technical" for rule in body.rules) and service.push.technical is None:
            raise ValueError("技术警报后台监测尚未就绪")
        if any(rule.remote and rule.remote.email for rule in body.rules) and not service.push.mail.ready:
            raise ValueError("发件邮箱尚未配置")
        symbols = await validate_push_rules(body, service.market, max_symbols=service.push.max_symbols)
        return await run_workspace(
            lambda: service.push.repository.save(
                device,
                token,
                body,
                max_symbols=service.push.max_symbols,
                require_email_verification=service.push.require_email_verification,
                symbols=symbols,
            )
        )
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "推送订阅不存在") from exc
    except WorkspaceConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/push/devices/{device}/pause", response_model=PushDeviceState)
async def chart_push_pause(
    response: Response,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await run_workspace(lambda: service.push.repository.pause(device, token))
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "推送订阅不存在") from exc


@router.delete("/push/devices/{device}", status_code=204)
async def chart_push_remove(
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"), token=Depends(push_token), service=Depends(services)
):
    try:
        await run_workspace(lambda: service.push.repository.remove(device, token))
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "推送订阅不存在") from exc
    return Response(status_code=204)


@router.post("/push/devices/{device}/email-verifications", response_model=EmailVerificationState)
async def chart_alert_email_request(
    body: EmailVerificationRequest,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    try:
        return await service.push.request_email_verification(device, token, body.email)
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "后台警报设备不存在") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except DeliveryFailure as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/push/devices/{device}/email-verifications/confirm", response_model=PushDeviceState)
async def chart_alert_email_confirm(
    body: EmailVerificationConfirm,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    try:
        return await run_workspace(lambda: service.push.repository.confirm_email(device, token, body.id, body.code))
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "后台警报设备不存在") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/push/devices/{device}/deliveries", response_model=AlertDeliveryPage)
async def chart_alert_deliveries(
    response: Response,
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    ruleId: str | None = Query(default=None, max_length=100),
    before: str | None = Query(default=None, max_length=300),
    limit: int = Query(default=50, ge=1, le=100),
    token=Depends(push_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await run_workspace(
            lambda: service.push.repository.delivery_page(device, token, rule_id=ruleId, before=before, limit=limit)
        )
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "后台警报设备不存在") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/push/devices/{device}/deliveries/{delivery}/retry", response_model=AlertDeliveryState)
async def chart_alert_delivery_retry(
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"),
    delivery: str = Path(pattern=r"^[a-f0-9]{32}$"),
    token=Depends(push_token),
    service=Depends(services),
):
    try:
        return await run_workspace(lambda: service.push.repository.retry_delivery(device, token, delivery))
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "发送记录不存在或已过期") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


def sync_token(authorization: str = Header(default="")):
    import re

    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", token):
        raise HTTPException(401, "需要同步空间凭据")
    return token


def sync_call(action):
    try:
        return action()
    except PersonalSyncNotFound as exc:
        raise HTTPException(404, "同步空间或数据块不存在") from exc
    except PersonalSyncConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except PersonalSyncLimit as exc:
        raise HTTPException(413, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/sync/limits", response_model=PersonalSyncLimits)
async def chart_sync_limits(service=Depends(services)):
    return service.sync.limits()


@router.post("/sync/vaults/{vault}", response_model=PersonalSyncState)
async def chart_sync_create(
    response: Response,
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    token=Depends(sync_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    return await run_workspace(lambda: sync_call(lambda: service.sync.create(vault, token)))


@router.get("/sync/vaults/{vault}", response_model=PersonalSyncState)
async def chart_sync_state(
    response: Response,
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    token=Depends(sync_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    return await run_workspace(lambda: sync_call(lambda: service.sync.state(vault, token)))


@router.put("/sync/vaults/{vault}", response_model=PersonalSyncState)
async def chart_sync_commit(
    body: PersonalSyncCommit,
    response: Response,
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    token=Depends(sync_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    return await run_workspace(lambda: sync_call(lambda: service.sync.commit(vault, token, body)))


@router.put("/sync/vaults/{vault}/blobs/{blob}", status_code=204)
async def chart_sync_blob_save(
    body: PersonalSyncBlob,
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    blob: str = Path(pattern=r"^[a-f0-9]{64}$"),
    token=Depends(sync_token),
    service=Depends(services),
):
    await run_workspace(lambda: sync_call(lambda: service.sync.put_blob(vault, token, blob, body.data)))
    return Response(status_code=204)


@router.get("/sync/vaults/{vault}/blobs/{blob}", response_model=PersonalSyncBlob)
async def chart_sync_blob_get(
    response: Response,
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    blob: str = Path(pattern=r"^[a-f0-9]{64}$"),
    token=Depends(sync_token),
    service=Depends(services),
):
    response.headers["Cache-Control"] = "no-store"
    return PersonalSyncBlob(
        data=await run_workspace(lambda: sync_call(lambda: service.sync.get_blob(vault, token, blob)))
    )


@router.delete("/sync/vaults/{vault}", status_code=204)
async def chart_sync_remove(
    vault: str = Path(pattern=r"^[a-f0-9]{32}$"),
    expectedRevision: int = Query(ge=0),
    token=Depends(sync_token),
    service=Depends(services),
):
    await run_workspace(lambda: sync_call(lambda: service.sync.remove(vault, token, expectedRevision)))
    return Response(status_code=204)


@router.get("/defaults/{kind}", response_model=list[WorkspaceDocument])
async def workspace_defaults(kind: Kind):
    from app.services.chart_workspace_seed import default_documents

    return default_documents(kind)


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


@router.get("/symbols", response_model=list[ChartSymbol])
async def chart_symbols(
    symbol: str | None = Query(default=None, max_length=160), wait: bool = False, service=Depends(services)
):
    if symbol is not None:
        try:
            await service.market.resolve(symbol)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    return await service.market.symbols(wait_for_refresh=wait)


@router.get("/symbols/search", response_model=list[ChartSymbol])
async def search_chart_symbols(query: str = Query(min_length=1, max_length=128), service=Depends(services)):
    try:
        return await service.market.search_symbols(query)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get(
    "/symbol-icons/{asset}",
    response_class=Response,
    responses={200: {"content": {"image/png": {}, "image/jpeg": {}, "image/webp": {}, "image/gif": {}}}},
)
async def chart_symbol_icon(
    request: Request, asset: str = Path(pattern=r"^[A-Z0-9._-]{1,40}$"), service=Depends(services)
):
    icon = await service.market.icons.get(asset)
    if icon is None:
        return Response(status_code=404, headers={"Cache-Control": "public, max-age=60"})
    headers = {
        "Cache-Control": "public, max-age=86400, stale-if-error=604800",
        "ETag": icon.etag,
        "X-Content-Type-Options": "nosniff",
    }
    if request.headers.get("if-none-match") == icon.etag:
        return Response(status_code=304, headers=headers)
    return Response(icon.content, media_type=icon.media_type, headers=headers)


@router.get("/bars", response_model=ChartBars)
async def chart_bars(
    symbol: str,
    timeframe: str,
    limit: int = Query(1000, ge=1, le=1000),
    start: int | None = None,
    end: int | None = None,
    service=Depends(services),
):
    try:
        return await service.market.bars(symbol, timeframe, limit, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    except TimeoutError as exc:
        raise HTTPException(504, "行情查询超时，请重试") from exc
    except (MarketHttpError, MarketDataError) as exc:
        raise HTTPException(502, "历史行情暂时加载失败，请重试") from exc


@router.get("/quotes", response_model=list[ChartQuote])
async def chart_quotes(symbols: str, service=Depends(services)):
    return await service.market.quotes(list(dict.fromkeys(symbols.split(",")))[:100])


@router.get("/funding", response_model=FundingSettlements)
async def chart_funding(symbol: str, start: int = Query(ge=0), end: int = Query(ge=0), service=Depends(services)):
    if start > end:
        raise HTTPException(422, "资金费查询开始时间必须早于结束时间")
    try:
        return await service.market.funding(symbol, start, min(end, int(time.time() * 1000)))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "资金费记录暂时加载失败，请重试") from exc


@router.get("/currency-rates", response_model=PineCurrencyRates)
async def chart_currency_rates(
    from_currency: str = Query(alias="from", pattern=r"^[A-Z]{3,6}$"),
    to_currency: str = Query(alias="to", pattern=r"^[A-Z]{3,6}$"),
    start: int = Query(),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.currencies.load(from_currency, to_currency, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "历史汇率加载失败，请重试") from exc


@router.get("/pine-seeds", response_model=PineSeedData)
async def chart_pine_seeds(
    source: str = Query(min_length=6, max_length=105),
    symbol: str = Query(min_length=1, max_length=42),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.seeds.load(source, symbol, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/pine-data", response_model=PineExternalData)
async def chart_pine_data(
    kind: Literal["financial", "economic", "dividends", "splits", "earnings"],
    symbol: str = Query(min_length=1, max_length=80),
    field: str = Query(min_length=1, max_length=80),
    period: str = Query(default="", max_length=3),
    start: int = Query(),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.pine_data.load(kind, symbol, field, period, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/pattern-searches", response_model=PatternSearchJob)
async def chart_pattern_search(body: PatternSearchRequest, service=Depends(services)):
    try:
        return await service.patterns.create(body)
    except PatternSearchCapacityError as exc:
        raise HTTPException(429, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/pattern-searches/{key}", response_model=PatternSearchJob)
async def chart_pattern_search_status(key: str, response: Response, service=Depends(services)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return service.patterns.get(key)
    except KeyError as exc:
        raise HTTPException(404, "走势搜索已过期，请重新搜索") from exc


@router.post("/pattern-searches/{key}/cancel", response_model=PatternSearchJob)
async def chart_pattern_search_cancel(key: str, service=Depends(services)):
    try:
        return service.patterns.cancel(key)
    except KeyError as exc:
        raise HTTPException(404, "走势搜索已过期，请重新搜索") from exc


@router.get("/replay/bars", response_model=ChartBars)
async def chart_replay_bars(
    response: Response,
    symbol: str,
    timeframe: str,
    end: int = Query(...),
    start: int | None = Query(None),
    limit: int = Query(1000, ge=1, le=1000),
    service=Depends(services),
):
    upper = min(end, int(time.time() * 1000))
    if start is not None and start >= upper:
        raise HTTPException(422, "回放开始时间必须早于结束时间")
    try:
        result = await service.market.replay_bars(symbol, timeframe, limit, start, upper)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(504, "行情查询超时，请重试") from exc
    except (MarketHttpError, MarketDataError) as exc:
        raise HTTPException(502, "回放历史行情暂时加载失败，请重试") from exc
    response.headers["Cache-Control"] = "public, max-age=" + (
        "86400" if result.bars and end == upper and upper < int(time.time() * 1000) - 86400000 else "30"
    )
    return result


@router.get("/capabilities", response_model=PineCapabilities)
async def chart_capabilities():
    return PineCapabilities(
        supported=[
            "Pine v5/v6 常用指标与 strategy",
            "多图、绘图、原版 v7.2",
            "已接入品种的多周期请求",
            "命名 OCA cancel/reduce/none 订单组",
            "strategy.margin_liquidation_price",
            "barmerge.lookahead_on",
            "策略测试器 Bar Magnifier",
            "历史日汇率及账户币种换算",
            "全局／局部／函数 varip、集合、chart.point 及自定义类型 varip 字段",
            "SEC 财报及 FRED 经济数据请求和快照重跑",
            "税前分红与拆股历史",
            "Seeds 独立每日表达式、函数、元组、输入覆盖和快照",
            "美国本土美元股票的实际与预期每股收益",
            "完整源码外部库、固定版本、依赖及类型／方法／枚举／常量导出",
        ],
        limited=[
            "实时计算使用实际收到的行情更新",
            "历史 OHLC 成交模拟不是逐 tick 还原",
            "USDT/USDC 采用美元名义汇率，未模拟脱锚",
            "财报限已映射的美国上市公司原始申报；按披露日次日 UTC 生效，与 FactSet 口径不同",
            "经济数据限已映射指标，需配置 FRED_API_KEY；从发布日期次日 UTC 生效",
            "Seeds 没有历史上传时间，按源 EOD 日期收盘生效，缺失日期返回 na",
            "盈利公告从源日期的次日本地零点生效，历史覆盖不足时报错",
            "lookahead_on 未偏移表达式可能读取未来数据",
            "Bar Magnifier 使用最多 200000 根实际细周期 K 线；缺失、不一致或无更细周期时拒绝运行，暂不支持与 calc_on_order_fills 组合",
        ],
        unsupported=[
            "税后 net 分红、standardized 每股收益和盈利公告 lookahead_on",
            "未提供完整源码的外部 Pine 库；重载参数类型无法确定时拒绝运行",
        ],
    )


@router.get("/pine-runs", response_model=list[PineRun])
async def chart_pine_runs(service=Depends(services)):
    return await run_workspace(service.runs.list)


@router.get("/pine-runs/page", response_model=PineRunPage)
async def chart_pine_run_page(
    query: str = Query("", max_length=200),
    status: Literal["queued", "loading", "running", "completed", "failed", "cancelled", "interrupted"] | None = None,
    symbol: str | None = Query(None, max_length=160),
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    service=Depends(services),
):
    return await run_workspace(
        lambda: service.runs.page(query=query, status=status, symbol=symbol, offset=offset, limit=limit)
    )


@router.post("/pine-runs/delete", response_model=PineRunDeleteResponse)
async def chart_delete_pine_runs(body: PineRunDeleteRequest, service=Depends(services)):
    try:
        return PineRunDeleteResponse(deleted=await service.runs.remove(body.ids))
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc
    except OSError as exc:
        raise HTTPException(503, "回测文件暂未全部删除，请检查文件占用后重试") from exc


@router.post("/pine-runs", response_model=PineRun)
async def chart_create_pine_run(body: PineRunRequest, request: Request, service=Depends(services)):
    try:
        return await service.runs.create(
            body, str(request.base_url).rstrip("/") + "/api/v1/chart-workspace", recording="report"
        )
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc


@router.get("/pine-runs/{key}", response_model=PineRun)
async def chart_get_pine_run(key: str, service=Depends(services)):
    return await run_workspace(lambda: document_call(lambda: service.runs.get(key)))


@router.post("/pine-runs/{key}/cancel", response_model=PineRun)
async def chart_cancel_pine_run(key: str, service=Depends(services)):
    await run_workspace(lambda: document_call(lambda: service.runs.get(key)))
    return await service.runs.cancel(key)


@router.post("/pine-runs/{key}/rerun", response_model=PineRun)
async def chart_rerun_pine(key: str, request: Request, service=Depends(services)):
    previous = await run_workspace(lambda: document_call(lambda: service.runs.get(key)))
    try:
        return await service.runs.create(
            previous.request, str(request.base_url).rstrip("/") + "/api/v1/chart-workspace", frozen_from=key
        )
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc


@router.get("/pine-runs/{key}/records", response_model=PineRecords)
async def chart_pine_records(
    key: str,
    kind: Literal["equity", "trades", "open_trades", "orders", "fills", "warnings", "bars"] = "trades",
    offset: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=10000),
    sampled: bool = False,
    service=Depends(services),
):
    return await run_workspace(
        lambda: document_call(lambda: service.runs.records(key, kind, offset, limit, sampled=sampled))
    )


@router.get("/{kind}", response_model=list[WorkspaceDocument])
async def chart_documents(kind: Kind, service=Depends(services)):
    return await run_workspace(lambda: service.store.list(kind))


@router.get("/{kind}/{key}", response_model=WorkspaceDocument)
async def chart_document(kind: Kind, key: str, version: int | None = None, service=Depends(services)):
    return await run_workspace(lambda: document_call(lambda: service.store.get(kind, key, version)))


@router.put("/{kind}/{key}", response_model=WorkspaceDocument)
async def chart_save_document(kind: Kind, key: str, body: WorkspaceWrite, service=Depends(services)):
    return await run_workspace(lambda: document_call(lambda: service.store.put(kind, key, body)))


@router.post("/{kind}/{key}/archive", response_model=dict[str, bool])
async def chart_archive_document(kind: Kind, key: str, service=Depends(services)):
    await run_workspace(lambda: document_call(lambda: service.store.archive(kind, key)))
    return {"archived": True}


@router.websocket("/order-book/stream")
async def chart_order_book_stream(websocket: WebSocket, symbol: str = Query(max_length=160)):
    service = await services(websocket)
    await websocket.accept()
    task = None
    try:
        async with service.market.order_books.subscribe(symbol) as queue:

            async def send():
                while True:
                    await websocket.send_json(await queue.get())

            task = asyncio.create_task(send())

            async def receive():
                while True:
                    await websocket.receive_text()

            reader = asyncio.create_task(receive())
            try:
                done, _ = await asyncio.wait([task, reader], return_when=asyncio.FIRST_COMPLETED)
                for result in done:
                    result.result()
            finally:
                reader.cancel()
                task.cancel()
                # ASGI hosts may cancel again at each await during disconnect.
                with CancelScope(shield=True):
                    await asyncio.gather(reader, task, return_exceptions=True)
    except (ValueError, RuntimeError) as exc:
        await websocket.send_json(dict(type="status", symbol=symbol, status="unavailable", error=str(exc)))
        await websocket.close(code=1008)
    except WebSocketDisconnect:
        pass


@router.websocket("/stream")
async def chart_stream(websocket: WebSocket):
    import time
    from app.services.market.stream_metrics import StreamMetrics

    service = await services(websocket)
    await websocket.accept()
    queue = asyncio.Queue(maxsize=2000)
    subscriptions = {}

    class Subscriber:
        def __init__(self, generation):
            self.generation = generation

        def put_nowait(self, item):
            queue.put_nowait({**item, "generation": self.generation})

        def full(self):
            return queue.full()

        def get_nowait(self):
            return queue.get_nowait()

    async def sender():
        metrics = StreamMetrics("server_to_browser_socket")
        try:
            while True:
                item = await queue.get()
                current = subscriptions.get((item["symbol"], item["timeframe"]))
                if current and item.get("generation") == current.generation:
                    sent_at = int(time.time() * 1000)
                    await websocket.send_json({**item, "sent_at": sent_at})
                    if item.get("type") == "bar":
                        metrics.observe(time.time() * 1000 - item.get("received_at", sent_at))
        finally:
            metrics.flush()

    commands = asyncio.Queue(maxsize=32)

    async def reader():
        # Keep reading while symbol metadata is being resolved so a departing
        # browser can cancel that resolution and release its stream immediately.
        while True:
            await commands.put(await websocket.receive_json())

    async def receiver():
        while True:
            message = await commands.get()
            if not isinstance(message, dict):
                raise WebSocketDisconnect(code=1003)
            key, tf = str(message.get("symbol", "")), str(message.get("timeframe", ""))
            if message.get("type") == "subscribe":
                from config import settings

                if len(subscriptions) >= (8 if settings.PUBLIC_SITE else 32) and (key, tf) not in subscriptions:
                    await websocket.send_json(
                        {
                            "type": "status",
                            "symbol": key,
                            "timeframe": tf,
                            "status": "error",
                            "error": "当前页面的实时图表已达上限，请关闭不用的图表",
                            "generation": message.get("generation", 0),
                        }
                    )
                    continue
                try:
                    async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                        info = await service.market.resolve(key)
                    from app.services.chart_custom_intervals import supports_timeframe
                    from app.domain.market.ticks import TICK_COUNTS

                    if not (
                        supports_timeframe(info, tf)
                        or tf in TICK_COUNTS
                        and info.exchange == "binance"
                        and info.market == "spot"
                    ):
                        raise ValueError("该品种不支持此周期")
                    previous = subscriptions.pop((key, tf), None)
                    if previous:
                        service.market.unsubscribe(key, tf, previous)
                    listener = Subscriber(message.get("generation", 0))
                    service.market.subscribe(key, tf, listener)
                    subscriptions[(key, tf)] = listener
                except ValueError as exc:
                    await websocket.send_json(
                        {
                            "type": "status",
                            "symbol": key,
                            "timeframe": tf,
                            "status": "error",
                            "error": str(exc),
                            "generation": message.get("generation", 0),
                        }
                    )
                except TimeoutError:
                    await websocket.send_json(
                        {
                            "type": "status",
                            "symbol": key,
                            "timeframe": tf,
                            "status": "error",
                            "error": "品种数据源查询超时，请重试",
                            "generation": message.get("generation", 0),
                        }
                    )
            elif message.get("type") == "unsubscribe":
                listener = subscriptions.pop((key, tf), None)
                if listener:
                    service.market.unsubscribe(key, tf, listener)

    tasks = [
        asyncio.create_task(operation(), name=f"chart-stream-{operation.__name__}")
        for operation in (sender, reader, receiver)
    ]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            await task
    except (WebSocketDisconnect, OSError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        # An ASGI host may cancel again at every await. Release subscriptions
        # before asynchronous teardown so cancellation cannot retain capacity.
        for (key, tf), listener in subscriptions.items():
            service.market.unsubscribe(key, tf, listener)
        subscriptions.clear()
        await asyncio.gather(*tasks, return_exceptions=True)
