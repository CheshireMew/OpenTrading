"""One API-owned paper tracker. No market requests or accounts before activation."""
from __future__ import annotations

import asyncio
import math
import time

from app.domain.strategy_comparison import ForwardComparison, INITIAL, FEE, SYMBOL, STEP, SLEEVES, BASE_SLEEVES, NAMES
from app.domain.selected_comparison import (
    FIVE_VERSION, RECIPE_VERSION, TRACKED_SLEEVES, TRACKING_VERSION, SelectedComparison, restore_comparison,
)
from app.domain.comparison_ema20_channel import Ema20Channel, KEY as EMA_KEY, STEP as EMA_STEP, VERSION as EMA_VERSION
from app.infra.executor import run_database
from app.infra.persistence.strategy_comparison_repository import ComparisonConflict
from app.services.periodic_task import PeriodicTask
from app.domain.comparison_seven import (
    SevenComparison, VERSION as SEVEN_VERSION, M, KEYS, DAY, MOMENTUM_DAYS, WARM_MINUTES, initial,
)


def _check_page(bars, start, step, now):
    """Never checkpoint past a hole or an unconfirmed historical candle."""
    for index, bar in enumerate(bars):
        if (bar.time != start + index * step or bar.closeTime != bar.time + step
                or bar.time > now or bar.closed != (bar.closeTime <= now)):
            raise ValueError(f"BTC行情不连续或尚未确认，等待补齐 {start + index * step}")


