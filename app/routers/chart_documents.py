"""Chart workspace documents endpoints."""

from __future__ import annotations
from fastapi import Depends
from app.contracts.chart_workspace import WorkspaceDocument, WorkspaceWrite
from app.infra.executor import run_workspace
from app.routers.chart_access import Kind, services, workspace_router, document_call


router = workspace_router()


@router.get("/defaults/{kind}", response_model=list[WorkspaceDocument])
async def workspace_defaults(kind: Kind):
    from app.services.chart_workspace_seed import default_documents

    return default_documents(kind)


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
async def chart_archive_document(kind: Kind, key: str, expected_version: int, service=Depends(services)):
    await run_workspace(lambda: document_call(lambda: service.store.archive(kind, key, expected_version)))
    return {"archived": True}
