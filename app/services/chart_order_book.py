"""Shared real top-20 book snapshots, independent of candle and replay feeds."""
from __future__ import annotations

import asyncio
from anyio import CancelScope
from contextlib import asynccontextmanager
from decimal import Decimal, InvalidOperation
import json
import re
import time


def book_snapshot(payload, symbol, received_at):
    if not isinstance(payload, dict):
        raise ValueError('盘口数据格式无效')
    identifier = payload.get('lastUpdateId', payload.get('u'))
    if isinstance(identifier, bool) or not re.fullmatch(r'\d{1,30}', str(identifier)):
        raise ValueError('盘口更新编号无效')

    def side(rows, reverse):
        if not isinstance(rows, list) or len(rows) > 20:
            raise ValueError('盘口档位无效')
        values = {}
        for row in rows:
            try:
                if not isinstance(row, list) or len(row) != 2:
                    raise ValueError()
                price, quantity = map(lambda item: Decimal(str(item)), row)
                if not price.is_finite() or not quantity.is_finite() or price <= 0 or quantity < 0 or max(price.adjusted(), quantity.adjusted()) > 30 or price.adjusted() < -30 or quantity and quantity.adjusted() < -30 or max(len(price.as_tuple().digits), len(quantity.as_tuple().digits)) > 40:
                    raise ValueError()
                if price in values:
                    raise ValueError()
                values[price] = quantity
            except (ValueError, InvalidOperation, TypeError) as exc:
                raise ValueError('盘口价格或数量无效') from exc
        return [[str(price), str(quantity)] for price, quantity in sorted(values.items(), reverse=reverse) if quantity > 0]

    bids = side(payload.get('bids', payload.get('b')), True)
    asks = side(payload.get('asks', payload.get('a')), False)
    if not bids or not asks or Decimal(bids[0][0]) >= Decimal(asks[0][0]):
        raise ValueError('盘口为空或买卖价格交叉')
    event_time = payload.get('E')
    if event_time is not None and (isinstance(event_time, bool) or not isinstance(event_time, int) or event_time < 0):
        raise ValueError('盘口时间无效')
    return dict(type='snapshot', symbol=symbol, sequence=str(identifier), bids=bids, asks=asks,
                received_at=received_at, venue_time=event_time, levels=20)


class ChartOrderBookMarket:
    def __init__(self, resolve, websocket):
        self.resolve, self.websocket = resolve, websocket
        self.channels = {}
        self.closed = False

    @asynccontextmanager
    async def subscribe(self, symbol):
        if self.closed:
            raise RuntimeError('盘口行情已关闭')
        info = await self.resolve(symbol)
        if info.exchange != 'binance' or info.market not in {'spot', 'usdm'} or not re.fullmatch(r'[A-Za-z0-9_]{2,40}', info.symbol):
            raise ValueError('当前仅 Binance 现货和 USDⓈ-M 合约提供实时盘口')
        symbol = info.id
        channel = self.channels.get(symbol)
        if channel is None:
            if len(self.channels) >= 128:
                raise ValueError('实时盘口繁忙，请稍后重试')
            channel = {'listeners': set(), 'last': None, 'task': None}
            self.channels[symbol] = channel
        queue = asyncio.Queue(maxsize=1)
        channel['listeners'].add(queue)
        if channel['last'] is not None:
            queue.put_nowait(channel['last'])
        if channel['task'] is None:
            channel['task'] = asyncio.create_task(self._pump(info, channel))
        try:
            yield queue
        finally:
            channel['listeners'].discard(queue)
            if not channel['listeners']:
                self.channels.pop(symbol, None)
                channel['task'].cancel()
                with CancelScope(shield=True):
                    await asyncio.gather(channel['task'], return_exceptions=True)

    def _publish(self, channel, message):
        channel['last'] = message
        for queue in tuple(channel['listeners']):
            # Every frame is a complete top-20 snapshot. Slow viewers need only
            # the newest frame; this is deliberately not a diff-depth merge.
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(message)

    async def _pump(self, info, channel):
        host = 'stream.binance.com:9443' if info.market == 'spot' else 'fstream.binance.com'
        url = f'wss://{host}/ws/{info.symbol.lower()}@depth20@100ms'
        attempts = 0
        while not self.closed:
            self._publish(channel, dict(type='status', symbol=info.id, status='connecting'))
            try:
                async with self.websocket(url) as stream:
                    latest = -1
                    last_levels = None
                    while True:
                        raw = await asyncio.wait_for(stream.recv(), timeout=15)
                        frame = json.loads(raw)
                        if info.market == 'usdm' and frame.get('s') != info.symbol:
                            raise ValueError('盘口品种不一致')
                        message = book_snapshot(frame, info.id, int(time.time() * 1000))
                        if int(message['sequence']) < latest:
                            continue
                        levels = (message['bids'], message['asks'])
                        if int(message['sequence']) == latest and last_levels != levels:
                            raise ValueError('同一更新编号的盘口发生冲突')
                        latest = int(message['sequence'])
                        last_levels = levels
                        attempts = 0
                        self._publish(channel, message)
            except asyncio.CancelledError:
                raise
            except Exception:
                # Drop old levels immediately. Never present the previous
                # connection's book as a fresh or partially repaired snapshot.
                self._publish(channel, dict(type='status', symbol=info.id, status='reconnecting'))
                attempts += 1
                await asyncio.sleep(min(15, 2 ** min(attempts, 4)))

    async def close(self):
        self.closed = True
        tasks = [channel['task'] for channel in self.channels.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.channels.clear()
