"""Own technical rules independently of the currently displayed charts."""

from __future__ import annotations
import asyncio
import json
import time
from time import monotonic
from app.contracts.chart_alerts import read_technical_spec
from app.infra.executor import run_database
from app.services.periodic_task import PeriodicTask


class ChartTechnicalAlertRuntime:
    def __init__(self, repository, evaluator):
        self.repository, self.evaluator = repository, evaluator
        self._poll_interval = 10.0
        self._slow_due: dict[tuple, float] = {}
        self.periodic = PeriodicTask("chart-technical-alerts", self.evaluate_once, lambda: self._poll_interval)

    async def start(self):
        await self.periodic.start()

    async def shutdown(self):
        await self.periodic.shutdown()

    async def evaluate_rule(self, rule, symbol, spec, latest_bar):
        try:
            try:
                state = json.loads(str(rule["configuration"].get("technicalState", "{}")))
            except (ValueError, TypeError):
                state = {}
            saved = state.get("symbols", {}).get(symbol, {}) if state.get("version") == rule["version"] else {}
            seed = spec.seeds.get(symbol)
            after = saved.get("through", seed.through if seed else spec.initial_through)
            latest = await latest_bar(symbol, spec.timeframe)
            if not latest.bars or after is not None and latest.bars[-1].closeTime <= after:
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
            await run_database(
                lambda cause=cause: self.repository.record_technical_error(
                    rule["id"], symbol=symbol, message=str(cause), expected_version=rule["version"]
                )
            )

    async def evaluate_once(self):
        rules = await run_database(self.repository.list_enabled_alerts)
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
                continue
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

        def latest_bar(symbol, timeframe):
            key = (symbol, timeframe)
            if key not in latest:
                latest[key] = asyncio.create_task(
                    self.evaluator.market.replay_bars(symbol, timeframe, limit=1, start=None, end=cutoff)
                )
            return latest[key]

        # Share the established Pine capacity; never start one process per rule at once.
        index = 0

        async def work():
            nonlocal index
            while index < len(tasks):
                rule, symbol, spec = tasks[index]
                index += 1
                await self.evaluate_rule(rule, symbol, spec, latest_bar)

        await asyncio.gather(*(work() for _ in range(min(2, len(tasks)))))
