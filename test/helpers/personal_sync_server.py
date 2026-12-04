"""Isolated loopback API for browser sync integration tests."""

import json
import socket
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
import uvicorn
from fastapi import FastAPI
from app.infra.persistence.personal_sync_repository import PersonalSyncRepository
from app.routers.chart_workspace import router, services


if __name__ == "__main__":
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(128)

    @asynccontextmanager
    async def lifespan(app):
        print(json.dumps({"port": listener.getsockname()[1]}), flush=True)
        yield

    repository = PersonalSyncRepository(Path(sys.argv[1]))
    app = FastAPI(lifespan=lifespan)
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[services] = lambda: SimpleNamespace(sync=repository)
    uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False)).run(sockets=[listener])
