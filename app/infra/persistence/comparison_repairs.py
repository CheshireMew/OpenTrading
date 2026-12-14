"""Transactional projections for late data and replaced comparison recipes."""

from __future__ import annotations
from copy import deepcopy
from sqlalchemy import select, update, delete
from app.domain.comparison_valuation import Valuation, FillReplay, benchmark_price, observation_price
from app.domain.strategy_comparison import INITIAL
from app.infra.db.schema import StrategyComparisonRun, StrategyComparisonPoint, StrategyComparisonFill
from app.infra.persistence import comparison_curve
from app.infra.persistence.comparison_samples import ComparisonConflict, RUN_ID, sample, save_samples


class ComparisonRepairs:
    def __init__(self, database):
        self.database = database

    @staticmethod
    def join_ahead_ema(session, state, points):
        """Value late 4h samples at their own time if 5m ran during an outage."""
        key = "ema20_5m"
        clock = state.get(key)
        if not clock or not isinstance(clock, dict) or "observed_at" not in clock:
            return
        late = [p for p in points if key not in p and p["time"] <= clock["observed_at"] and "buy_hold" in p]
        if not late:
            return
        a, benchmark = state["accounts"][key], state["accounts"]["buy_hold"]
        account = Valuation(a["cash"], a["quantity"], a["peak"])
        fills = list(session.scalars(select(StrategyComparisonFill).where(
            StrategyComparisonFill.run_id == RUN_ID, StrategyComparisonFill.sleeve == key,
            StrategyComparisonFill.time > late[0]["time"]
        ).order_by(StrategyComparisonFill.time, StrategyComparisonFill.sequence)))
        for point in reversed(late):
            while fills and fills[-1].time > point["time"]:
                fill = fills.pop()
                account.trade(fill.side, fill.quantity, fill.price, fill.fee, reverse=True)
            price = benchmark_price(point["buy_hold"], benchmark, missing="EMA20补跑缺少原分钟报价，未提交",
                                    invalid="EMA20补跑分钟报价无效，未提交")
            point[key] = account.mark(price)

    @staticmethod
    def complete_neutral_curve(session, engine):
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
        accounts = {key: Valuation.initial(state["initial"]) for key in ("neutral", "buy_hold")}
        neutral, benchmark = accounts["neutral"], accounts["buy_hold"]
        replay = FillReplay(accounts, (
            dict(time=f.time, sequence=f.sequence, sleeve=f.sleeve, kind=f.kind, side=f.side,
                 quantity=f.quantity, price=f.price, fee=f.fee) for f in fills
        ), reset_on_exit=True)
        unresolved = 0
        rows = session.scalars(
            select(StrategyComparisonPoint)
            .where(StrategyComparisonPoint.run_id == RUN_ID)
            .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
        )
        for point in rows:
            replay.advance(point.time)
            if point.neutral is None:
                price = observation_price(point.buy_hold, benchmark.cash, benchmark.quantity)
                if not neutral.quantity:
                    point.neutral = neutral.cash
                elif price is not None:
                    point.neutral = neutral.cash + neutral.quantity * price
            if point.neutral is None:
                unresolved += 1
            else:
                neutral.observe(point.neutral)
        neutral.merge_risk(state["accounts"]["neutral"])
        if not unresolved:
            state["neutral_curve_version"] = 1
        return True

    def commit_ema(self, expected_version, engine, *, cash, quantity, since, peak, drawdown, replace=False, until=None):
        """Join the independent 5m clock to the original recorded minute quotes."""
        key = "ema20_5m"
        state = engine.state
        account = Valuation(cash, quantity, peak, drawdown)
        replay = FillReplay({key: account}, engine.fills)
        if any(f["sleeve"] != key for f in replay.events):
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
            dirty = {state["observed_at"] // 60_000} if until is None else set()
            save_samples(session, engine, [sample(engine)] if until is None else [])
            session.flush()
            benchmark = state["accounts"]["buy_hold"]
            a = state["accounts"][key]
            statement = select(StrategyComparisonPoint)
            statement = statement.where(StrategyComparisonPoint.run_id == RUN_ID, StrategyComparisonPoint.time >= since)
            if until is not None:
                statement = statement.where(StrategyComparisonPoint.time <= until)
            rows = session.scalars(
                statement
                .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
            )
            for point in rows:
                replay.advance(point.time)
                price = benchmark_price(point.buy_hold, benchmark, missing="EMA20补跑缺少原分钟报价，未提交",
                                        invalid="EMA20补跑分钟报价无效，未提交")
                value = account.mark(price)
                if point.ema20_5m != value:
                    point.ema20_5m = value
                    dirty.add(point.bucket)
            # Reconcile trailing fills without valuing them against a future quote.
            if until is not None:
                replay.advance(until)
            if not replay.complete or not account.matches(a, tolerance=1e-11):
                raise ValueError("EMA20补跑成交与账户不一致，未提交")
            account.merge_risk(a)
            session.execute(
                update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(state))
            )
            comparison_curve.maintain(session, RUN_ID, expected_version + 1, None if replace else dirty)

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
        accounts = {key: Valuation.initial(INITIAL) for key in keys}
        ledger = FillReplay(accounts, events)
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
            save_samples(session, replay, [])
            session.flush()
            rows = list(
                session.scalars(
                    select(StrategyComparisonPoint)
                    .where(StrategyComparisonPoint.run_id == RUN_ID)
                    .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
                )
            )
            for point in rows:
                ledger.advance(point.time)
                price = benchmark_price(point.buy_hold, benchmark, missing="原分钟行情缺失，尚未提交策略替换",
                                        invalid="原分钟行情价格无效，尚未提交策略替换")
                for key, account in accounts.items():
                    setattr(point, key, account.mark(price))
            if not ledger.complete:
                raise ValueError("原曲线尚未覆盖新策略成交时刻，尚未提交替换")
            for key, account in accounts.items():
                stored = state["accounts"][key]
                if not account.matches(stored):
                    raise ValueError("新策略成交与账户对账不一致，尚未提交替换")
                account.merge_risk(stored)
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
            save_samples(session, engine, [sample(engine)])
            session.flush()
            benchmark = state["accounts"].get("buy_hold")
            valuation = Valuation.initial(INITIAL)
            ledger = FillReplay({"aroon_v2": valuation}, replay.fills)
            rows = session.scalars(
                select(StrategyComparisonPoint)
                .where(StrategyComparisonPoint.run_id == RUN_ID)
                .order_by(StrategyComparisonPoint.time, StrategyComparisonPoint.bucket)
            )
            for point in rows:
                ledger.advance(point.time)
                price = 0.0 if abs(valuation.quantity) < 1e-12 else benchmark_price(
                    point.buy_hold, benchmark, missing="Aroon重放缺少原分钟价格，未提交替换", invalid="Aroon分钟观察价格无效"
                )
                point.aroon_v2 = valuation.mark(price)
            valuation.merge_risk(state["accounts"]["aroon_v2"])
            session.execute(
                update(StrategyComparisonRun).where(StrategyComparisonRun.id == RUN_ID).values(state=deepcopy(state))
            )
            comparison_curve.maintain(session, RUN_ID, expected_version + 1)
