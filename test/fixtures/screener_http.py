"""Serve the real screener routes over loopback with deterministic upstream data."""
import argparse
from contextlib import asynccontextmanager
from pathlib import Path
import socket

from fastapi import FastAPI
import uvicorn

from app.infra.db import build_database_runtime
from app.infra.db.schema_runtime import prepare_db
from app.routers.research import router
from app.dependencies import get_market_screener_service
from config.settings import AppSettings
from test.screener_support import full_universe_screener


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    database = build_database_runtime(AppSettings(_env_file=None,
        DATABASE_URL=f"sqlite:///{(args.root / 'screener.sqlite3').as_posix()}"))
    prepare_db(database)
    service = full_universe_screener(database)

    @asynccontextmanager
    async def lifespan(app):
        print(f"SCREENER_READY=http://127.0.0.1:{listener.getsockname()[1]}", flush=True)
        yield

    app = FastAPI(lifespan=lifespan)
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[get_market_screener_service] = lambda: service

    @app.post("/__tests__/shutdown")
    async def shutdown():
        server.should_exit = True
        return {"stopping": True}

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        try:
            server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False))
            server.run(sockets=[listener])
        finally:
            database.dispose()


if __name__ == "__main__":
    main()
