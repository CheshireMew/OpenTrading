"""Durable hourly derivatives history shared by API reads and the background owner."""
from __future__ import annotations

import asyncio
import hashlib
import time
from datetime import datetime, timedelta, timezone

from app.domain.market.derivatives import HOUR, number
from app.domain.market.derivatives_archive import SERIES, METRIC_IDS, archive_path, parse_archive
from app.infra.executor import run_database
from app.infra.market_data.binance_derivatives_archive import BinanceDerivativesArchive
from app.services.market.binance_market_normalizers import (
    normalize_kline_response, normalize_open_interest_stats, normalize_ratio_series,
    normalize_taker_volume, normalize_basis,
)

DAY = 24 * HOUR
REGISTRY = "__DERIVATIVES__"
ENDPOINTS = {
    "spot": "/api/v3/klines", "perp": "/fapi/v1/klines", "premium": "/fapi/v1/premiumIndexKlines",
    "index": "/fapi/v1/indexPriceKlines", "funding": "/fapi/v1/fundingRate",
    "oi": "/futures/data/openInterestHist", "global_ratio": "/futures/data/globalLongShortAccountRatio",
    "top_accounts": "/futures/data/topLongShortAccountRatio", "top_positions": "/futures/data/topLongShortPositionRatio",
    "taker_ratio": "/futures/data/takerlongshortRatio", "basis": "/futures/data/basis",
}


def scope(id, symbol):
    market, series, period, _ = SERIES[id]
    return {"market": market, "series": series, "period": period, "symbol": symbol,
            **({"contract_type": "PERPETUAL"} if id == "basis" else {})}


def row_range(id, start, end):
    if id == "funding":
        return start - 8 * HOUR, end
    if id == "taker_ratio":
        return start - HOUR, end - HOUR
    return (start - HOUR, end - 1) if SERIES[id][3] == "open_time" else (start, end)


def present_hours(id, rows):
    field = {"spot": "taker_buy_quote_volume", "perp": "taker_buy_quote_volume", "premium": "close", "index": "close",
             "oi": "sum_open_interest", "global_ratio": "long_short_ratio", "top_accounts": "long_short_ratio",
             "top_positions": "long_short_ratio", "taker_ratio": "buy_sell_ratio", "basis": "basis_rate"}[id]
    return {int(row[SERIES[id][3]]) for row in rows if number(row.get(SERIES[id][3])) is not None and number(row.get(field)) is not None}


def complete(id, rows, start, end):
    if id == "funding":
        return any(end - 8 * HOUR <= (number(row.get("timestamp")) or 0) <= end and number(row.get("rate")) is not None for row in rows)
    left, right = row_range(id, start, end)
    present = present_hours(id, rows)
    return all(at in present for at in range(left, right + 1, HOUR))


def covered_settlements(rows, start, end):
    # Never assume a fixed settlement interval or extrapolate a lone reading.
    if not rows or rows[0]["timestamp"] > start:
        return False
    for previous, current in zip(rows, rows[1:]):
        if current["timestamp"] - previous["timestamp"] != (current.get("interval_hours") or 0) * HOUR:
            return False
    last = rows[-1]
    return last["timestamp"] <= end < last["timestamp"] + (last.get("interval_hours") or 0) * HOUR


def missing_windows(id, rows, start, end):
    left, right = row_range(id, start, end)
    if id == "funding":
        # Settlement intervals can change. Revalidate the bounded event window
        # when the complete sequence cannot be established from local evidence.
        if not covered_settlements(rows, start, end):
            yield left, right
        return
    present = present_hours(id, rows)
    first = None
    for stamp in range(left, right + 1, HOUR):
        if stamp in present:
            if first is not None:
                yield first, stamp - 1
                first = None
        elif first is None:
            first = stamp
    if first is not None:
        yield first, right


