"""Rebuild the legacy six-strategy snapshot. The current page uses build_seven_comparison_history.

Usage: python -m scripts.build_strategy_comparison_history --input candles.parquet
This command never starts the forward tracker or writes to its database.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from pathlib import Path

import pandas as pd

from app.domain.strategy_comparison import INITIAL, FEE, SYMBOL, STEP, BASE_SLEEVES as SLEEVES
from app.domain.selected_comparison import SelectedComparison, RECIPE_VERSION, PROFILE_IDS
from app.domain.comparison_ema20_channel import Ema20Channel, KEY as EMA_KEY, STEP as EMA_STEP, VERSION as EMA_VERSION
from app.domain.strategy_comparison import ForwardComparison, equity, NAMES
import numpy as np
from app.infra.persistence.market.kline_archive import FIELDS, content_hash

HISTORY_PATH = Path(__file__).resolve().parents[1] / "strategies/history/btc_4h_comparison.json.gz"


def build_history(frame: pd.DataFrame):
    if len(frame) < 2 or not frame.timestamp.is_monotonic_increasing or frame.timestamp.duplicated().any():
        raise ValueError("历史行情必须至少两根并按时间严格递增")
    if not frame.finalized.all():
        raise ValueError("历史回测不接受未完成的K线")
    digest = content_hash("BTC/USDT", "4h", frame[list(FIELDS)].itertuples(index=False, name=None))
    start, end = int(frame.timestamp.iloc[0]), int(frame.timestamp.iloc[-1] + STEP)
    engine = SelectedComparison.create(started_at=start, price=float(frame.open.iloc[0]), warmup=[])
    points = [dict(time=start, **{key: 0.0 for key in SLEEVES})]
    for row in frame.itertuples(index=False):
        engine.process(
            dict(
                time=int(row.timestamp),
                closeTime=int(row.timestamp + STEP),
                open=row.open,
                high=row.high,
                low=row.low,
                close=row.close,
                volume=row.volume,
                closed=True,
            ),
            observed_at=int(row.timestamp + STEP),
        )
        points.append(
            dict(
                time=engine.state["observed_at"],
                **{account["id"]: round(account["return_pct"], 8) for account in engine.snapshot(sleeves=SLEEVES)},
            )
        )
    accounts = engine.snapshot(sleeves=SLEEVES)
    years = (end - start) / (365.25 * 86400000)
    for account in accounts:
        account["annualized_return_pct"] = (
            ((account["equity"] / INITIAL) ** (1 / years) - 1) * 100 if account["equity"] > 0 else -100.0
        )
    return dict(
        symbol=SYMBOL,
        timeframe="4h",
        initial_equity=INITIAL,
        commission_pct=FEE * 100,
        recipe_version=RECIPE_VERSION,
        profiles=dict(PROFILE_IDS),
        start=start,
        end=end,
        bars=len(frame),
        data_hash=digest,
        accounts=accounts,
        points=points,
        fills=engine.fills,
        methodology=dict(
            sizing="100% pre-entry equity at actual open",
            other_costs=0,
            drawdown="4H close equity including unrealized P&L",
            final_positions_forced_closed=False,
            aroon="77 bars;volume1.2;threshold82;100% account equity compounded;defensive+profitable retry0.5ATR+1R activation+EMA20 exits",
            buy_hold="Buy at the first bar open and retain through the final close",
        ),
        engine_sha256=hashlib.sha256(
            b"".join(
                Path(__file__).resolve().parents[1].joinpath(path).read_bytes().replace(b"\r\n", b"\n")
                for path in (
                    "app/domain/strategy_comparison.py",
                    "app/domain/selected_comparison.py",
                    "app/domain/comparison_ema20_channel.py",
                )
            )
        ).hexdigest(),
    )


def write_history(data: dict, output: Path = HISTORY_PATH):
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(
        gzip.compress(
            json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"), mtime=0
        )
    )


def merge_ema_history(data, times, values, account, fills, data_hash):
    """Keep the original five curves, and sample 5m equity at the shared grid."""
    if int(times[-1]) != data["end"]:
        raise ValueError("EMA20历史末端必须与现有回测一致")
    if any(f["time"] < data["start"] or f["time"] > data["end"] for f in fills):
        raise ValueError("EMA20历史成交超出共用回测期间")
    for point in data["points"]:
        n = int(np.searchsorted(times, point["time"], side="right")) - 1
        point[EMA_KEY] = round((float(values[n]) / INITIAL - 1) * 100, 8) if n >= 0 else 0.0
    value = account["cash"] + account["quantity"] * float(account.get("entry_price") or 0)
    years = (data["end"] - data["start"]) / (365.25 * 86400000)
    snapshot = dict(
        id=EMA_KEY,
        name=NAMES[EMA_KEY],
        equity=value,
        return_pct=(value / INITIAL - 1) * 100,
        max_drawdown_pct=account["max_drawdown_pct"],
        fees=account["fees"],
        realized_pnl=account["realized_pnl"],
        closed_trades=account["closed_trades"],
        quantity=account["quantity"],
        position="flat",
        entry_price=None,
        stop=None,
        pending=None,
        timeframe="5m",
        annualized_return_pct=math.expm1(math.log(value / INITIAL) / years) * 100,
    )
    data["accounts"] = [a for a in data["accounts"] if a["id"] != EMA_KEY]
    data["accounts"].insert(-1, snapshot)
    existing = [f for f in data["fills"] if f["sleeve"] != EMA_KEY]
    maximum = max((f["sequence"] for f in existing), default=0)
    data["fills"] = sorted(
        existing + [dict(f, sequence=maximum + i + 1) for i, f in enumerate(fills)],
        key=lambda f: (f["time"], f["sequence"]),
    )
    data.update(recipe_version=RECIPE_VERSION, ema20_data_hash=data_hash)
    data["profiles"] = {**data["profiles"], EMA_KEY: EMA_VERSION}
    data["methodology"]["ema20"] = (
        "5m close equity;fees inside entry budget;original research terminal close retained;5m equity sampled at shared4h chart timestamps;other five curves unchanged"
    )
    return data


def add_ema_history(data, frame):
    if not frame.finalized.all() or not frame.timestamp.is_monotonic_increasing or frame.timestamp.duplicated().any():
        raise ValueError("EMA20历史行情必须为有序且已收盘的五分钟K线")
    frame = frame[frame.timestamp + EMA_STEP <= data["end"]]
    broker = ForwardComparison.create(
        started_at=int(frame.timestamp.iloc[0]), price=float(frame.open.iloc[0]), warmup=[], sleeves=()
    )
    ema = Ema20Channel.attach(broker, [], require_ready=False)
    values = []
    times = []
    for row in frame.itertuples(index=False):
        bar = dict(
            time=int(row.timestamp),
            closeTime=int(row.timestamp) + EMA_STEP,
            closed=True,
            open=row.open,
            high=row.high,
            low=row.low,
            close=row.close,
            volume=row.volume,
        )
        ema.process(bar, observed_at=bar["closeTime"])
        times.append(bar["closeTime"])
        values.append(equity(ema.account, row.close))
    if ema.account["quantity"]:
        broker._close(EMA_KEY, float(frame.close.iloc[-1]), times[-1], "tracking_stopped")
        ema.mark(float(frame.close.iloc[-1]), times[-1])
        values[-1] = equity(ema.account, float(frame.close.iloc[-1]))
    if any(f["time"] < data["start"] for f in broker.fills):
        raise ValueError("EMA20已有成交早于共用历史起点，不能截断账本")
    digest = content_hash("BTC/USDT", "5m", frame[list(FIELDS)].itertuples(index=False, name=None))
    return merge_ema_history(data, np.asarray(times), values, ema.account, broker.fills, digest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--ema-input", required=True, type=Path)
    parser.add_argument("--output", type=Path, default=HISTORY_PATH)
    parser.add_argument("--expected-data-hash")
    args = parser.parse_args()
    result = build_history(pd.read_parquet(args.input))
    if args.expected_data_hash and result["data_hash"] != args.expected_data_hash:
        raise ValueError("历史数据指纹与预期不一致，未保存")
    add_ema_history(result, pd.read_parquet(args.ema_input))
    write_history(result, args.output)
    print(
        json.dumps(
            dict(
                path=str(args.output),
                bars=result["bars"],
                bytes=args.output.stat().st_size,
                returns={a["id"]: a["return_pct"] for a in result["accounts"]},
            ),
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
