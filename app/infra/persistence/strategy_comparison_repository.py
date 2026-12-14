"""Atomically commit broker checkpoint, executions and minute equity samples."""

from __future__ import annotations

import math
from copy import deepcopy

from sqlalchemy import select, update, delete, insert
from sqlalchemy.exc import IntegrityError

from app.domain.strategy_comparison import ForwardComparison, INITIAL
from app.domain.comparison_seven import KEYS as SLEEVES, initial
from app.infra.db.schema import StrategyComparisonRun, StrategyComparisonPoint, StrategyComparisonFill
from app.infra.db.schema import StrategyComparisonCurveState
from app.infra.persistence import comparison_curve

RUN_ID = "btc-4h-comparison"


class ComparisonConflict(ValueError):
    pass


class StrategyComparisonRepository:
    def __init__(self, database):
        self.database = database

    @staticmethod
    def _run(row):
        return (
            None
            if row is None
            else dict(
                id=row.id,
                status=row.status,
                version=row.version,
                started_at=row.started_at,
                updated_at=row.updated_at,
                stopped_at=row.stopped_at,
                state=deepcopy(row.state),
                last_error=row.last_error,
            )
        )

    def read(self):
        with self.database.session_scope() as session:
            return self._run(session.get(StrategyComparisonRun, RUN_ID))

    def install_unused_aroon82(self, expected_version, replacement):
        """Atomic checkpoint-only switch;never add past fills or rewrite points."""
        from app.domain.selected_comparison import PROFILE_IDS, LEGACY_AROON_PROFILE

        if replacement.fills or replacement.state.get('profiles') != PROFILE_IDS:
            raise ValueError('Aroon82切换不能带入补算成交或其他配置')
        with self.database.session_scope() as session:
            row = session.scalar(select(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).with_for_update())
            if row is None or row.version != expected_version or row.status != 'running':
                raise ComparisonConflict('跟踪状态已更新，请重新读取')
            previous = row.state
            if previous.get('profiles', {}).get('aroon_v2') != LEGACY_AROON_PROFILE:
                raise ComparisonConflict('Aroon当前配置不符合直接切换条件')
            used = session.scalar(select(StrategyComparisonFill.sequence).where(StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve == 'aroon_v2').limit(1))
            if used is not None:
                raise ComparisonConflict('Aroon自跟踪起点已有成交，不能直接切换')
            state = replacement.state
            allowed = {'profiles', 'legs', 'accounts', 'aroon82_activated_at'}
            if {k: v for k, v in previous.items() if k not in allowed} != {k: v for k, v in state.items() if k not in allowed}:
                raise ValueError('Aroon切换修改了公共跟踪状态')
            if any(state['accounts'][key] != value for key, value in previous['accounts'].items() if key != 'aroon_v2'):
                raise ValueError('Aroon切换修改了其他策略账户')
            if {k: v for k, v in previous['legs'].items() if v['selected_key'] != 'aroon_v2'} != {k: v for k, v in state['legs'].items() if v['selected_key'] != 'aroon_v2'}:
                raise ValueError('Aroon切换修改了其他策略指标状态')
            row.state = deepcopy(state)
            row.version += 1
            session.flush()
            comparison_curve.maintain(session, RUN_ID, row.version)
            return self._run(row)

    def create(self, engine: ForwardComparison):
        s = engine.state
        try:
            with self.database.session_scope() as session:
                if session.get(StrategyComparisonRun, RUN_ID) is not None:
                    raise ComparisonConflict("跟踪已经创建，不会重复投入初始资金")
                row = StrategyComparisonRun(
                    id=RUN_ID,
                    status="running",
                    version=1,
                    started_at=s["started_at"],
                    updated_at=s["observed_at"],
                    state=deepcopy(s),
                )
                session.add(row)
                session.flush()
                self._samples(session, engine, [self.sample(engine)])
                comparison_curve.maintain(session, RUN_ID, 1)
                return self._run(row)
        except IntegrityError as exc:
            raise ComparisonConflict("跟踪已经由另一个请求启动") from exc

    @staticmethod
    def sample(engine: ForwardComparison, *, sleeves=None, at=None):
        return dict(
            time=engine.state["observed_at"] if at is None else at,
            **{a["id"]: a["equity"] for a in engine.snapshot() if sleeves is None or a["id"] in sleeves},
        )

    @staticmethod
    def _samples(session, engine, points):
        for fill in engine.fills:
            session.add(StrategyComparisonFill(run_id=RUN_ID, **fill))
        # A recovery batch can contain multiple samples in the same minute.
        unique = {p["time"] // 60_000: p for p in points}
        for bucket, point in unique.items():
            row = session.get(StrategyComparisonPoint, (RUN_ID, bucket))
            if row is None:
                row = StrategyComparisonPoint(run_id=RUN_ID, bucket=bucket)
                session.add(row)
            row.time = max(row.time or point["time"], point["time"])
            for key in SLEEVES:
                if key in point:
                    setattr(row, key, point[key])

    def replace_minutes(self, expected_version, engine, points):
        """Switch only after a complete replay. Keep the previous ledger under its own id."""
        from app.domain.comparison_seven import SevenComparison
        s = engine.state
        if not isinstance(engine, SevenComparison) or s["stopped_at"] or not points:
            raise ValueError("缺少有效的分钟回放")
        start = s["started_at"] // 60000
        if (len(points) != s["observed_at"]//60000-start+1 or points[-1]["time"] != s["observed_at"]
                or any(p["time"]//60000 != start+j or not all(math.isfinite(p[k]) for k in SLEEVES)
                       for j,p in enumerate(points))):
            raise ValueError("回放权益曲线缺失或不连续")
        if (s["next_fill"] != len(engine.fills) or not engine.fills or
                any(f["sequence"] != i or not s["started_at"] <= f["time"] <= s["observed_at"]
                    for i,f in enumerate(engine.fills,1))):
            raise ValueError("回放成交不完整")
        archive = f"btc-before-seven-{expected_version}"
        with self.database.session_scope() as session:
            row = session.scalar(select(StrategyComparisonRun).where(
                StrategyComparisonRun.id == RUN_ID).with_for_update())
            if (not row or row.version != expected_version or row.status != "running"
                    or row.started_at != s["started_at"] or row.updated_at > s["observed_at"]
                    or row.state["recipe_version"] == s["recipe_version"]):
                raise ComparisonConflict("跟踪进度或版本已变化，未切换")
            if row.state["accounts"]["buy_hold"] != s["accounts"]["buy_hold"]:
                for k in ("quantity", "entry_price", "entry_fee", "cash"):
                    if row.state["accounts"]["buy_hold"][k] != s["accounts"]["buy_hold"][k]:
                        raise ValueError("买入持有初始成交不一致")
            session.add(StrategyComparisonRun(id=archive,status="archived", version=row.version,
                started_at=row.started_at, updated_at=row.updated_at, state=deepcopy(row.state),
                last_error=row.last_error))
            session.flush()
            for model in (StrategyComparisonPoint, StrategyComparisonFill):
                session.execute(update(model).where(model.run_id == RUN_ID).values(run_id=archive))
            session.execute(insert(StrategyComparisonFill), [dict(run_id=RUN_ID, **f) for f in engine.fills])
            session.execute(insert(StrategyComparisonPoint), [
                dict(run_id=RUN_ID, bucket=p["time"]//60000, **p) for p in points])
            row.state = deepcopy(s)
            row.updated_at = s["observed_at"]
            row.version += 1
            row.last_error = None
            comparison_curve.rebuild(session, RUN_ID, row.version)
        return archive

    def commit(self, expected_version: int, engine: ForwardComparison, points: list[dict]):
        s = engine.state
        with self.database.session_scope() as session:
            saved = session.execute(
                update(StrategyComparisonRun)
                .where(
                    StrategyComparisonRun.id == RUN_ID,
                    StrategyComparisonRun.version == expected_version,
                    StrategyComparisonRun.status == "running",
                )
                .values(
                    state=deepcopy(s),
                    version=expected_version + 1,
                    updated_at=s["observed_at"],
                    status="stopped" if s["stopped_at"] else "running",
                    stopped_at=s["stopped_at"],
                    last_error=None,
                )
            )
            if saved.rowcount != 1:
                raise ComparisonConflict("跟踪状态已更新，请重新读取")
            self._samples(session, engine, points)
            repaired = self._complete_neutral_curve(session, engine)
            if repaired:
                session.execute(
                    update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(s))
                )
            comparison_curve.maintain(
                session, RUN_ID, expected_version + 1, None if repaired else {p["time"] // 60_000 for p in points}
            )

    @staticmethod
    def _complete_neutral_curve(session, engine):
        """Value missed observations from recorded quotes and actual executions.

        The four-hour replay determines trades. Existing buy/hold equity gives
        the exact price observed at every older minute; it is NOT interpolated
        between candle closes. Account cash/positions/fees are never changed.
        """
        state = engine.state
        if "neutral" not in state["accounts"] or state.get("neutral_curve_version") == 1:
            return False
        session.flush()
        fills = list(
            session.scalars(
                select(StrategyComparisonFill)
                .where(
                    StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve.in_(("neutral", "buy_hold"))
                )
                .order_by(StrategyComparisonFill.time, StrategyComparisonFill.sequence)
            )
        )
        cash = {key: state["initial"] for key in ("neutral", "buy_hold")}
        quantity = {key: 0.0 for key in cash}
        cursor, unresolved = 0, 0
        peak, drawdown = state["initial"], 0.0
        rows = session.scalars(
            select(StrategyComparisonPoint)
            .where(StrategyComparisonPoint.run_id == RUN_ID)
            .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
        )
        for point in rows:
            while cursor < len(fills) and fills[cursor].time <= point.time:
                fill = fills[cursor]
                delta = fill.quantity * (1 if fill.side == "buy" else -1)
                cash[fill.sleeve] -= delta * fill.price + fill.fee
                quantity[fill.sleeve] += delta
                if fill.kind == "exit":
                    quantity[fill.sleeve] = 0.0
                cursor += 1
            if point.neutral is None:
                if not quantity["neutral"]:
                    point.neutral = cash["neutral"]
                elif point.buy_hold is not None and quantity["buy_hold"]:
                    price = (point.buy_hold - cash["buy_hold"]) / quantity["buy_hold"]
                    if math.isfinite(price) and price > 0:
                        point.neutral = cash["neutral"] + quantity["neutral"] * price
            if point.neutral is None:
                unresolved += 1
            else:
                peak = max(peak, point.neutral)
                drawdown = max(drawdown, (1 - point.neutral / peak) * 100)
        account = state["accounts"]["neutral"]
        account["peak"] = max(account["peak"], peak)
        account["max_drawdown_pct"] = max(account["max_drawdown_pct"], drawdown)
        if not unresolved:
            state["neutral_curve_version"] = 1
        return True

    def record_error(self, message: str):
        with self.database.session_scope() as session:
            session.execute(
                update(StrategyComparisonRun)
                .where(StrategyComparisonRun.id == RUN_ID, StrategyComparisonRun.status == "running")
                .values(last_error=message[:1000])
            )

    def commit_ema(self, expected_version, engine, *, cash, quantity, since, peak, drawdown, replace=False, until=None):
        """Join the independent 5m clock to the original recorded minute quotes."""
        key = "ema20_5m"
        state = engine.state
        events = sorted(engine.fills, key=lambda f: (f["time"], f["sequence"]))
        if any(f["sleeve"] != key for f in events):
            raise ValueError("EMA20提交混入其他策略成交")
        with self.database.session_scope() as session:
            saved = session.execute(
                update(StrategyComparisonRun)
                .where(
                    StrategyComparisonRun.id == RUN_ID,
                    StrategyComparisonRun.version == expected_version,
                    StrategyComparisonRun.status == "running",
                )
                .values(
                    state=deepcopy(state),
                    version=expected_version + 1,
                    updated_at=state["observed_at"],
                    last_error=None,
                )
            )
            if saved.rowcount != 1:
                raise ComparisonConflict("跟踪状态已更新，请重新读取")
            if replace:
                session.execute(
                    delete(StrategyComparisonFill).where(
                        StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve == key
                    )
                )
                # A recipe replay can span several restartable pages. Old
                # recipe values must not survive beyond the replay checkpoint.
                session.execute(update(StrategyComparisonPoint).where(
                    StrategyComparisonPoint.run_id == RUN_ID).values(ema20_5m=None))
            self._samples(session, engine, [self.sample(engine)] if until is None else [])
            session.flush()
            benchmark = state["accounts"]["buy_hold"]
            a = state["accounts"][key]
            dd = drawdown
            cursor = 0
            statement = select(StrategyComparisonPoint)
            statement = statement.where(StrategyComparisonPoint.run_id == RUN_ID, StrategyComparisonPoint.time >= since)
            if until is not None:
                statement = statement.where(StrategyComparisonPoint.time <= until)
            rows = session.scalars(
                statement
                .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
            )
            for point in rows:
                while cursor < len(events) and events[cursor]["time"] <= point.time:
                    f = events[cursor]
                    delta = f["quantity"] * (1 if f["side"] == "buy" else -1)
                    cash -= delta * f["price"] + f["fee"]
                    quantity += delta
                    cursor += 1
                if point.buy_hold is None or not benchmark["quantity"]:
                    raise ValueError("EMA20补跑缺少原分钟报价，未提交")
                price = (point.buy_hold - benchmark["cash"]) / benchmark["quantity"]
                if not math.isfinite(price) or price <= 0:
                    raise ValueError("EMA20补跑分钟报价无效，未提交")
                value = cash + quantity * price
                point.ema20_5m = value
                peak = max(peak, value)
                dd = max(dd, (1 - value / peak) * 100)
            # A page may finish between recorded quotes. Reconcile its trailing
            # real fills without valuing them against a future quote.
            if until is not None:
                while cursor < len(events) and events[cursor]['time'] <= until:
                    f = events[cursor]
                    delta = f['quantity'] * (1 if f['side'] == 'buy' else -1)
                    cash -= delta * f['price'] + f['fee']
                    quantity += delta
                    cursor += 1
            if (
                cursor != len(events)
                or not math.isclose(cash, a["cash"], rel_tol=1e-11, abs_tol=1e-6)
                or not math.isclose(quantity, a["quantity"], rel_tol=1e-11, abs_tol=1e-10)
            ):
                raise ValueError("EMA20补跑成交与账户不一致，未提交")
            a["peak"], a["max_drawdown_pct"] = max(a["peak"], peak), max(a["max_drawdown_pct"], dd)
            session.execute(
                update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(state))
            )
            comparison_curve.maintain(session, RUN_ID, expected_version + 1)

    def replace_selected(self, expected_version, old, replay):
        """Atomically replay all five recipes at the original run/quote history.

        Existing benchmark executions and minute observations remain untouched.
        A stale writer or a missing quote rolls back every replacement together.
        """
        from app.domain.selected_comparison import RECIPE_VERSION, TRACKING_VERSION

        state = replay.state
        if state["recipe_version"] not in (RECIPE_VERSION, TRACKING_VERSION) or any(
            state[field] != old.state[field] for field in ("started_at", "observed_at")
        ):
            raise ValueError("新策略重放尚未追上原跟踪观察时刻")
        benchmark = deepcopy(old.state["accounts"]["buy_hold"])
        if not benchmark["quantity"] or benchmark["closed_trades"]:
            raise ValueError("运行中的买入持有基准异常，尚未替换策略")
        state["accounts"]["buy_hold"] = benchmark
        sequence = old.state["next_fill"]
        events = []
        for fill in replay.fills:
            if fill["sleeve"] == "buy_hold":
                continue
            sequence += 1
            events.append(dict(fill, sequence=sequence))
        state["next_fill"] = sequence
        replay.fills = events
        keys = replay.strategies
        cash = {k: INITIAL for k in keys}
        quantity = {k: 0.0 for k in keys}
        peaks = {k: INITIAL for k in keys}
        drawdowns = {k: 0.0 for k in keys}
        events = sorted(events, key=lambda f: (f["time"], f["sequence"]))
        with self.database.session_scope() as session:
            saved = session.execute(
                update(StrategyComparisonRun)
                .where(
                    StrategyComparisonRun.id == RUN_ID,
                    StrategyComparisonRun.version == expected_version,
                    StrategyComparisonRun.status == "running",
                )
                .values(
                    version=expected_version + 1,
                    updated_at=state["observed_at"],
                    state=deepcopy(state),
                    last_error=None,
                )
            )
            if saved.rowcount != 1:
                raise ComparisonConflict("跟踪状态已更新，请重新读取")
            session.execute(
                delete(StrategyComparisonFill).where(
                    StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve.in_(keys)
                )
            )
            self._samples(session, replay, [])
            session.flush()
            rows = list(
                session.scalars(
                    select(StrategyComparisonPoint)
                    .where(StrategyComparisonPoint.run_id == RUN_ID)
                    .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
                )
            )
            cursor = 0
            for point in rows:
                while cursor < len(events) and events[cursor]["time"] <= point.time:
                    fill = events[cursor]
                    key = fill["sleeve"]
                    delta = fill["quantity"] * (1 if fill["side"] == "buy" else -1)
                    cash[key] -= delta * fill["price"] + fill["fee"]
                    quantity[key] += delta
                    cursor += 1
                if point.buy_hold is None:
                    raise ValueError("原分钟行情缺失，尚未提交策略替换")
                price = (point.buy_hold - benchmark["cash"]) / benchmark["quantity"]
                if not math.isfinite(price) or price <= 0:
                    raise ValueError("原分钟行情价格无效，尚未提交策略替换")
                for key in keys:
                    value = cash[key] + quantity[key] * price
                    setattr(point, key, value)
                    peaks[key] = max(peaks[key], value)
                    drawdowns[key] = max(drawdowns[key], (1 - value / peaks[key]) * 100)
            if cursor != len(events):
                raise ValueError("原曲线尚未覆盖新策略成交时刻，尚未提交替换")
            for key in keys:
                a = state["accounts"][key]
                if not math.isclose(cash[key], a["cash"], abs_tol=1e-6) or not math.isclose(
                    quantity[key], a["quantity"], abs_tol=1e-10
                ):
                    raise ValueError("新策略成交与账户对账不一致，尚未提交替换")
                a["peak"] = max(a["peak"], peaks[key])
                a["max_drawdown_pct"] = max(a["max_drawdown_pct"], drawdowns[key])
            session.execute(
                update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(state))
            )
            comparison_curve.maintain(session, RUN_ID, expected_version + 1)

    def replace_aroon(self, expected_version, engine, replay):
        """Replace only Aroon at the original start, with atomic minute valuations."""
        state = engine.state
        if state["started_at"] != replay.state["started_at"] or state["observed_at"] != replay.state["observed_at"]:
            raise ValueError("Aroon重放尚未追上原跟踪观察时刻")
        state["aroon_portfolio"] = deepcopy(replay.state["aroon_portfolio"])
        state["accounts"]["aroon_v2"] = deepcopy(replay.state["accounts"]["aroon_v2"])
        for fill in replay.fills:
            state["next_fill"] += 1
            engine.fills.append(dict(fill, sequence=state["next_fill"]))
        with self.database.session_scope() as session:
            saved = session.execute(
                update(StrategyComparisonRun)
                .where(
                    StrategyComparisonRun.id == RUN_ID,
                    StrategyComparisonRun.version == expected_version,
                    StrategyComparisonRun.status == "running",
                )
                .values(version=expected_version + 1, state=deepcopy(state), last_error=None)
            )
            if saved.rowcount != 1:
                raise ComparisonConflict("跟踪状态已更新，请重新读取")
            session.execute(
                delete(StrategyComparisonFill).where(
                    StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve == "aroon_v2"
                )
            )
            self._samples(session, engine, [self.sample(engine)])
            session.flush()
            benchmark = state["accounts"].get("buy_hold")
            cash, quantity, cursor = INITIAL, 0.0, 0
            events = sorted(replay.fills, key=lambda f: (f["time"], f["sequence"]))
            peak, drawdown = INITIAL, 0.0
            rows = session.scalars(
                select(StrategyComparisonPoint)
                .where(StrategyComparisonPoint.run_id == RUN_ID)
                .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
            )
            for point in rows:
                while cursor < len(events) and events[cursor]["time"] <= point.time:
                    f = events[cursor]
                    delta = f["quantity"] * (1 if f["side"] == "buy" else -1)
                    cash -= delta * f["price"] + f["fee"]
                    quantity += delta
                    cursor += 1
                if abs(quantity) < 1e-12:
                    value = cash
                elif benchmark and benchmark["quantity"] and point.buy_hold is not None:
                    price = (point.buy_hold - benchmark["cash"]) / benchmark["quantity"]
                    if not math.isfinite(price) or price <= 0:
                        raise ValueError("Aroon分钟观察价格无效")
                    value = cash + quantity * price
                else:
                    raise ValueError("Aroon重放缺少原分钟价格，未提交替换")
                point.aroon_v2 = value
                peak = max(peak, value)
                drawdown = max(drawdown, (1 - value / peak) * 100)
            account = state["accounts"]["aroon_v2"]
            account["peak"] = max(account["peak"], peak)
            account["max_drawdown_pct"] = max(account["max_drawdown_pct"], drawdown)
            session.execute(
                update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(state))
            )
            comparison_curve.maintain(session, RUN_ID, expected_version + 1)

    def curve(self, since: int | None = None, limit: int = 1800, *, until: int | None = None):
        with self.database.session_scope() as session:
            run = session.get(StrategyComparisonRun, RUN_ID)
            if run is None:
                return []
            summary = session.get(StrategyComparisonCurveState, RUN_ID)
            if summary is None or summary.version != run.version:
                # Only the first read of an upgraded ledger needs a backfill.
                # Serialize it with ledger writers and other API processes.
                run = session.scalar(
                    select(StrategyComparisonRun)
                    .where(StrategyComparisonRun.id == RUN_ID)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
                summary = session.get(StrategyComparisonCurveState, RUN_ID, populate_existing=True)
                if summary is None or summary.version != run.version:
                    comparison_curve.rebuild(session, RUN_ID, run.version)
            first, last = (
                max(run.started_at, since or 0),
                min(run.updated_at, until if until is not None else run.updated_at),
            )
            limit = max(44, min(4000, limit))
            rows = comparison_curve.read(session, RUN_ID, first, last, limit)
            points = [
                dict(
                    time=r["time"],
                    **{key: (r[key] / initial(key) - 1) * 100 if r.get(key) is not None else None for key in SLEEVES if key in run.state["accounts"]},
                )
                for r in rows
            ]
            if first <= last and (since is None or since <= run.started_at):
                points.insert(
                    0,
                    dict(
                        time=run.started_at, **{key: 0.0 if key in run.state["accounts"] else None for key in SLEEVES}
                    ),
                )
            return points

    def fills(self, *, offset: int = 0, limit: int = 30):
        with self.database.session_scope() as session:
            rows = session.scalars(
                select(StrategyComparisonFill)
                .where(StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve.in_(SLEEVES))
                .order_by(StrategyComparisonFill.time.desc(), StrategyComparisonFill.sequence.desc())
                .offset(offset)
                .limit(limit)
            )
            return [
                dict(
                    sequence=r.sequence,
                    sleeve=r.sleeve,
                    time=r.time,
                    side=r.side,
                    kind=r.kind,
                    price=r.price,
                    quantity=r.quantity,
                    fee=r.fee,
                    reason=r.reason,
                    realized_pnl=r.realized_pnl,
                    equity=r.equity,
                )
                for r in rows
            ]
