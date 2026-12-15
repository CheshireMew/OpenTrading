"""Atomically commit broker checkpoint, executions and minute equity samples."""

from __future__ import annotations
import math
from copy import deepcopy
from sqlalchemy import select, update, insert
from sqlalchemy.exc import IntegrityError
from app.domain.comparison_valuation import Valuation, updated_risk
from app.domain.strategy_comparison import ForwardComparison, empty_account, equity
from app.domain.comparison_seven import KEYS as SLEEVES, initial
from app.infra.db.schema import StrategyComparisonRun, StrategyComparisonPoint, StrategyComparisonFill
from app.infra.db.schema import StrategyComparisonCurveState
from app.infra.persistence import comparison_curve
from app.infra.persistence.comparison_samples import ComparisonConflict, RUN_ID, sample, save_samples
from app.infra.persistence.comparison_repairs import ComparisonRepairs


class StrategyComparisonRepository:
    def __init__(self, database):
        self.database = database
        self.repairs = ComparisonRepairs(database)
        self.commit_ema = self.repairs.commit_ema
        self.replace_selected = self.repairs.replace_selected
        self.replace_aroon = self.repairs.replace_aroon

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

    def upgrade_pattern_equity(self):
        """Reprice the old hourly paper ledger once, without replaying any signals."""
        from app.domain.comparison_seven import (
            FIXED_PROFILES, FIXED_VERSION, PATTERN, PROFILES, VERSION, SevenComparison,
        )

        with self.database.session_scope() as session:
            row = session.scalar(select(StrategyComparisonRun).where(
                StrategyComparisonRun.id == RUN_ID).with_for_update())
            if not row or row.state.get("recipe_version") != FIXED_VERSION:
                return
            if row.state.get("profiles") != FIXED_PROFILES:
                raise ValueError("技术分析原策略配置不匹配，未转换跟踪账本")

            # Only the replay copy may clear stops and pending pattern state.
            state = deepcopy(row.state)
            state.update(recipe_version=VERSION, profiles=PROFILES.copy())
            state["clocks"].setdefault("delays", {})
            state["clocks"].setdefault("momentum", dict(protected=False, protect_until=0))
            original = state["accounts"][PATTERN]
            replay = SevenComparison(state)
            account = replay.state["accounts"][PATTERN] = empty_account()
            fills = list(session.scalars(select(StrategyComparisonFill).where(
                StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve == PATTERN
            ).order_by(StrategyComparisonFill.time, StrategyComparisonFill.sequence)))
            points = session.scalars(select(StrategyComparisonPoint).where(
                StrategyComparisonPoint.run_id == RUN_ID).order_by(StrategyComparisonPoint.bucket))
            previous = Valuation.initial(initial(PATTERN, FIXED_VERSION))
            cursor, last = 0, None
            for point in points:
                while cursor < len(fills) and fills[cursor].time <= point.time:
                    f = fills[cursor]
                    direction = 1 if f.side == "buy" else -1
                    previous.trade(f.side, f.quantity, f.price, f.fee)
                    if f.kind == "entry":
                        replay._enter(PATTERN, direction, f.price, f.time, None)
                    else:
                        replay._close(PATTERN, f.price, f.time, f.reason)
                    if (len(replay.fills) != cursor + 1 or replay.fills[-1]["side"] != f.side
                            or replay.fills[-1]["kind"] != f.kind
                            or not math.isclose(previous.cash + previous.quantity * f.price, f.equity, abs_tol=1e-6)):
                        raise ValueError("技术分析原成交无法对账，未转换跟踪账本")
                    new = replay.fills[-1]
                    for key in ("quantity", "fee", "equity", "realized_pnl"):
                        setattr(f, key, new[key])
                    cursor += 1

                # A minute may end at a different quote from the stop fill.
                # Recover its actual mark from the old cash and signed units.
                if point.structure_1h is None or (not previous.quantity and not math.isclose(
                        point.structure_1h, previous.cash, abs_tol=1e-6)):
                    raise ValueError("技术分析原分钟净值不完整，未转换跟踪账本")
                mark = (point.structure_1h - previous.cash) / previous.quantity if previous.quantity else 0.
                if previous.quantity and (not math.isfinite(mark) or mark <= 0):
                    raise ValueError("技术分析原持仓估值无效，未转换跟踪账本")
                value = point.structure_1h = equity(account, mark)
                account["peak"], account["max_drawdown_pct"] = updated_risk(
                    account["peak"], account["max_drawdown_pct"], value
                )
                last = point
            if (last is None or last.time != row.updated_at or cursor != len(fills)
                    or original["closed_trades"] != account["closed_trades"]
                    or not previous.matches(original)
                    or not math.isclose(last.structure_1h, equity(account, state["price"]), abs_tol=1e-6)):
                raise ValueError("技术分析原账本与跟踪进度不符，未转换跟踪账本")
            for key in ("cash", "quantity", "entry_equity", "entry_fee", "fees", "realized_pnl", "peak", "max_drawdown_pct"):
                original[key] = account[key]
            row.state = state
            row.version += 1
            comparison_curve.rebuild(session, RUN_ID, row.version)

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
                save_samples(session, engine, [self.sample(engine)])
                comparison_curve.maintain(session, RUN_ID, 1)
                return self._run(row)
        except IntegrityError as exc:
            raise ComparisonConflict("跟踪已经由另一个请求启动") from exc

    sample = staticmethod(sample)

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
            self.repairs.join_ahead_ema(session, s, points)
            save_samples(session, engine, points)
            repaired = self.repairs.complete_neutral_curve(session, engine)
            if repaired:
                session.execute(
                    update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(s))
                )
            comparison_curve.maintain(
                session, RUN_ID, expected_version + 1, None if repaired else {p["time"] // 60_000 for p in points}
            )

    def record_error(self, message: str):
        with self.database.session_scope() as session:
            session.execute(
                update(StrategyComparisonRun)
                .where(StrategyComparisonRun.id == RUN_ID, StrategyComparisonRun.status == "running")
                .values(last_error=message[:1000])
            )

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
            bases = {k: initial(k, run.state.get("recipe_version")) for k in SLEEVES if k in run.state["accounts"]}
            points = [
                dict(
                    time=r["time"],
                    **{key: (r[key] / base - 1) * 100 if r.get(key) is not None else None for key, base in bases.items()},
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
