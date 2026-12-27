"""Own technical rules independently of the currently displayed charts."""

from __future__ import annotations
import asyncio
import json
import time
from time import monotonic
from app.contracts.chart_alerts import read_technical_spec
from app.infra.executor import run_database
from app.services.periodic_task import PeriodicTask
from config import settings


class ChartTechnicalAlertRuntime:
    def __init__(self, repository, evaluator):
        self.repository, self.evaluator = repository, evaluator
        self._poll_interval = 10.0
        self._pending = self._invalid = 0
        self._failed: set[tuple] = set()
        self._slow_due: dict[tuple, float] = {}
        self.periodic = PeriodicTask("chart-technical-alerts", self.evaluate_once, lambda: self._poll_interval)

    def health(self):
        state = self.periodic.health()
        state.update(pending=self._pending, errors=self._invalid + len(self._failed))
        if state["status"] == "ready" and state["errors"]:
            state["status"] = "degraded"
        return state

    async def start(self):
        await self.periodic.start()

    async def shutdown(self):
        await self.periodic.shutdown()

    async def evaluate_rule(self, rule, symbol, spec, latest_bar):
        key = (rule["id"], rule["version"], symbol)
        try:
            try:
                state = json.loads(str(rule["configuration"].get("technicalState", "{}")))
            except (ValueError, TypeError):
                state = {}
            saved = state.get("symbols", {}).get(symbol, {}) if state.get("version") == rule["version"] else {}
            seed = spec.seeds.get(symbol)
            after = saved.get("through", seed.through if seed else spec.initial_through)
            latest = await latest_bar(symbol, spec.timeframe)
            if not latest.bars:
                return
            if after is not None and latest.bars[-1].closeTime <= after:
                self._failed.discard(key)
                return
            start = saved.get("seed_start", seed.start if seed else spec.seed_start)
            spec = spec.model_copy(update={"seed_start": start})
            checkpoint = saved.get(
                "checkpoint",
                seed.checkpoint.model_dump(exclude_none=True) if seed and seed.checkpoint is not None else None,
            )
            result = await self.evaluator.compute(
                symbol,
                spec,
                after=after,
                end=latest.bars[-1].closeTime,
                **({"checkpoint": checkpoint} if checkpoint is not None else {}),
            )
            await run_database(
                lambda: self.repository.record_technical_evaluation(
                    rule["id"], symbol=symbol, result=result, expected_version=rule["version"]
                )
            )
        except asyncio.CancelledError:
            raise
        except Exception as cause:
            self._failed.add(key)
            await run_database(
                lambda cause=cause: self.repository.record_technical_error(
                    rule["id"], symbol=symbol, message=str(cause), expected_version=rule["version"]
                )
            )
        else:
            self._failed.discard(key)

    async def evaluate_once(self):
        rules = await run_database(self.repository.list_enabled_alerts)
        self._invalid = 0
        candidates = []
        self._poll_interval = 10.0
        for rule in rules:
            if not rule.get("configuration", {}).get("technical"):
                continue
            try:
                spec = read_technical_spec(rule["configuration"])
                if spec.timeframe.endswith("s"):
                    self._poll_interval = 1.0
                candidates.append((rule, spec, spec.symbols or [rule["configuration"]["chartSymbolId"]]))
            except (ValueError, KeyError):
                self._invalid += 1
                continue
        self._failed.intersection_update(
            (rule["id"], rule["version"], symbol)
            for rule, _, symbols in candidates for symbol in symbols
        )
        # A seconds rule wakes the scheduler more often. Keep the other rules
        # on their own cadence, including newly enabled or edited versions.
        now = monotonic()
        due = {}
        tasks = []
        for rule, spec, symbols in candidates:
            if not spec.timeframe.endswith("s"):
                key = (rule["id"], rule["version"])
                deadline = self._slow_due.get(key, now)
                if self._poll_interval < 10 and deadline > now:
                    due[key] = deadline
                    continue
                due[key] = now + 10.0
            tasks.extend((rule, symbol, spec) for symbol in symbols)
        self._slow_due = due
        # Share the same immutable cutoff and pending read only within this
        # evaluation. Each rule still owns its checkpoint, errors and delivery.
        cutoff = int(time.time() * 1000)
        latest = {}

        async def read_latest(symbol, timeframe):
            try:
                async with asyncio.timeout(settings.TECHNICAL_ALERT_TIMEOUT_SECONDS):
                    return await self.evaluator.market.replay_bars(symbol, timeframe, limit=1, start=None, end=cutoff)
            except TimeoutError as exc:
                raise ValueError("读取技术警报最新 K 线超时") from exc

        def latest_bar(symbol, timeframe):
            key = (symbol, timeframe)
            if key not in latest:
                latest[key] = asyncio.create_task(read_latest(symbol, timeframe))
            return latest[key]

        # The alert pool is independent of historical backtests.
        index = 0
        self._pending = len(tasks)

        async def work():
            nonlocal index
            while index < len(tasks):
                rule, symbol, spec = tasks[index]
                index += 1
                try:
                    await self.evaluate_rule(rule, symbol, spec, latest_bar)
                finally:
                    self._pending -= 1

        async with asyncio.TaskGroup() as workers:
            for _ in range(min(settings.TECHNICAL_ALERT_CONCURRENCY, len(tasks))):
                workers.create_task(work())
