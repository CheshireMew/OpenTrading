"""Build the page's immutable historical comparison from an explicit local parquet.

Usage: python -m scripts.build_strategy_comparison_history --input candles.parquet
This command never starts the forward tracker or writes to its database.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
from pathlib import Path

import pandas as pd

from app.domain.strategy_comparison import ForwardComparison, INITIAL, FEE, SYMBOL, STEP, RECIPE_VERSION, BASE_SLEEVES as SLEEVES
from app.infra.persistence.market.kline_archive import FIELDS, content_hash
from app.services.strategy_comparison_history import HISTORY_PATH


def build_history(frame: pd.DataFrame):
    if len(frame) < 2 or not frame.timestamp.is_monotonic_increasing or frame.timestamp.duplicated().any():
        raise ValueError("历史行情必须至少两根并按时间严格递增")
    if not frame.finalized.all():
        raise ValueError("历史回测不接受未完成的K线")
    digest = content_hash("BTC/USDT", "4h", frame[list(FIELDS)].itertuples(index=False, name=None))
    start, end = int(frame.timestamp.iloc[0]), int(frame.timestamp.iloc[-1] + STEP)
    engine = ForwardComparison.create(started_at=start, price=float(frame.open.iloc[0]), warmup=[])
    points = [dict(time=start, **{key: 0.0 for key in SLEEVES})]
    for row in frame.itertuples(index=False):
        engine.process(dict(time=int(row.timestamp), closeTime=int(row.timestamp + STEP), open=row.open,
            high=row.high, low=row.low, close=row.close, volume=row.volume, closed=True),
            observed_at=int(row.timestamp + STEP))
        points.append(dict(time=engine.state["observed_at"], **{
            account["id"]: round(account["return_pct"], 8) for account in engine.snapshot(sleeves=SLEEVES)}))
    accounts = engine.snapshot(sleeves=SLEEVES)
    years = (end - start) / (365.25 * 86400000)
    for account in accounts:
        account["annualized_return_pct"] = ((account["equity"] / INITIAL) ** (1 / years) - 1) * 100 if account["equity"] > 0 else -100.0
    return dict(symbol=SYMBOL, timeframe="4h", initial_equity=INITIAL, commission_pct=FEE * 100,
        recipe_version=RECIPE_VERSION, start=start, end=end, bars=len(frame), data_hash=digest,
        accounts=accounts, points=points, fills=engine.fills,
        methodology=dict(sizing="100% pre-entry equity at actual open", other_costs=0,
            drawdown="4H close equity including unrealized P&L", final_positions_forced_closed=False,
            aroon="77 bars;volume1.2;equal initial thirds at thresholds70/80/90;independent compounding;component exits counted separately",
            buy_hold="Buy at the first bar open and retain through the final close"),
        engine_sha256=hashlib.sha256(Path(__file__).resolve().parents[1].joinpath("app/domain/strategy_comparison.py").read_bytes()
            + Path(__file__).resolve().parents[1].joinpath("app/domain/comparison_trends.py").read_bytes()
            + Path(__file__).resolve().parents[1].joinpath("app/domain/comparison_aroon.py").read_bytes()).hexdigest())


def write_history(data: dict, output: Path = HISTORY_PATH):
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(gzip.compress(json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"), mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", type=Path, default=HISTORY_PATH)
    parser.add_argument("--expected-data-hash")
    args = parser.parse_args()
    result = build_history(pd.read_parquet(args.input))
    if args.expected_data_hash and result["data_hash"] != args.expected_data_hash:
        raise ValueError("历史数据指纹与预期不一致，未保存")
    write_history(result, args.output)
    print(json.dumps(dict(path=str(args.output), bars=result["bars"], bytes=args.output.stat().st_size,
        returns={a["id"]: a["return_pct"] for a in result["accounts"]}), ensure_ascii=False))


if __name__ == "__main__":
    main()
