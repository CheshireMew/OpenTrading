"""Compose workspace HTTP routes in matching order, then attach its live channels."""

from __future__ import annotations
import asyncio
from anyio import CancelScope
from fastapi import Query, WebSocket, WebSocketDisconnect
from app.routers.chart_access import services, workspace_router
from app.routers import chart_data, chart_push, chart_sync, chart_history, chart_pine, chart_documents
from app.routers.chart_data import chart_interval_window as chart_interval_window
from app.routers.chart_data import chart_footprints as chart_footprints
from app.routers.chart_data import chart_technical_preview as chart_technical_preview
from app.routers.chart_history import chart_bars as chart_bars
from app.routers.chart_history import chart_replay_bars as chart_replay_bars
from app.routers.chart_history import chart_symbols as chart_symbols
from app.routers.chart_documents import chart_save_document as chart_save_document


router = workspace_router()
# Keep a flat route list for public-site filtering and contract generation.
# The document routes contain /{kind}, so register them last.
for group in (chart_data, chart_push, chart_sync, chart_history, chart_pine, chart_documents):
    router.routes.extend(group.router.routes)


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

                if len(subscriptions) >= 32 and (key, tf) not in subscriptions:
                    await websocket.send_json(
                        {
                            "type": "status",
                            "symbol": key,
                            "timeframe": tf,
                            "status": "error",
                            "error": "当前页面的实时图表已达上限，请关闭不用的图表",
                            "code": "subscription_limit",
                            "retryable": False,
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
                            "retryable": "连接已满" in str(exc),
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
                            "retryable": True,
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
