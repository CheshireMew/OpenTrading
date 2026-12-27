"""Use the chart's pinned Pine engine; no second RSI/EMA implementation."""

from __future__ import annotations
import asyncio
from collections import OrderedDict
import json
import subprocess
import time
from app.infra.async_cleanup import AsyncCleanup

from app.contracts.chart_alerts import TechnicalSpec, TechnicalPreview
from app.contracts.chart_tpo import TpoCheckpoint
from app.infra.executor import run_workspace
from app.infra.node_runtime import resolve_node
from app.infra.worker_process import WorkerProcess, start_worker
from app.services.chart_history_validation import validate_chart_history_page
from app.services.chart_custom_intervals import supports_timeframe
from app.domain.market.chart_intervals import has_trading_sessions
from app.services.chart_bar_service import close_boundary
from config import settings
from config.settings import BASE_DIR


class ChartTechnicalAlerts:
    def __init__(self, market, *, slots=None, timeout=None):
        self.market = market
        self.slots = slots if slots is not None else asyncio.Semaphore(settings.TECHNICAL_ALERT_CONCURRENCY)
        self.timeout = timeout or settings.TECHNICAL_ALERT_TIMEOUT_SECONDS
        self.processes: dict[subprocess.Popen, WorkerProcess] = {}
        self._minute_seeds = OrderedDict()
        self.tasks = set()
        self.closed = False

    async def history(self, symbol, spec, end, *, after=None):
        info = await self.market.resolve(symbol)
        if not supports_timeframe(info, spec.timeframe):
            raise ValueError(f"{info.name} 不支持 {spec.timeframe}")
        if info.metadata.get("data_status") == "delayed":
            latest = await self.market.replay_bars(symbol, spec.timeframe, limit=1, start=None, end=end)
            if latest.bars:
                end = min(end, latest.bars[-1].closeTime)
        minimum = max(
            [2, getattr(spec.chart, "atrLength", 14) if getattr(spec.chart, "method", None) == "atr" else 2]
            + [
                max(
                    condition.period + 2 if condition.left in {"rsi", "sma", "ema"} else 2,
                    condition.right_period + 2 if condition.right in {"rsi", "sma", "ema"} else 2,
                )
                for condition in spec.conditions
            ]
        )
        if spec.kind == "footprint":
            minimum = max(minimum, max((condition.lookback or 1) + 1 for condition in spec.conditions))
            if info.metadata.get("has_volume") is False or info.close_only:
                raise ValueError("该品种没有足迹警报需要的 OHLC 和真实成交量")
            if spec.footprint.calculation == "ticks" and (
                info.exchange != "binance" or info.market != "spot" or close_boundary(0, spec.timeframe) > 86400000
            ):
                raise ValueError("交易所主动方向足迹警报只支持 Binance 现货的日内和日线周期")
        needed = max(spec.initial_bars, minimum)
        max_bars = settings.PINE_RUN_MAX_BARS
        # Recursive indicators, synthetic charts, trendline anchors and Pine
        # need the exact original prefix. Never approximate them by truncation.
        rolling = spec.kind == "conditions" and spec.chart is None and all(
            c.left not in {"ema", "rsi"} and c.right not in {"ema", "rsi", "trendline"}
            for c in spec.conditions
        )
        resume = rolling and after is not None and spec.seed_start is not None and after > spec.seed_start
        if resume:
            needed = minimum
        if needed > max_bars:
            raise ValueError("技术警报所需的初始行情超出计算上限")
        incremental_start = None
        if spec.kind == "tpo" and after is not None:
            previous = await self.market.replay_bars(symbol, spec.timeframe, limit=1, start=None, end=after)
            if not previous.bars or not previous.bars[-1].closed or previous.bars[-1].closeTime > after:
                raise ValueError("TPO 警报的衔接行情不可用")
            incremental_start = previous.bars[-1].time
        if incremental_start is not None:
            start = incremental_start
        elif spec.seed_start is None or resume:
            bars, before = [], after if resume else end
            while len(bars) < needed:
                data = await self.market.replay_bars(
                    symbol, spec.timeframe, limit=min(1000, needed - len(bars)), start=None, end=before
                )
                batch = [bar for bar in data.bars if bar.closed and bar.closeTime <= before]
                if not batch:
                    break
                if bars and batch[-1].time >= bars[0].time:
                    raise ValueError("技术警报历史分页没有前进")
                bars = batch + bars
                before = batch[0].time
            if resume and (not bars or bars[-1].closeTime != after):
                raise ValueError("技术警报的衔接行情不可用")
            if len(bars) < minimum:
                raise ValueError("所选区间没有足够的已收盘历史")
            start = max(spec.seed_start, bars[0].time) if resume else bars[0].time
        else:
            start = spec.seed_start
        bars, cursor = [], start
        while cursor < end:
            data = await self.market.replay_bars(symbol, spec.timeframe, limit=1000, start=cursor, end=end)
            needs_ohlc = (
                spec.kind in {"strategy", "footprint", "tpo"}
                or spec.chart is not None
                and (
                    spec.chart.type == "heikinashi"
                    or getattr(spec.chart, "method", None) == "atr"
                    or getattr(spec.chart, "source", None) == "ohlc"
                )
            )
            batch = validate_chart_history_page(data, cursor, end, bars[-1] if bars else None, require_ohlc=needs_ohlc)
            info = data.symbol
            if not batch:
                next_start = data.replay_coverage.next_start if data.replay_coverage else None
                if next_start is not None and cursor < next_start < end:
                    cursor = next_start
                    continue
                break
            if len(bars) + len(batch) > max_bars:
                raise ValueError("技术警报超过历史 K 线上限，请缩短计算区间或重新保存规则")
            bars.extend(batch)
            cursor = batch[-1].closeTime
        if len(bars) < 2:
            raise ValueError("技术警报至少需要两根已收盘 K 线")
        if (
            not has_trading_sessions(info)
            and info.market not in {"alpha", "web3"}
            and (
                bars[0].time >= close_boundary(start, spec.timeframe)
                or close_boundary(bars[-1].closeTime, spec.timeframe) <= end
            )
        ):
            raise ValueError("技术警报的历史行情不完整")
        if (
            any(condition.left == "volume" for condition in spec.conditions)
            and info.metadata.get("has_volume") is False
        ):
            raise ValueError("该品种没有真实成交量，不能创建成交量条件")
        return info, bars

    async def compute(self, symbol, spec: TechnicalSpec, *, after=None, end=None, adopt=False, checkpoint=None):
        task = asyncio.current_task()
        self.tasks.add(task)
        try:
            async with asyncio.timeout(self.timeout):
                return await self._compute(symbol, spec, after=after, end=end, adopt=adopt, checkpoint=checkpoint)
        except TimeoutError as exc:
            raise ValueError("技术警报排队、加载或计算超时") from exc
        finally:
            self.tasks.discard(task)

    async def _compute(self, symbol, spec: TechnicalSpec, *, after=None, end=None, adopt=False, checkpoint=None):
        if self.closed:
            raise ValueError("技术警报计算服务已关闭")
        async with self.slots:
            if self.closed:
                raise ValueError("技术警报计算服务已关闭")
            if adopt:
                checkpoint = None
            if checkpoint is not None:
                checkpoint = TpoCheckpoint.model_validate(checkpoint)
                if spec.kind != "tpo" or checkpoint.symbol != symbol or checkpoint.through != after:
                    raise ValueError("TPO 参数或检查进度已改变，请重新保存警报")
            info, bars = await self.history(
                symbol,
                spec,
                end if end is not None else int(time.time() * 1000),
                after=after if not adopt and (spec.kind != "tpo" or checkpoint is not None) else None,
            )
            if self.closed:
                raise ValueError("技术警报计算服务已关闭")
            host = settings.API_HOST if settings.API_HOST not in {"0.0.0.0", "::"} else "127.0.0.1"
            if ":" in host:
                host = "[" + host + "]"
            payload = {
                "spec": spec.model_dump(exclude_none=True),
                "symbol": info.model_dump(),
                "after": after if after is not None else 9_007_199_254_740_991,
                "checkpoint": checkpoint.model_dump(exclude_none=True) if checkpoint is not None else None,
                "api": f"http://{host}:{settings.API_PORT}/api/v1/chart-workspace",
            }
            # Only the bundled indicator produces a seed. Retain its compact
            # inputs across disposable workers, never the worker or Pine state.
            seed_key = (info.id, spec.source) if spec.kind == "pine" and spec.chart is None else None
            previous = self._minute_seeds.get(seed_key)
            if previous is not None:
                payload["minuteSeed"] = previous

            def encode_input():
                limit = settings.PINE_RUN_MAX_INPUT_BYTES
                output = bytearray(b"1")
                output.extend(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")[:-1])
                output.extend(b',"bars":[')
                for index, bar in enumerate(bars):
                    if index:
                        output.extend(b",")
                    output.extend(bar.model_dump_json().encode("utf-8"))
                    if len(output) + 2 > limit:
                        raise ValueError("技术警报输入超过大小限制")
                output.extend(b']}')
                return bytes(output)

            encoded = await run_workspace(encode_input)

            def spawn():
                return start_worker(
                    [resolve_node(), str(BASE_DIR / "frontend/scripts/pine-alert-worker.mjs")],
                    communicate_input=True,
                    memory_limit_bytes=settings.PINE_RUN_MEMORY_MB * 1024**2,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    cwd=BASE_DIR,
                )

            def receive(process):
                # Parse the packed minute seed away from the event loop.
                stdout, stderr = process.communicate(input=encoded, timeout=self.timeout)
                for line in reversed(stdout.splitlines()):
                    if line.startswith(b"OPENTRADING_ALERT\t"):
                        return json.loads(line.split(b"\t", 1)[1])
                raise ValueError("技术警报引擎没有返回结果：" + stderr.decode("utf-8", "replace")[-1200:])

            worker = WorkerProcess()
            try:
                process = await worker.start(run_workspace(spawn))
                self.processes[process] = worker
                result = await asyncio.shield(worker.start_reader(receive, process))
                if process.returncode or result.get("error"):
                    raise ValueError(result.get("error") or "技术警报计算失败")
                engine = f"{result['engine']}/{result['adapter']}"
                if spec.engine and spec.engine != engine and not adopt:
                    raise ValueError("技术警报的计算引擎已改变，请重新保存并核验此警报")
                updated = spec.model_copy(
                    update={
                        "seed_start": result["seed_start"],
                        "initial_through": result["through"] if adopt else spec.initial_through,
                        "engine": engine,
                    }
                )
                preview = TechnicalPreview(
                    spec=updated,
                    symbol=info,
                    through=result["through"],
                    barCount=result["barCount"],
                    sourceBarCount=result["sourceBarCount"],
                    alerts=result["alerts"],
                    warnings=[str(row.get("message", "")) for row in result.get("warnings", [])],
                    checkpoint=result.get("checkpoint"),
                )
                seed = result.get("minuteSeed")
                if seed_key and seed and not self.closed and self._minute_seeds.get(seed_key) is previous:
                    self._minute_seeds[seed_key] = seed
                    self._minute_seeds.move_to_end(seed_key)
                    if len(self._minute_seeds) > 4:
                        self._minute_seeds.popitem(last=False)
                return preview
            except subprocess.TimeoutExpired as exc:
                raise ValueError("技术警报计算超时，已终止对应进程") from exc
            finally:
                if worker.process is not None:
                    process = worker.process
                    # Cancellation during spawn can skip the registration above.
                    self.processes[process] = worker
                    await self._close_process(process)

    async def preview(self, symbol, spec):
        return await self.compute(symbol, spec, adopt=True)

    async def close(self):
        self.closed = True
        self._minute_seeds.clear()
        if not hasattr(self, "_cleanup"):
            self._cleanup = AsyncCleanup((("technical.requests", self._close_requests),))
        await self._cleanup.close()

    async def _close_requests(self):
        tasks = list(self.tasks)
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await AsyncCleanup((
            (f"technical.process.{process.pid}", lambda process=process: self._close_process(process))
            for process in self.processes.copy()
        )).close()

    async def _close_process(self, process):
        await self.processes[process].close()
        self.processes.pop(process, None)
