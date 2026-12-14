"""Rebuild the active paper run in order from finalized local BTC minutes.

Preview by default. With the writer paused, pass --apply and --start to switch
the same run once. Earlier versions and their curves remain recoverable.
"""
import argparse
import json
import time
from math import isclose

from app.domain.comparison_seven import SevenComparison, VERSION, WARM_MINUTES, DAY, M, MOMENTUM_DAYS, initial
from app.domain.selected_comparison import TRACKING_VERSION
from app.infra.db.database import build_database_runtime
from app.infra.persistence.market.kline_store import KlineStore
from app.infra.persistence.strategy_comparison_repository import StrategyComparisonRepository
from config import settings


def replay(repo, store, old, until):
    start = old["started_at"]
    price = old["state"]["accounts"]["buy_hold"]["entry_price"]
    left = start//(240*M)*(240*M)-WARM_MINUTES*M
    if until%M or until <= start or until > time.time()*1000:
        raise ValueError("截止时刻须为已经结束的分钟边界")
    rows = store.get_range("BTC/USDT", "1m", left, until-1)
    if len(rows) != (until-left)//M or not rows or rows[0][0] != left:
        raise ValueError(f"分钟行情不完整，需 {(until-left)//M} 根，实际 {len(rows)} 根")
    begin = (start-left)//M
    engine = SevenComparison.seed(start, price, rows[:begin])
    points = []
    for j in range(begin, len(rows)):
        engine.process_minute(rows[j], [rows[j-d*DAY][4] for d in MOMENTUM_DAYS])
        points.append(repo.sample(engine))
    if engine.state["observed_at"] != until-1:
        raise ValueError("回放没有到达指定时刻")
    for account in engine.snapshot():
        k = account["id"]
        orders = [f for f in engine.fills if f["sleeve"] == k]
        balance = initial(k)
        units = 0.
        for fill in orders:
            delta = fill["quantity"] * (1 if fill["side"] == "buy" else -1)
            units += delta
            balance -= delta*fill["price"]+fill["fee"]
        if not (isclose(units, account["quantity"], abs_tol=1e-10)
                and isclose(balance+units*rows[-1][4], points[-1][k], abs_tol=1e-7)
                and isclose(sum(f["fee"] for f in orders), account["fees"], abs_tol=1e-8)):
            raise ValueError(f"{k} 成交与权益不一致")
    return engine, points


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--start", type=int, required=True, help="Existing run start in Unix milliseconds")
    p.add_argument("--until", type=int, help="Exclusive UTC minute boundary in milliseconds")
    p.add_argument("--apply", action="store_true")
    args = p.parse_args()
    db = build_database_runtime(settings)
    try:
        repo = StrategyComparisonRepository(db)
        old = repo.read()
        if (not old or old["started_at"] != args.start or old["status"] != "running"
                or old["state"]["recipe_version"] != TRACKING_VERSION):
            raise ValueError("原跟踪记录与指定起点或版本不符")
        until = args.until or int(time.time()*1000)//M*M
        engine, points = replay(repo, KlineStore(database_runtime=db), old, until)
        archive = repo.replace_minutes(old["version"], engine, points) if args.apply else None
        print(json.dumps(dict(version=VERSION, start=args.start, until=until, minutes=len(points),
                              archive=archive, accounts=engine.snapshot(), fills=engine.fills),ensure_ascii=False))
    finally:
        db.dispose()


if __name__ == "__main__":
    main()
