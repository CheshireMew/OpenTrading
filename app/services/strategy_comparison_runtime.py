"""One API-owned paper tracker. No market requests or accounts before activation."""
from __future__ import annotations

import asyncio
import math
import time

from app.domain.strategy_comparison import ForwardComparison, INITIAL, FEE, SYMBOL, STEP, RECIPE_VERSION, SLEEVES, BASE_SLEEVES, NAMES
from app.domain.comparison_ema20 import Ema20Forward, KEY as EMA_KEY, STEP as EMA_STEP, MINUTE
from app.infra.executor import run_database
from app.infra.persistence.strategy_comparison_repository import ComparisonConflict
from app.services.periodic_task import PeriodicTask


class StrategyComparisonRuntime:
    def __init__(self, repository, market, *, autostart=False, clock=None):
        self.repository, self.market = repository, market
        self.autostart = autostart
        self.clock = clock or (lambda: int(time.time() * 1000))
        self.lock = asyncio.Lock()
        self.initial_error = None
        self.periodic = PeriodicTask("strategy-comparison", self.tick, lambda: 5.0)

    async def start(self):
        await self.periodic.start()

    async def shutdown(self):
        await self.periodic.shutdown()

    async def status(self, *, controls=True):
        row = await run_database(self.repository.read)
        if row is None:
            return dict(status="not_started", symbol=SYMBOL, timeframe="4h", initial_equity=INITIAL,
                commission_pct=FEE * 100, recipe_version=RECIPE_VERSION, started_at=None, updated_at=None,
                stopped_at=None, price=None, last_error=self.initial_error, can_start=controls, can_stop=False,
                accounts=[dict(id=key, name=NAMES[key], equity=INITIAL, return_pct=0.0,
                    max_drawdown_pct=0.0, fees=0.0, realized_pnl=0.0, closed_trades=0, quantity=0.0,
                    position="flat", entry_price=None, stop=None, pending=None,
                    timeframe="5m" if key == EMA_KEY else "4h") for key in SLEEVES])
        engine = ForwardComparison(row["state"])
        return dict(status=row["status"], symbol=SYMBOL, timeframe="4h", initial_equity=INITIAL,
            commission_pct=FEE * 100, recipe_version=RECIPE_VERSION, started_at=row["started_at"],
            updated_at=row["updated_at"], stopped_at=row["stopped_at"], price=engine.state["price"],
            last_error=row["last_error"], can_start=False, can_stop=controls and row["status"] == "running",
            accounts=engine.snapshot())

    async def begin(self):
        async with self.lock:
            await self._begin_locked()

    async def _begin_locked(self):
        if await run_database(self.repository.read) is not None:
            raise ComparisonConflict("跟踪已经启动，不会重置资金或重新开始")
        now = self.clock()
        history = await self.market.bars(SYMBOL, "4h", limit=1500, end=now)
        observed = history.observed_at
        if observed is None or not -5000 <= now - observed <= 120_000 or not history.bars:
            raise ValueError("最新BTC行情尚未就绪，未启动跟踪")
        latest = history.bars[-1]
        if latest.closeTime < now - 120_000 or not math.isfinite(latest.close) or latest.close <= 0:
            raise ValueError("BTC行情已过期，未启动跟踪")
        warmup = [b.model_dump() for b in history.bars if b.closed and b.closeTime <= now]
        if len(warmup) < 541:
            raise ValueError("四小时历史行情不足541根，未启动跟踪")
        engine = ForwardComparison.create(started_at=now, price=latest.close, warmup=warmup)
        await self._prepare_ema(engine, now)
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
                        self.initial_error = str(exc)
                        raise
                return
            if row["status"] != "running":
                return
            try:
                engine, version = await self._advance_locked(row)
                await self._advance_ema_locked(engine, version)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                message = str(exc)
                await run_database(lambda: self.repository.record_error(message))
                raise

    async def _advance_locked(self, row):
        engine = ForwardComparison(row["state"])
        version = row["version"]
        now = self.clock()
        # Catch up in bounded pages after downtime, checkpointing each page atomically.
        for _ in range(8):
            through = engine.state["through"]
            start = through + STEP if through is not None else engine.state["started_at"] // STEP * STEP
            data = await self.market.bars(SYMBOL, "4h", limit=1000, start=start, end=now)
            if not data.bars or data.observed_at is None or not -5000 <= now - data.observed_at <= 120_000:
                raise ValueError("实时BTC行情暂不可用，等待恢复")
            points = []
            for bar in data.bars:
                if bar.time < start or bar.time > now:
                    continue
                if bar.closed and bar.closeTime > now:
                    continue
                at = bar.closeTime if bar.closed else data.observed_at
                engine.process(bar.model_dump(), observed_at=at)
                points.append(self.repository.sample(engine, sleeves=BASE_SLEEVES))
            if not points:
                raise ValueError("尚未收到可用的四小时行情")
            await run_database(lambda: self.repository.commit(version, engine, points))
            engine.fills.clear()
            version += 1
            if len(data.bars) < 1000 or not data.bars[-1].closed:
                if now - engine.state["observed_at"] > 120_000:
                    raise ValueError("最新行情已过期，等待行情恢复后继续")
                return engine, version
        # The next periodic tick continues from the last committed candle.
        return engine, version

    async def _prepare_ema(self, engine, now):
        # Activation/backfill happens on the deployed runtime, using the existing
        # run's original start rather than a locally frozen cutoff or a new run.
        anchor = engine.state["started_at"]
        data = await self.market.bars(SYMBOL, "5m", limit=1500, end=anchor)
        if not data.bars:
            raise ValueError("EMA20五分钟行情暂不可用，等待恢复")
        warmup = [bar.model_dump() for bar in data.bars if bar.closed and bar.closeTime <= anchor]
        if len(warmup) < 20:
            raise ValueError("EMA20五分钟预热行情不足20根")
        if anchor - warmup[-1]["closeTime"] >= EMA_STEP:
            raise ValueError("EMA20原跟踪起点附近的五分钟行情尚未补齐")
        return Ema20Forward.attach(engine, started_at=anchor, price=warmup[-1]["close"], warmup=warmup)

    async def _advance_ema_locked(self, engine, version):
        now = self.clock()
        attached = EMA_KEY not in engine.state
        ema = await self._prepare_ema(engine, now) if attached else Ema20Forward(engine)
        initial = [self.repository.sample(engine, sleeves=(EMA_KEY,), at=engine.state["started_at"])] if attached else []
        for _ in range(8):
            last = ema.state["minute"]
            start = last["time"] + (MINUTE if last["closed"] else 0) if last else ema.state["last5"] + EMA_STEP
            data = await self.market.bars(SYMBOL, "1m", limit=1000, start=start, end=now)
            if not data.bars or data.observed_at is None or not -5000 <= now - data.observed_at <= 120_000:
                raise ValueError("EMA20一分钟成交行情暂不可用，等待恢复")
            points = initial
            initial = []
            for bar in data.bars:
                if bar.time < start or bar.time > now or bar.closed and bar.closeTime > now:
                    continue
                at = bar.closeTime if bar.closed else data.observed_at
                ema.process(bar.model_dump(), observed_at=at)
                if ema.state["observed_at"] >= ema.state["started_at"] and at >= ema.state["started_at"]:
                    points.append(self.repository.sample(engine, sleeves=(EMA_KEY,), at=ema.state["observed_at"]))
            if not points:
                raise ValueError("EMA20尚未收到可用的一分钟成交行情")
            await run_database(lambda: self.repository.commit(version, engine, points))
            engine.fills.clear()
            version += 1
            if len(data.bars) < 1000 or not data.bars[-1].closed:
                if now - ema.state["observed_at"] > 120_000:
                    raise ValueError("EMA20最新一分钟行情已过期，等待恢复")
                return engine, version
        raise ValueError("EMA20正在追赶中断期间的一分钟行情，下次继续")

    async def stop_tracking(self):
        async with self.lock:
            row = await run_database(self.repository.read)
            if row is None or row["status"] != "running":
                raise ComparisonConflict("当前没有正在运行的跟踪")
            engine, version = await self._advance_locked(row)
            engine, version = await self._advance_ema_locked(engine, version)
            now = self.clock()
            if now - engine.state["observed_at"] > 120_000:
                raise ValueError("最新行情尚未恢复，暂不能按过期价格结束跟踪")
            engine.stop(at=now)
            await run_database(lambda: self.repository.commit(version, engine, [self.repository.sample(engine)]))

    async def curve(self, since=None):
        return {"points": await run_database(lambda: self.repository.curve(since))}

    async def fills(self, offset=0, limit=30):
        items = await run_database(lambda: self.repository.fills(offset=offset, limit=limit + 1))
        return dict(items=items[:limit], next_offset=offset + limit if len(items) > limit else None)
