"""Own upstream chart subscriptions and independent alert quotas."""

from __future__ import annotations
import asyncio
import json
import time
from app.contracts.chart_workspace import ChartBar
from app.services.chart_custom_intervals import custom_source, pump_custom_bars
from config import settings
from utils.logger import logger
from app.services.chart_gold_reference import GOLD_REFERENCE_ID
from app.services.market.stream_metrics import StreamMetrics
from app.services.chart_feeds import ChartFeeds


class MarketStreamManager:
    def __init__(self, feeds: ChartFeeds, ticks, resolve, bars):
        self.feeds, self.ticks = feeds, ticks
        self.resolve, self.bars = resolve, bars
        self.channels: dict[tuple[str, str], tuple[asyncio.Task, set[asyncio.Queue]]] = {}
        self.alert_queues: set[asyncio.Queue] = set()
        self.channel_status: dict[tuple[str, str], dict] = {}

    async def close(self):
        tasks = [task for task, _ in self.channels.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.channels.clear()
        self.alert_queues.clear()
        self.channel_status.clear()

    def subscribe_alert(self, key, timeframe, queue):
        self._subscribe(key, timeframe, queue, alert=True)

    def subscribe(self, key, timeframe, queue):
        self._subscribe(key, timeframe, queue, alert=False)

    def _subscribe(self, key, timeframe, queue, *, alert):
        identity = (key, timeframe)
        if settings.PUBLIC_SITE:
            # Reserve independent quotas while sharing the same upstream pump.
            # A chart opening an alert channel also occupies a chart slot so
            # that later removing the alert cannot strand an uncounted feed.
            used = {channel for channel, (_, listeners) in self.channels.items()
                    if any((listener in self.alert_queues) == alert for listener in listeners)}
            if identity not in used and len(used) >= (settings.WEB_PUSH_MAX_SYMBOLS if alert else 32):
                raise ValueError("推送监测容量已满" if alert else "实时行情连接已满，请稍后重试")
        if identity not in self.channels:
            listeners = set()
            self.channels[identity] = (asyncio.create_task(self._pump(key, timeframe, listeners)), listeners)
        if alert:
            self.alert_queues.add(queue)
        self.channels[identity][1].add(queue)
        if identity in self.channel_status:
            queue.put_nowait(self.channel_status[identity])

    def unsubscribe(self, key, timeframe, queue):
        self.alert_queues.discard(queue)
        entry = self.channels.get((key, timeframe))
        if entry:
            entry[1].discard(queue)
            if not entry[1]:
                entry[0].cancel()
                self.channels.pop((key, timeframe), None)
                self.channel_status.pop((key, timeframe), None)

    async def _pump(self, key, timeframe, listeners):
        sequence = 0
        last_open = None
        metrics = StreamMetrics("upstream_to_server", symbol=key, timeframe=timeframe)
        last_status = None

        def emit(kind, **payload):
            nonlocal sequence, last_status
            sequence += 1
            received_at = int(time.time() * 1000)
            message = {
                "type": kind,
                "symbol": key,
                "timeframe": timeframe,
                "sequence": sequence,
                "received_at": received_at,
                **payload,
            }
            if kind == "status":
                self.channel_status[(key, timeframe)] = message
                status = (payload.get("status"), bool(payload.get("error")))
                if status != last_status:
                    logger.info(
                        "market_stream_status symbol=%s timeframe=%s status=%s error=%s", key, timeframe, *status
                    )
                    last_status = status
            dropped = 0
            for q in list(listeners):
                if q.full():
                    q.get_nowait()
                    dropped += 1
                q.put_nowait(message)
            if kind == "bar" and payload.get("live") and payload.get("observed_at"):
                metrics.observe(received_at - payload["observed_at"], dropped=dropped)

        while True:
            try:
                info = await self.resolve(key)
                if timeframe in {"1T", "10T", "100T", "1000T"}:
                    await self.ticks.pump(key, timeframe, emit)
                    return
                if custom_source(info, timeframe) is not None:
                    await pump_custom_bars(self, info, timeframe, emit)
                    return
                if info.market in {"alpha", "web3"}:
                    stream_url = self.feeds.onchain.stream_url(info, timeframe)
                elif info.exchange == "binance" and info.market in {"spot", "usdm"}:
                    host = (
                        "wss://stream.binance.com:9443/ws"
                        if info.market == "spot"
                        else "wss://fstream.binance.com/market/ws"
                    )
                    stream_url = f"{host}/{info.symbol.lower()}@kline_{timeframe}"
                else:
                    stream_url = None
                emit(
                    "status",
                    status="connecting"
                    if stream_url
                    else "delayed"
                    if info.metadata.get("data_status") == "delayed"
                    else "polling",
                )
                # Heal from the last received bar before resuming native updates.
                cursor = last_open
                while True:
                    data = await self.bars(key, timeframe, limit=1000 if cursor else 2, start=cursor)
                    for bar in data.bars:
                        polling_quote = (
                            not stream_url and info.metadata.get("data_status") != "delayed" and bar is data.bars[-1]
                        )
                        observed_at = (
                            (bar.closeTime if bar.closed else bar.time)
                            if info.metadata.get("data_status") == "delayed"
                            else (
                                (bar.closeTime if bar.closed else data.observed_at)
                                if polling_quote
                                else data.observed_at
                            )
                        )
                        emit("bar", live=polling_quote, observed_at=observed_at, bar=bar.model_dump())
                        last_open = bar.time
                    if not cursor or len(data.bars) < 1000:
                        break
                    cursor = data.bars[-1].closeTime
                if not stream_url:
                    await asyncio.sleep(
                        5
                        if info.id == GOLD_REFERENCE_ID
                        else 60
                        if info.market in {"index", "fx", "commodity", "stock", "etf"}
                        else 5
                    )
                    continue
                # Binance moved USD-M klines to /market in April 2026. The old
                # socket can accept the connection without delivering any bars.
                async with self.feeds.http.websocket(stream_url) as stream:
                    if info.market in {"alpha", "web3"}:
                        await stream.send(
                            json.dumps(
                                {"method": "SUBSCRIBE", "params": [self.feeds.onchain.stream_name(info, timeframe)], "id": 1}
                            )
                        )
                    # A quiet pair can go longer than 30 seconds without a
                    # trade. Transport ping/pong detects broken connections;
                    # silence alone must not force another REST/bootstrap loop.
                    binance_klines = info.exchange == "binance" and info.market in {"spot", "usdm"}
                    live = binance_klines
                    if live:
                        emit("status", status="live")
                    while True:
                        raw = (
                            await stream.recv() if binance_klines else await asyncio.wait_for(stream.recv(), timeout=30)
                        )
                        event = json.loads(raw)
                        event = event.get("data", event)
                        row = event.get("k")
                        if row:
                            if not live:
                                emit("status", status="live")
                                live = True
                            last_open = int(row["ot"] if "ot" in row else row["t"])
                            close_time = int(row["ct"]) if "ct" in row else int(row["T"]) + 1
                            observed_at = int(event.get("E") or time.time() * 1000)
                            emit(
                                "bar",
                                live=True,
                                observed_at=observed_at,
                                bar=ChartBar(
                                    time=last_open,
                                    open=float(row["o"]),
                                    high=float(row["h"]),
                                    low=float(row["l"]),
                                    close=float(row["c"]),
                                    volume=float(row["v"]),
                                    closeTime=close_time,
                                    closed=bool(row.get("x", close_time <= observed_at)),
                                ).model_dump(),
                            )
            except asyncio.CancelledError:
                metrics.flush()
                raise
            except Exception as exc:
                logger.warning(
                    "market_stream_reconnect symbol=%s timeframe=%s cause=%s", key, timeframe, type(exc).__name__
                )
                emit("status", status="polling", error=str(exc))
                try:
                    for bar in (await self.bars(key, timeframe, limit=2)).bars:
                        emit("bar", bar=bar.model_dump())
                except Exception:
                    emit("status", status="offline")
                await asyncio.sleep(5)
