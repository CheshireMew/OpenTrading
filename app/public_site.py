"""The public website serves market data, never the local application's records."""

import asyncio
import re
from urllib.parse import urlsplit

from starlette.responses import JSONResponse
from config import settings


PUBLIC_COMPUTATIONS = {"dca_simulate", "compare_pairs", "evaluate_browser_screener", "get_binance_market_linkage"}
PUBLIC_READS = {
    "get_config",
    "get_currencies",
    "get_tools_contract",
    "workspace_defaults",
    "chart_symbols",
    "search_chart_symbols",
    "chart_symbol_icon",
    "chart_bars",
    "chart_minute_history",
    "chart_replay_bars",
    "chart_quotes",
    "chart_funding",
    "chart_derivatives",
    "chart_derivatives_track",
    "chart_capabilities",
    "chart_stream",
    "get_asset_research",
    "get_strategy_comparison",
    "get_strategy_comparison_curve",
    "get_strategy_comparison_fills",
    "get_strategy_comparison_history",
}
PUBLIC_PATTERN_SEARCH_ROUTES = {"chart_pattern_search", "chart_pattern_search_status", "chart_pattern_search_cancel"}
PUBLIC_PUSH_ROUTES = {
    "chart_push_options",
    "chart_push_state",
    "chart_push_save",
    "chart_push_remove",
    "chart_push_pause",
}
PUBLIC_PUSH_ROUTES.update(
    {"chart_alert_email_request", "chart_alert_email_confirm", "chart_alert_deliveries", "chart_alert_delivery_retry"}
)
PUBLIC_SYNC_ROUTES = {
    "chart_sync_limits",
    "chart_sync_create",
    "chart_sync_state",
    "chart_sync_commit",
    "chart_sync_blob_save",
    "chart_sync_blob_get",
    "chart_sync_remove",
}
PUBLIC_CURRENCY_ROUTES = {
    "chart_currency_rates",
    "chart_pine_data",
    "chart_pine_seeds",
    "chart_interval_window",
    "chart_trades",
    "chart_tick_bars",
    "chart_footprints",
}
PUBLIC_CURRENCY_ROUTES.add("chart_order_book_stream")


def public_route(route):
    name = getattr(route, "name", "")
    endpoint = getattr(route, "endpoint", None)
    module = getattr(endpoint, "__module__", "")
    market_read = (
        module.startswith("app.routers.market.")
        and "GET" in (getattr(route, "methods", None) or ())
        and name != "signal_lab_inventory"
    )
    market_stream = module == "app.routers.market.realtime" and name == "websocket_realtime"
    return (
        market_read
        or market_stream
        or name
        in PUBLIC_READS
        | PUBLIC_COMPUTATIONS
        | PUBLIC_PATTERN_SEARCH_ROUTES
        | PUBLIC_PUSH_ROUTES
        | PUBLIC_CURRENCY_ROUTES
        | PUBLIC_SYNC_ROUTES
    )


class PublicRequestMiddleware:
    def __init__(self, app):
        self.app = app
        self.computations = asyncio.Semaphore(1)
        self.linkage = asyncio.Semaphore(1)
        # Uvicorn counts long-lived sockets against the HTTP task limit too.
        # Reserve room for HTTP reads rather than letting streams consume it all.
        self.streams = asyncio.Semaphore(32)

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers", []))
        if scope["type"] == "websocket":
            origin = headers.get(b"origin", b"").decode("latin-1")
            parsed = urlsplit(origin)
            if parsed.scheme != "https" or parsed.netloc != settings.PUBLIC_HOST:
                return await send({"type": "websocket.close", "code": 1008})
            if self.streams.locked():
                return await send({"type": "websocket.close", "code": 1013})
            async with self.streams:
                return await self.app(scope, receive, send)
        else:
            # Bound the actual stream too: Content-Length alone does not cover
            # chunked requests. Buffer only the small computation payloads.
            maximum = (
                8 * 1024 * 1024
                if scope.get("method") == "PUT"
                and re.fullmatch(r"/api/v1/chart-workspace/push/devices/[a-fA-F0-9-]{32,36}", scope.get("path", ""))
                else 64 * 1024
            )
            if scope.get("method") == "PUT" and re.fullmatch(
                r"/api/v1/chart-workspace/sync/vaults/[a-f0-9]{32}(?:/blobs/[a-f0-9]{64})?", scope.get("path", "")
            ):
                maximum = 8 * 1024 * 1024
            body = bytearray()
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body.extend(message.get("body", b""))
                if len(body) > maximum or len(scope.get("query_string", b"")) > 8192:
                    return await JSONResponse({"detail": "Request too large"}, status_code=413)(scope, receive, send)
                if not message.get("more_body"):
                    break
            consumed = False
            original_receive = receive

            async def bounded_receive():
                nonlocal consumed
                if not consumed:
                    consumed = True
                    return {"type": "http.request", "body": bytes(body), "more_body": False}
                return await original_receive()

            receive = bounded_receive
        heavy_paths = {"/api/v1/tools/dca_simulate", "/api/v1/tools/compare_pairs", "/api/v1/research/screener-preview"}
        limiter = self.linkage if scope["path"] == "/api/v1/binance/market/linkage" else self.computations
        if scope.get("method") == "POST" and (scope["path"] in heavy_paths or limiter is self.linkage):
            if limiter.locked():
                return await JSONResponse({"detail": "A computation is running; retry shortly"}, status_code=429)(
                    scope, receive, send
                )
            async with limiter:
                return await self.app(scope, receive, send)
        return await self.app(scope, receive, send)
