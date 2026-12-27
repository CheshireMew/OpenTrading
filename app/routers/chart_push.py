"""Chart workspace push endpoints."""

from __future__ import annotations
from fastapi import Depends, Header, HTTPException, Path, Query, Response
from app.infra.executor import run_workspace
from app.domain.chart_workspace import WorkspaceConflict
from app.contracts.web_push import PushDeviceWrite, PushDeviceState, PushOptions
from app.contracts.web_push import AlertDeliveryState, AlertDeliveryPage, EmailVerificationRequest, EmailVerificationConfirm, EmailVerificationState
from app.infra.notifications.alert_delivery import DeliveryFailure
from app.services.push_subscriptions import PushDeviceNotFound
from app.routers.chart_access import services, workspace_router


router = workspace_router()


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
        return await service.push.subscriptions.state(device, token)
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
    try:
        return await service.push.subscriptions.save(device, token, body)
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
        return await service.push.subscriptions.pause(device, token)
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "推送订阅不存在") from exc


@router.delete("/push/devices/{device}", status_code=204)
async def chart_push_remove(
    device: str = Path(pattern=r"^[a-fA-F0-9-]{32,36}$"), token=Depends(push_token), service=Depends(services)
):
    try:
        await service.push.subscriptions.remove(device, token)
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
        return await service.push.subscriptions.confirm_email(device, token, body.id, body.code)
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
        return await service.push.subscriptions.delivery_page(device, token, rule_id=ruleId, before=before, limit=limit)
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
        return await service.push.subscriptions.retry_delivery(device, token, delivery)
    except PushDeviceNotFound as exc:
        raise HTTPException(404, "发送记录不存在或已过期") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
