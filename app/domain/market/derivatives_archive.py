"""Binance Vision file identities and CSV decoding, independent of transport."""
from __future__ import annotations

import csv
import io
from datetime import datetime, timezone

from app.domain.market.derivatives import HOUR, number

# id -> market, persisted series, period, timestamp field
SERIES = {
    "spot": ("spot", "klines", "1h", "open_time"),
    "perp": ("usdm", "klines", "1h", "open_time"),
    "oi": ("usdm", "open_interest_stats", "1h", "timestamp"),
    "premium": ("usdm", "premium_index_klines", "1h", "open_time"),
    "index": ("usdm", "index_price_klines", "1h", "open_time"),
    "funding": ("usdm", "funding_settlements", "", "timestamp"),
    "global_ratio": ("usdm", "global_long_short_account_ratio", "1h", "timestamp"),
    "top_accounts": ("usdm", "top_trader_account_ratio", "1h", "timestamp"),
    "top_positions": ("usdm", "top_trader_position_ratio", "1h", "timestamp"),
    "taker_ratio": ("usdm", "taker_long_short_ratio", "1h", "timestamp"),
    "basis": ("usdm", "basis", "1h", "timestamp"),
}
ARCHIVE_DATASETS = {"spot": "klines", "perp": "klines", "premium": "premiumIndexKlines", "index": "indexPriceKlines", "funding": "fundingRate"}
METRIC_IDS = ("oi", "global_ratio", "top_accounts", "top_positions")


def archive_path(dataset, symbol, stamp, *, monthly=True):
    root = "spot" if dataset == "spot" else "futures/um"
    kind = "monthly" if monthly else "daily"
    date = stamp.strftime("%Y-%m" if monthly else "%Y-%m-%d")
    if dataset == "metrics":
        return f"data/futures/um/daily/metrics/{symbol}/{symbol}-metrics-{date}.zip"
    source = ARCHIVE_DATASETS[dataset]
    if dataset == "funding":
        return f"data/{root}/{kind}/{source}/{symbol}/{symbol}-{source}-{date}.zip"
    return f"data/{root}/{kind}/{source}/{symbol}/1h/{symbol}-1h-{date}.zip"


def parse_archive(dataset, symbol, text):
    rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        raise ValueError("Empty Binance archive")
    if dataset == "metrics":
        required = {"create_time", "symbol", "sum_open_interest", "sum_open_interest_value"}
        if not required.issubset(rows[0]):
            raise ValueError("Invalid metrics archive header")
        output = {key: [] for key in METRIC_IDS}
        for row in csv.DictReader(io.StringIO(text)):
            if row["symbol"] != symbol:
                raise ValueError("Archive symbol mismatch")
            at = int(datetime.fromisoformat(row["create_time"]).replace(tzinfo=timezone.utc).timestamp() * 1000)
            if at % HOUR:
                continue
            output["oi"].append({"timestamp": at, "symbol": symbol,
                "sum_open_interest": number(row["sum_open_interest"]), "sum_open_interest_value": number(row["sum_open_interest_value"])})
            for key, field in (("global_ratio", "count_long_short_ratio"), ("top_accounts", "count_toptrader_long_short_ratio"),
                               ("top_positions", "sum_toptrader_long_short_ratio")):
                output[key].append({"timestamp": at, "symbol": symbol,
                    "long_short_ratio": number(row.get(field))})
        return output
    if dataset == "funding":
        if not {"calc_time", "last_funding_rate"}.issubset(rows[0]):
            raise ValueError("Invalid funding archive header")
        output = []
        for row in csv.DictReader(io.StringIO(text)):
            at, rate = number(row["calc_time"]), number(row["last_funding_rate"])
            if at is None or rate is None:
                raise ValueError("Invalid funding archive value")
            output.append({"timestamp": int(at), "rate": rate, "interval_hours": number(row.get("funding_interval_hours"))})
        return {"funding": output}
    if number(rows[0][0]) is None:
        rows = rows[1:]
    output = []
    for row in rows:
        if len(row) < 11:
            raise ValueError("Incomplete kline archive row")
        at, close_time = int(row[0]), int(row[6])
        # Spot archive timestamps switched to microseconds in January 2025.
        if at > 100_000_000_000_000:
            at, close_time = at // 1000, close_time // 1000
        if at % HOUR or close_time != at + HOUR - 1:
            raise ValueError("Archive candle interval mismatch")
        values = [number(row[i]) for i in (1, 2, 3, 4, 5, 7, 9, 10)]
        if any(value is None for value in values):
            raise ValueError("Invalid archive candle value")
        output.append(dict(zip(("open", "high", "low", "close", "volume", "quote_volume", "taker_buy_base_volume", "taker_buy_quote_volume"), values),
                           open_time=at, close_time=close_time, trade_count=int(row[8])))
    return {dataset: output}
