"""Chart workspace push endpoints."""

from __future__ import annotations
from fastapi import Depends, Header, HTTPException, Path, Query, Response
from app.infra.executor import run_workspace
from app.domain.chart_workspace import WorkspaceConflict
from app.contracts.web_push import PushDeviceWrite, PushDeviceState, PushOptions
from app.contracts.web_push import AlertDeliveryState, AlertDeliveryPage, EmailVerificationRequest, EmailVerificationConfirm, EmailVerificationState
from app.infra.notifications.alert_delivery import DeliveryFailure
from app.infra.persistence.web_push_repository import PushDeviceNotFound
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
