"""Chart workspace sync endpoints."""

from __future__ import annotations
from fastapi import Depends, Header, HTTPException, Path, Query, Response
from app.infra.executor import run_workspace
from app.contracts.personal_sync import PersonalSyncLimits, PersonalSyncBlob, PersonalSyncCommit, PersonalSyncState
from app.domain.personal_sync import PersonalSyncNotFound, PersonalSyncConflict, PersonalSyncLimit
from app.routers.chart_access import services, workspace_router


router = workspace_router()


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
