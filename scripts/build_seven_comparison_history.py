"""Generate the historical strategy page with the live minute engine and no database writes."""
from __future__ import annotations

import argparse
from collections import Counter
import gzip
import json
import math
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from app.domain.comparison_seven import DAY, KEYS, M, MOMENTUM_DAYS, PROFILES, VERSION, SevenComparison
from app.domain.strategy_comparison import FEE, INITIAL, STEP, SYMBOL
from app.infra.persistence.market.kline_archive import FIELDS, content_hash

OUTPUT = Path(__file__).resolve().parents[1] / "strategies/history/btc_seven_1m.json.gz"
SEED = 92 * DAY


def supplement_metadata(frame, fills):
    """Keep the exact supplemented minutes, including any in the warm-up."""
    if "source" not in frame:
        return {}
    labels = frame["source"].astype("category")
    marked = labels.str.startswith("cross:", na=False)
    minutes = {}
    spans = []
    for stamp, label in zip(frame.timestamp[marked], labels[marked]):
        venue = label.removeprefix("cross:")
        if not venue:
            raise ValueError("跨交易所补线缺少来源")
        minutes[stamp] = venue
        if spans and spans[-1]["end"] == stamp and spans[-1]["exchange"] == venue:
            spans[-1]["end"] += M
        else:
            spans.append(dict(exchange=venue, start=stamp, end=stamp + M))
    for fill in fills:
        venue = minutes.get(fill["time"] // M * M)
        if venue:
            fill["supplement_exchange"] = venue
    return dict(supplement_bars=dict(Counter(minutes.values())), supplement_ranges=spans)


def build(frame: pd.DataFrame, expected_hash: str | None = None):
    if len(frame) <= SEED or not frame.finalized.eq(True).all() or frame.finalized.isna().any():
        raise ValueError("回测需要 92 天预热及完整的已收盘分钟行情")
    t = frame.timestamp.to_numpy()
    if t[0] % STEP or not (np.diff(t) == M).all():
        raise ValueError("行情须从 UTC 四小时边界开始，按分钟连续递增")
    digest = content_hash("BTC/USDT", "1m", zip(*(frame[col] for col in FIELDS)))
    if expected_hash and expected_hash != digest:
        raise ValueError("分钟行情指纹不一致")
    start, end = int(t[SEED]), int(t[-1])+M
    warm = list(zip(*(frame[col].iloc[:SEED] for col in FIELDS[:6])))
    engine = SevenComparison.seed(start, float(frame.open.iat[SEED]), warm)
    del warm
    points = [dict(time=start, **dict.fromkeys(KEYS, 0.))]
    rows = zip(*(frame[col].iloc[SEED:] for col in FIELDS[:6]))
    refs = zip(*(frame.close.iloc[SEED-d*DAY:len(frame)-d*DAY] for d in MOMENTUM_DAYS))
    for row, prices in zip(rows, refs, strict=True):
        engine.process_minute(row, prices)
        boundary = row[0]+M
        if boundary % (60*M) == 0 or boundary == end:
            points.append(dict(time=boundary, **{
                key: round(100*(value/INITIAL-1), 8) for key, value in engine.equities().items()
            }))
    accounts = engine.snapshot()
    years = (end-start)/(365.25*DAY*M)
    for account in accounts:
        ratio = account["equity"]/account["initial_equity"]
        account["annualized_return_pct"] = math.expm1(math.log(ratio)/years)*100 if ratio > 0 else None
        trades = [f for f in engine.fills if f["sleeve"] == account["id"]]
        units = cash = 0.
        for fill in trades:
            delta = fill["quantity"] if fill["side"] == "buy" else -fill["quantity"]
            units += delta
            cash -= delta*fill["price"] + fill["fee"]
        balance = account["initial_equity"] + cash + units*frame.close.iat[-1]
        if (not math.isclose(balance, account["equity"], abs_tol=1e-6)
                or not math.isclose(units, account["quantity"], abs_tol=1e-8)
                or sum(f["kind"] == "exit" for f in trades) != account["closed_trades"]):
            raise ValueError(f"期末对账失败 {account['id']}")
    return dict(symbol=SYMBOL, timeframe="1m", recipe_version=VERSION, profiles=PROFILES,
                start=start, end=end, bars=len(frame)-SEED, warmup_bars=SEED,
                data_hash=digest, initial_equity=INITIAL, commission_pct=FEE*100,
                accounts=accounts, points=points, fills=engine.fills,
                **supplement_metadata(frame, engine.fills),
                methodology=dict(step_minutes=1, plot_minutes=60, price="BTC/USDT spot",
                                 drawdown="minute close", final_positions_forced_closed=False))


def write(result, output=OUTPUT):
    raw = json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    output.parent.mkdir(exist_ok=True, parents=True)
    output.write_bytes(gzip.compress(raw.encode(), compresslevel=6, mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True, help="BTC/USDT spot minute parquet")
    parser.add_argument("--output", type=Path, default=OUTPUT)
    parser.add_argument("--expected-data-hash")
    args = parser.parse_args()
    columns = list(FIELDS)
    if "source" in pq.read_schema(args.input).names:
        columns.append("source")
    result = build(pd.read_parquet(args.input, columns=columns), args.expected_data_hash)
    write(result, args.output)
    print(result["bars"], result["data_hash"], args.output)


if __name__ == "__main__":
    main()
