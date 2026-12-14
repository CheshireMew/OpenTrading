"""HTTP presentation of cached remote data. Internal readers never parse HTTP responses."""

import json
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import compile_path

from app.infra.remote_data import RELAY_HEADER, RemoteDataSource, UpstreamRejection
from app.infra.persistence.remote_data_cache import RemoteSnapshot


class RemoteDataGateway(RemoteDataSource):
    async def read(self, method, path, query, body, route_name, *, force=False) -> Response:
        result = await self.snapshot(method, path, query, body, route_name, force=force)
        if isinstance(result, UpstreamRejection):
            return Response(result.content, result.status_code, headers=result.headers)
        return self._render(result, route_name)

    def _render(self, snapshot: RemoteSnapshot, route_name: str) -> Response:
        headers = {
            **snapshot.headers,
            "Cache-Control": "no-store",
            "X-OpenTrading-Data-Source": self.origin,
            "X-OpenTrading-Data-Updated-At": str(int(snapshot.updated_at * 1000)),
            "X-OpenTrading-Data-Stale": "true" if snapshot.error else "false",
        }
        if snapshot.content is None:
            return JSONResponse({"detail": "暂时无法读取服务器数据，请稍后重试。"}, 503, headers=headers)
        content = snapshot.content
        if route_name == "get_strategy_comparison":
            data = json.loads(content)
            data.update(refresh_interval_seconds=self.refresh_seconds, can_start=False, can_stop=False)
            if snapshot.error:
                data["last_error"] = "；".join(filter(None, (data.get("last_error"), snapshot.error)))
            content = json.dumps(data, ensure_ascii=False).encode()
            headers.pop("etag", None)
        return Response(content, headers=headers)


class RemoteDataMiddleware:
    def __init__(self, app, *, gateway: RemoteDataGateway, routes):
        self.app, self.gateway = app, gateway
        self.routes = [(compile_path(path)[0], methods, name) for path, methods, name in routes]

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        method, path = scope["method"], scope["path"]
        route_name = next(
            (name for pattern, methods, name in self.routes if method in methods and pattern.fullmatch(path)), None
        )
        if route_name is None:
            return await self.app(scope, receive, send)
        if route_name in {"start_strategy_comparison", "stop_strategy_comparison"}:
            response = JSONResponse({"detail": "当前展示服务器的策略跟踪，请在服务器管理跟踪。"}, 409)
        elif RELAY_HEADER.encode() in dict(scope["headers"]):
            response = JSONResponse({"detail": "服务器数据地址形成循环，请检查 REMOTE_DATA_SERVER_URL。"}, 508)
        else:
            request = Request(scope, receive)
            response = await self.gateway.read(
                method, path, scope.get("query_string", b"").decode("ascii"), await request.body(), route_name
            )
        await response(scope, receive, send)