class BinanceDerivativesHistory:
    def __init__(self, binance, archive=None):
        self.binance = binance
        self.store = getattr(getattr(binance, "usdm", None), "research_store", None)
        self.archive = archive or BinanceDerivativesArchive()
        self.semaphore = asyncio.Semaphore(3)
        self.archive_lock = asyncio.Lock()

    async def read(self, symbol, start, end):
        def load():
            raw = {id: self.store.list_items(**scope(id, symbol), start_time=row_range(id, start, end)[0],
                       end_time=row_range(id, start, end)[1], limit=1000) for id in SERIES}
            supplement = getattr(self.store, "supplement_derivatives", None)
            if supplement:
                supplement(symbol, start, end, raw)
            return raw
        return await run_database(load)

    async def live(self, symbol, start, end, cached=None):
        lower = int(time.time() * 1000) // HOUR * HOUR - 29 * DAY
        start = max(start, lower)
        if start > end:
            return
        async def source(id, left, right):
            market, series, period, stamp = SERIES[id]
            service = self.binance.spot if market == "spot" else self.binance.usdm
            params = {"symbol": symbol, "startTime": left, "endTime": right, "limit": 1000}
            if id in {"spot", "perp", "premium", "index"}:
                params["interval"] = "1h"
                if id == "index":
                    params["pair"] = params.pop("symbol")
                def normalizer(market, payload):
                    return normalize_kline_response(market, symbol, "1h", payload)
            elif id == "funding":
                def normalizer(market, payload):
                    if not isinstance(payload, list):
                        raise ValueError("Invalid funding history")
                    return {"items": [{"timestamp": int(row["fundingTime"]), "rate": float(row["fundingRate"])} for row in payload]}
            else:
                params.update(period="1h", limit=500)
                normalizer = normalize_open_interest_stats if id == "oi" else normalize_taker_volume if id == "taker_ratio" else normalize_basis if id == "basis" else normalize_ratio_series
                if id == "basis":
                    params["pair"] = params.pop("symbol")
                    params["contractType"] = "PERPETUAL"
            try:
                async with self.semaphore:
                    await service.research_series.load(endpoint=ENDPOINTS[id], params=params, normalizer=normalizer,
                        series=series, symbol=symbol, period=period, limit=params["limit"], start_time=left, end_time=right,
                        timestamp_key=stamp, contract_type="PERPETUAL" if id == "basis" else "", ttl=60)
                return True
            except asyncio.CancelledError:
                raise
            except Exception:
                return False
        calls = []
        for id in SERIES:
            for left, right in missing_windows(id, (cached or {}).get(id, []), start, end):
                if id in {"spot", "perp", "premium", "index", "funding"}:
                    calls.append(source(id, left, right))
                else:
                    calls.extend(source(id, at, min(at + 399 * HOUR, right)) for at in range(left, right + 1, 400 * HOUR))
        return await asyncio.gather(*calls)

    async def _file(self, symbol, dataset, date, monthly, known):
        path = archive_path(dataset, symbol, date, monthly=monthly)
        key = hashlib.sha256(path.encode()).hexdigest()
        previous = known.get(key)
        now = int(time.time() * 1000)
        if previous and (previous.get("state") == "ok" or now - previous.get("checked_at", 0) < DAY):
            return previous.get("state") == "ok"
        result = await self.archive.read(path)
        marker = {"key": key, "path": path, "timestamp": int(date.timestamp() * 1000), "checked_at": now,
                  "state": "ok" if result else "missing"}
        decoded = parse_archive(dataset, symbol, result[0]) if result else {}
        if result:
            marker["sha256"] = result[1]
        def save():
            for id, rows in decoded.items():
                # Save selected hourly source observations, not an estimate from
                # nearby 5-minute samples. Empty early ratio fields stay null.
                stamp = SERIES[id][3]
                if rows:
                    existing = self.store.list_items(**scope(id, symbol), start_time=min(row[stamp] for row in rows),
                                                     end_time=max(row[stamp] for row in rows))
                    previous = {row[stamp]: row for row in existing}
                    rows = [{**previous.get(row[stamp], {}), **{key: value for key, value in row.items()
                             if value is not None or previous.get(row[stamp], {}).get(key) is None}} for row in rows]
                self.store.save_items(**scope(id, symbol), items=rows, timestamp_key=stamp)
            self.store.save_items(market="usdm", series="derivatives_archive_files", symbol=symbol,
                                  items=[marker], item_key_key="key")
        await run_database(save)
        known[key] = marker
        return result is not None

    async def archives(self, symbol, start, end, raw):
        # A file is shared by all windows and all metric series it contains.
        # Serialize this short acquisition phase to avoid duplicate imports.
        async with self.archive_lock:
            now = int(time.time() * 1000)
            first = datetime.fromtimestamp((start - HOUR) / 1000, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
            last = datetime.fromtimestamp(end / 1000, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
            manifest = await run_database(lambda: self.store.list_items(market="usdm", series="derivatives_archive_files", symbol=symbol,
                start_time=int(first.replace(day=1).timestamp() * 1000), end_time=end, limit=1000))
            known = {row["key"]: row for row in manifest}
            jobs = []
            date = first
            months = {}
            while date <= last:
                day_start = int(date.timestamp() * 1000)
                a, b = max(start, day_start), min(end, day_start + DAY - HOUR)
                if a <= b and day_start + DAY < now:
                    if any(not complete(id, raw.get(id, []), a, b) for id in METRIC_IDS):
                        jobs.append(("metrics", date, False))
                    for id in ("spot", "perp", "premium", "index", "funding"):
                        if not complete(id, raw.get(id, []), a, b):
                            months.setdefault((id, date.year, date.month), []).append(date)
                date += timedelta(days=1)
            async def safe_file(dataset, date, monthly):
                try:
                    return await self._file(symbol, dataset, date, monthly, known)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    return False
            async def month(id, year, month, days):
                date = datetime(year, month, 1, tzinfo=timezone.utc)
                following = (date.replace(day=28) + timedelta(days=4)).replace(day=1)
                if int(following.timestamp() * 1000) + 7 * DAY < now:
                    if await safe_file(id, date, True):
                        return
                # Recent or unpublished monthly files fall back to small days.
                for date in days:
                    await safe_file(id, date, False)
            await asyncio.gather(*(safe_file(*job) for job in jobs),
                                 *(month(*key, days) for key, days in months.items()))

    async def load(self, symbol, start, end, *, refresh=True):
        raw = await self.read(symbol, start, end)
        if refresh and await self.live(symbol, start, end, raw):
            raw = await self.read(symbol, start, end)
        if any(not complete(id, raw[id], start, end) for id in SERIES if id != "basis"):
            await self.archives(symbol, start, end, raw)
            raw = await self.read(symbol, start, end)
        return raw

    async def watches(self):
        return await run_database(lambda: self.store.list_items(market="usdm", series="derivatives_watch", symbol=REGISTRY))

    async def track(self, symbol, base, quote):
        existing = await self.watches()
        if not any(row["pair"] == symbol for row in existing):
            row = {"pair": symbol, "base": base, "quote": quote, "timestamp": int(time.time() * 1000)}
            await run_database(lambda: self.store.save_items(market="usdm", series="derivatives_watch", symbol=REGISTRY,
                                                           items=[row], item_key_key="pair"))

    async def collection(self, symbol):
        watches = await self.watches()
        rows = await run_database(lambda: self.store.list_items(market="usdm", series="derivatives_collection", symbol=symbol, limit=1))
        return {"enabled": any(row["pair"] == symbol for row in watches), **(rows[-1] if rows else {})}

    async def close(self):
        await self.archive.close()