def _warmup(data, step, end):
    rows = [b for b in data.bars if b.closed and b.closeTime <= end]
    _check_page(rows, end // step * step - len(rows) * step, step, end)
    return [b.model_dump() for b in rows]


class StrategyComparisonRuntime:
    def __init__(self, repository, market, *, autostart=False, clock=None, minute_store=None):
        self.minute_store = minute_store
        self.repository, self.market = repository, market
        self.autostart = autostart
        self.clock = clock or (lambda: int(time.time() * 1000))
        self.lock = asyncio.Lock()
        self.initial_error = None
        self.periodic = PeriodicTask("strategy-comparison", self.tick, lambda: 5.0)

    def monitor_health(self):
        return {"strategy_comparison": self.periodic.health()}

    async def start(self):
        if self.minute_store is not None:
            await run_database(self.repository.upgrade_pattern_equity)
        await self.periodic.start()

    async def shutdown(self):
        await self.periodic.shutdown()

    async def status(self, *, controls=True):
        row = await run_database(self.repository.read)
        if row is None:
            seven = self.minute_store is not None
            return dict(status="not_started", symbol=SYMBOL, timeframe="1m" if seven else "4h", initial_equity=INITIAL,
                commission_pct=FEE * 100, recipe_version=SEVEN_VERSION if seven else TRACKING_VERSION, started_at=None, updated_at=None,
                stopped_at=None, price=None, last_error=self.initial_error, can_start=controls, can_stop=False,
                accounts=[dict(id=key, name=NAMES[key], equity=initial(key), initial_equity=initial(key), return_pct=0.0,
                    max_drawdown_pct=0.0, fees=0.0, realized_pnl=0.0, closed_trades=0, quantity=0.0,
                    position="flat", entry_price=None, stop=None, pending=None,
                    timeframe={EMA_KEY:"5m","structure_1h":"1h"}.get(key,"4h")) for key in (KEYS if seven else TRACKED_SLEEVES)])
        engine = restore_comparison(row["state"])
        accounts = engine.snapshot()
        settled = min((a.get("observed_at", row["updated_at"]) for a in accounts), default=row["updated_at"])
        waiting = any(a.get("observed_at", settled) > settled for a in accounts)
        return dict(status=row["status"], symbol=SYMBOL, timeframe="1m" if isinstance(engine, SevenComparison) else "4h", initial_equity=INITIAL,
            commission_pct=FEE * 100, recipe_version=engine.state["recipe_version"], started_at=row["started_at"],
            updated_at=settled, stopped_at=row["stopped_at"], price=engine.state["price"],
            last_error=row["last_error"] or ("部分策略仍在补齐行情" if waiting else None),
            can_start=False, can_stop=controls and row["status"] == "running",
            accounts=accounts)

    async def begin(self):
        async with self.lock:
            await self._begin_locked()

    async def _begin_locked(self):
        if await run_database(self.repository.read) is not None:
            raise ComparisonConflict("跟踪已经启动，不会重置资金或重新开始")
        now = self.clock()
        if self.minute_store is not None:
            last = await self.market.bars(SYMBOL, "1m", limit=2, end=now)
            if not last.bars or last.bars[-1].time != now//M*M or not last.observed_at or abs(now-last.observed_at)>5000:
                raise ValueError("当前BTC分钟报价尚未就绪")
            left = now//STEP*STEP-WARM_MINUTES*M
            def seed():
                rows = self.minute_store.get_range("BTC/USDT", "1m", left, now//M*M-1)
                return SevenComparison.seed(now,last.bars[-1].close,rows)
            engine = await run_database(seed)
            await run_database(lambda: self.repository.create(engine))
            self.initial_error = None
            return
        history = await self.market.bars(SYMBOL, "4h", limit=1500, end=now)
        observed = history.observed_at
        if observed is None or not -5000 <= now - observed <= 120_000 or not history.bars:
            raise ValueError("最新BTC行情尚未就绪，未启动跟踪")
        latest = history.bars[-1]
        if latest.closeTime < now - 120_000 or not math.isfinite(latest.close) or latest.close <= 0:
            raise ValueError("BTC行情已过期，未启动跟踪")
        warmup = _warmup(history, STEP, now)
        if len(warmup) < 541:
            raise ValueError("四小时历史行情不足541根，未启动跟踪")
        engine = SelectedComparison.create(started_at=now, price=latest.close, warmup=warmup, tracking=True)
        seed=await self.market.bars(SYMBOL,'5m',limit=1500,end=now)
        Ema20Channel.attach(engine, _warmup(seed, EMA_STEP, now))
        await run_database(lambda: self.repository.create(engine))
        self.initial_error = None

    async def tick(self):
        async with self.lock:
            row = await run_database(self.repository.read)
            if row is None:
                if self.autostart:
                    try:
                        await self._begin_locked()
                    except Exception as exc:
                        self.initial_error = str(exc) or f"策略初始化失败（{type(exc).__name__}）"
                        raise
                return
            if row["status"] != "running":
                return
            try:
                await self._advance_locked(row)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                message = str(exc) or f"策略跟踪失败（{type(exc).__name__}）"
                await run_database(lambda: self.repository.record_error(message))
                raise

    def _minute_references(self, closed):
        if not closed:
            return []
        offsets = [d * DAY * M for d in MOMENTUM_DAYS]
        windows = [(closed[0].time - delta, closed[-1].time + M - delta) for delta in offsets]
        read = getattr(self.minute_store, "get_minute_closes", None)
        if read is not None:
            prices = read("BTC/USDT", windows)
        else:
            prices = {}
            for left, right in windows:
                rows = self.minute_store.get_range("BTC/USDT", "1m", left, right - 1)
                if len(rows) != len(closed) or any(r[0] != left + i*M for i, r in enumerate(rows)):
                    raise ValueError("BTC动量参考分钟线不连续")
                prices.update((r[0], r[4]) for r in rows)
        if len(prices) != len(offsets) * len(closed):
            raise ValueError("BTC动量参考分钟线不连续")
        try:
            return [[prices[bar.time - delta] for delta in offsets] for bar in closed]
        except KeyError as exc:
            raise ValueError("BTC动量参考分钟线不连续") from exc

    async def _minutes(self, engine, version):
        if self.minute_store is None:
            raise ValueError("缺少分钟行情存储")
        for _ in range(8):
            now = self.clock()
            start = engine.state["through"]+M
            data = await self.market.bars(SYMBOL, "1m", limit=1000, start=start, end=now)
            if not data.bars or not data.observed_at or not -5000 <= now-data.observed_at <= 120000:
                raise ValueError("BTC分钟行情暂不可用")
            # A delayed response must not confirm a candle the feed still saw open.
            confirmed_through = min(now, data.observed_at)
            _check_page(data.bars, start, M, confirmed_through)
            closed = [b for b in data.bars if b.closed and b.closeTime<=now]
            def replay_page():
                refs = self._minute_references(closed)
                points = []
                for j,b in enumerate(data.bars):
                    complete = b.closed and b.closeTime<=now
                    if not complete and (b.time != now//M*M or b is not data.bars[-1]):
                        raise ValueError("BTC已结束的分钟尚未确认")
                    at = b.time+M-1 if complete else min(b.time+M-1,data.observed_at)
                    if at < engine.state["observed_at"]:
                        raise ValueError("BTC分钟报价早于跟踪进度")
                    engine.process_minute([b.time,b.open,b.high,b.low,b.close,b.volume],
                        refs[j] if complete else None,
                        closed=complete,observed_at=confirmed_through if complete else at)
                    points.append(self.repository.sample(engine))
                self.repository.commit(version,engine,points)
            await run_database(replay_page)
            engine.fills.clear()
            version += 1
            if engine.state["observed_at"] >= now-5000:
                return engine, version
        raise ValueError("分钟补跑已保存，等待继续追平行情")

    async def _advance_locked(self, row):
        engine = restore_comparison(row["state"])
        version = row["version"]
        if isinstance(engine, SevenComparison):
            return await self._minutes(engine,version)
        now = self.clock()
        ema_state = engine.state.get(EMA_KEY, {})
        first = None
        if isinstance(engine, SelectedComparison) and ema_state.get("version") == EMA_VERSION:
            first = asyncio.create_task(self.market.bars(
                SYMBOL, "5m", limit=1000, start=ema_state["through"] + EMA_STEP, end=now
            ))
        try:
            try:
                engine, version = await self._advance_base(engine, version, now)
            except ComparisonConflict:
                raise
            except Exception as base_error:
                # A failed base page may contain uncommitted trades. Resume
                # only from the durable checkpoint, never from that engine.
                if first is not None and now > ema_state["observed_at"]:
                    saved = await run_database(self.repository.read)
                    if saved and saved["status"] == "running":
                        try:
                            await self._advance_ema(restore_comparison(saved["state"]), saved["version"],
                                                    now, first=first, independent=True)
                        except Exception as ema_error:
                            raise ValueError(f"4h: {base_error} / 5m: {ema_error}") from ema_error
                raise
            return await self._advance_ema(engine, version, now, first=first)
        finally:
            if first is not None:
                first.cancel()
                await asyncio.gather(first, return_exceptions=True)

    async def _advance_base(self, engine, version, now):
        # Catch up in bounded pages after downtime, checkpointing each page atomically.
        for _ in range(8):
            through = engine.state["through"]
            start = through + STEP if through is not None else engine.state["started_at"] // STEP * STEP
            data = await self.market.bars(SYMBOL, "4h", limit=1000, start=start, end=now)
            if not data.bars or data.observed_at is None or not -5000 <= now - data.observed_at <= 120_000:
                raise ValueError("实时BTC行情暂不可用，等待恢复")
            _check_page([b for b in data.bars if start <= b.time <= now], start, STEP, now)
            points, latest = [], None
            for bar in data.bars:
                if bar.time < start or bar.time > now:
                    continue
                if bar.closed and bar.closeTime > now:
                    continue
                at = bar.closeTime if bar.closed else data.observed_at
                engine.process(bar.model_dump(), observed_at=at)
                points.append(self.repository.sample(engine, sleeves=BASE_SLEEVES))
                latest = bar
            if not points:
                raise ValueError("尚未收到可用的四小时行情")
            if len(data.bars) < 1000 and latest.closeTime < now:
                raise ValueError("四小时行情尾部缺失，等待恢复")
            await run_database(lambda: self.repository.commit(version, engine, points))
            engine.fills.clear()
            version += 1
            if len(data.bars) < 1000 or not latest.closed:
                if now - engine.state["observed_at"] > 120_000:
                    raise ValueError("最新行情已过期，等待行情恢复后继续")
                if not isinstance(engine,SelectedComparison):
                    engine,version=await self._upgrade_selected(engine, version, latest.model_dump())
                return engine, version
        raise ValueError("四小时补跑已保存，等待继续追平行情")

    async def _advance_ema(self, engine, version, now, *, first=None, independent=False):
        replace=engine.state.get(EMA_KEY,{}).get('version')!=EMA_VERSION
        if replace:
            anchor=engine.state['started_at']
            seed=await self.market.bars(SYMBOL,'5m',limit=1500,end=anchor)
            seed = _warmup(seed, EMA_STEP, anchor)
            ema=Ema20Channel.attach(engine,seed)
        else:
            ema=Ema20Channel(engine)
        since=engine.state['started_at'] if replace else ema.state['observed_at']
        if engine.state['recipe_version'] == FIVE_VERSION:
            engine.state['recipe_version'] = RECIPE_VERSION
        for _ in range(8):
            account=ema.account
            cash,quantity=account['cash'],account['quantity']
            peak,drawdown=account['peak'],account['max_drawdown_pct']
            start=ema.state['through']+EMA_STEP
            end = now if first is not None else self.clock()
            data = await first if first is not None else await self.market.bars(
                SYMBOL, '5m', limit=1000, start=start, end=end)
            first = None
            received_at=self.clock()
            if not data.bars or data.observed_at is None or not -5000<=received_at-data.observed_at<=120_000:
                raise ValueError('EMA20五分钟行情尚未就绪，等待恢复')
            _check_page([b for b in data.bars if start <= b.time <= end], start, EMA_STEP, end)
            latest=None
            for b in data.bars:
                if b.time<start or b.time>end or b.closed and b.closeTime>end:
                    continue
                ema.process(b.model_dump(),observed_at=b.closeTime if b.closed else data.observed_at)
                latest=b
            if latest is None:
                raise ValueError('尚未收到可用的五分钟行情')
            caught_up = len(data.bars)<1000 or not latest.closed
            if caught_up:
                if latest.closeTime < end or received_at-ema.state['observed_at']>120_000:
                    raise ValueError('EMA20五分钟补跑尚未追上最新行情')
                if not independent:
                    if ema.state['observed_at'] >= engine.state['observed_at']:
                        engine.mark(latest.close, ema.state['observed_at'])
                    ema.mark(engine.state['price'],engine.state['observed_at'])
            through = None if caught_up and not independent else ema.state['observed_at']
            await run_database(lambda:self.repository.commit_ema(version,engine,
                cash=cash,quantity=quantity,since=since,peak=peak,drawdown=drawdown,replace=replace,until=through))
            engine.fills.clear()
            version += 1
            replace = False
            since = ema.state['observed_at']
            if caught_up:
                return engine,version
        raise ValueError('EMA20补跑尚未追上最新行情，已保存进度，等待继续补跑')

    async def _upgrade_selected(self, engine, version, latest):
        anchor, cutoff = engine.state["started_at"], engine.state["observed_at"]
        data = await self.market.bars(SYMBOL, "4h", limit=1500, end=anchor)
        warmup = _warmup(data, STEP, anchor)
        if len(warmup) < 541:
            raise ValueError("原跟踪起点之前的预热K线不足541根，尚未替换策略")
        benchmark = engine.state["accounts"]["buy_hold"]
        replay = SelectedComparison.create(started_at=anchor, price=benchmark["entry_price"], warmup=warmup, tracking=True)
        cursor = replay.state["through"] + STEP
        while cursor <= latest["time"]:
            page = await self.market.bars(SYMBOL, "4h", limit=1000, start=cursor, end=cutoff)
            bars = [b.model_dump() for b in page.bars if cursor <= b.time < latest["time"] and b.closed and b.closeTime <= cutoff]
            if not bars or bars[-1]["time"] + STEP >= latest["time"]:
                bars.append(latest)
            if bars[0]["time"] != cursor or any(y["time"] - x["time"] != STEP for x, y in zip(bars, bars[1:])):
                raise ValueError("原跟踪期间K线尚未补齐，尚未替换策略")
            for bar in bars:
                replay.process(bar, observed_at=bar["closeTime"] if bar["closed"] else cutoff)
            cursor = bars[-1]["time"] + STEP
        if replay.state["through"] != engine.state["through"] or replay.state["current_open"] != engine.state["current_open"]:
            raise ValueError("新策略重放尚未追上当前跟踪时刻")
        await run_database(lambda: self.repository.replace_selected(version, engine, replay))
        replay.fills.clear()
        return replay, version + 1

    async def _include_missing_sleeves(self, engine, version, latest):
        missing = tuple(key for key in SLEEVES if key not in engine.sleeves)
        if not missing:
            return engine, version
        replay, points = await self._replay_sleeves(engine, latest, missing)
        for key in missing:
            engine.state["accounts"][key] = replay.state["accounts"][key]
        if "neutral" in missing:
            engine.state["indicator"]["neutral_score"] = replay.state["indicator"].get("neutral_score")
        if "aroon_v2" in missing:
            engine.state["aroon_portfolio"] = replay.state["aroon_portfolio"]
        for fill in replay.fills:
            engine.state["next_fill"] += 1
            engine.fills.append(dict(fill, sequence=engine.state["next_fill"]))
        await run_database(lambda: self.repository.commit(version, engine, points))
        engine.fills.clear()
        return engine, version + 1

    async def _upgrade_aroon(self, engine, version, latest):
        from app.domain.comparison_aroon import VERSION
        if engine.state.get("aroon_portfolio", {}).get("version") == VERSION:
            return engine, version
        replay, _ = await self._replay_sleeves(engine, latest, ("aroon_v2",))
        await run_database(lambda: self.repository.replace_aroon(version, engine, replay))
        engine.fills.clear()
        return engine, version + 1

    async def _replay_sleeves(self, engine, latest, missing):
        # Feed missed candles through the SAME four-hour broker. This is an
        # in-memory replay of the missing sleeve, not a new run or worker. Only
        # its account, fills and curve fields join the original ledger.
        anchor, cutoff = engine.state["started_at"], engine.state["observed_at"]
        data = await self.market.bars(SYMBOL, "4h", limit=1500, end=anchor)
        warmup = _warmup(data, STEP, anchor)
        if len(warmup) < 541:
            raise ValueError("原跟踪起点之前的四小时预热行情不足541根，等待补齐")
        replay = ForwardComparison.create(started_at=anchor, price=warmup[-1]["close"], warmup=warmup, sleeves=missing)
        points = [self.repository.sample(replay, at=anchor)]
        cursor = replay.state["through"] + STEP
        while cursor <= latest["time"]:
            page = await self.market.bars(SYMBOL, "4h", limit=1000, start=cursor, end=cutoff)
            bars = [bar.model_dump() for bar in page.bars if cursor <= bar.time < latest["time"] and bar.closeTime <= cutoff and bar.closed]
            # The active candle must be the exact observation just consumed by
            # the shared broker, rather than a later/full candle fetched now.
            if not bars or bars[-1]["time"] + STEP >= latest["time"]:
                bars.append(latest)
            if any(b["time"] != cursor + i * STEP or b["closeTime"] != b["time"] + STEP
                   for i, b in enumerate(bars)):
                raise ValueError("补跑所需的四小时K线尚未补齐，等待恢复")
            for bar in bars:
                at = bar["closeTime"] if bar["closed"] else cutoff
                replay.process(bar, observed_at=at)
                points.append(self.repository.sample(replay, sleeves=missing))
            next_cursor = bars[-1]["time"] + STEP
            if next_cursor <= cursor:
                raise ValueError("四小时补跑行情没有前进，等待恢复")
            cursor = next_cursor
        if replay.state["through"] != engine.state["through"] or replay.state["current_open"] != engine.state["current_open"]:
            raise ValueError("补跑K线尚未追上当前跟踪，等待恢复")
        return replay, points

    async def stop_tracking(self):
        async with self.lock:
            row = await run_database(self.repository.read)
            if row is None or row["status"] != "running":
                raise ComparisonConflict("当前没有正在运行的跟踪")
            engine, version = await self._advance_locked(row)
            now = self.clock()
            if now - engine.state["observed_at"] > 120_000:
                raise ValueError("最新行情尚未恢复，暂不能按过期价格结束跟踪")
            engine.stop(at=now)
            await run_database(lambda: self.repository.commit(version, engine, [self.repository.sample(engine)]))

    async def curve(self, since=None, *, until=None, limit=1800):
        return {"points": await run_database(lambda: self.repository.curve(since, until=until, limit=limit))}

    async def fills(self, offset=0, limit=30):
        items = await run_database(lambda: self.repository.fills(offset=offset, limit=limit + 1))
        return dict(items=items[:limit], next_offset=offset + limit if len(items) > limit else None)
