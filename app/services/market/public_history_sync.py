"""Explicit local history imports. A named venue owns a separate series."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timezone
import re
import time

from app.domain.market.constants import timeframe_to_milliseconds
from app.domain.market.symbol_catalog import build_market_symbol_source, parse_market_symbol
from app.infra.market_data.public_history import DAY, MINUTE, INTERVALS, PERP, SPOT, PublicHistory
from app.infra.market_data.public_quotes import INSTRUMENTS, EST, dukascopy, histdata
from app.infra.persistence.market.kline_store import KlineStore
from app.services.market.history_ranges import collect_missing_ranges, merge_missing_ranges
from config import settings


def sources():
    return {"spot": list(SPOT), "perpetual": [PERP], "timeframes": list(INTERVALS),
            "bid_1m": {"histdata": list(INSTRUMENTS), "dukascopy": INSTRUMENTS},
            "auto": {"spot": list(SPOT), "perpetual": [PERP], "bid": ["histdata", "dukascopy"]}}


def historical_feed(symbol: str) -> str | None:
    """Only recognize exact storage keys. Do not change trading symbol resolution."""
    venue, _, pair = symbol.partition(":")
    if venue in SPOT and re.fullmatch(r"[A-Z0-9][A-Z0-9.]{0,38}/[A-Z0-9]{2,12}", pair):
        return venue
    if venue == "histdata" and pair in {f"bid:{k}" for k in INSTRUMENTS}:
        return venue
    if venue == "dukascopy" and pair in {f"bid:{k}" for k in INSTRUMENTS.values()}:
        return venue
    return None


def resolve(symbol, source, tf):
    symbol = symbol.strip().upper()
    if tf not in INTERVALS:
        raise ValueError(f"不支持的周期 {tf}")
    if symbol in INSTRUMENTS:
        if tf != "1m" or source not in {"auto", "histdata", "dukascopy"}:
            raise ValueError("黄金和纳指代理只支持 HistData 或 Dukascopy 的 1m 买价")
        if source == "dukascopy":
            return symbol, "dukascopy:bid:" + INSTRUMENTS[symbol], source
        return symbol, "histdata:bid:" + symbol, "histdata"
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9.]{0,38}/[A-Z0-9]{2,12}(:PERPETUAL)?", symbol):
        raise ValueError("请使用 BASE/QUOTE、BASE/QUOTE:PERPETUAL、XAUUSD 或 NSXUSD")
    if symbol.endswith(":PERPETUAL"):
        if source not in {"auto", PERP}:
            raise ValueError("永续合约只允许币安 USD-M 原合约")
        market = parse_market_symbol(symbol, default_exchange_id="binance")
        return symbol.split(":")[0], market.storage_symbol, PERP
    venue = "binance" if source == "auto" else source
    if venue not in SPOT:
        raise ValueError("现货必须选择公开现货来源")
    market = build_market_symbol_source(symbol, venue, default_exchange_id=settings.EXCHANGE_ID)
    return symbol, market.storage_symbol, venue


def _month_end(t, shift):
    dt = datetime.fromtimestamp((t-shift)/1000, timezone.utc)
    next_month = datetime(dt.year + (dt.month == 12), dt.month % 12 + 1, 1, tzinfo=timezone.utc)
    return int(next_month.timestamp()*1000)+shift


def _gaps(rows, start, end, tf):
    return collect_missing_ranges(cached_klines=list(rows.values()), timeframe=tf,
                                  start_ts=start, end_ts_exclusive=end)


def _active_window(symbol, ts):
    # Only look for additional bids inside the regular HistData trading week.
    dt = datetime.fromtimestamp((ts-EST)/1000, timezone.utc)
    minute = dt.hour * 60 + dt.minute
    close = 17*60 if symbol == "XAUUSD" else 16*60+15
    return ((dt.weekday() < 5 and minute < close) or
            (dt.weekday() not in (4, 5) and minute >= 18*60))


def align_bids(reference, other):
    """Infer the source clock from the same day's overlapping bid OHLC."""
    scores = []
    for shift in (0, 60*MINUTE):
        overlap = [(reference[r[0]+shift], r) for r in other if r[0]+shift in reference]
        matches = sum(all(abs(x-y) < 1e-6 for x, y in zip(a[1:5], b[1:5])) for a, b in overlap)
        if len(overlap) >= 60 and matches >= 0.995*len(overlap):
            scores.append(shift)
    return scores[0] if len(scores) == 1 else None


class PublicHistorySync:
    def __init__(self, database, *, client=None):
        self.store = KlineStore(database_runtime=database)
        self.client = client or PublicHistory()

    def close(self):
        self.client.close()

    def sync(self, symbol, start, end, *, source="auto", timeframe="1m", apply=False):
        pair, target, primary = resolve(symbol, source, timeframe)
        step = timeframe_to_milliseconds(timeframe)
        first = (int(start.timestamp()*1000)+step-1)//step*step
        last = int(min(end.timestamp(), time.time())*1000)//step*step
        if first >= last:
            raise ValueError("时间范围内没有已收盘的完整 K 线")
        quotes = pair in INSTRUMENTS
        totals, missing, warnings = Counter(), [], []
        cached_count = saved = 0
        failed = False
        left = first
        while left < last:
            right = min(last, _month_end(left, EST if primary == "histdata" else 0))
            cached = self.store.get_range(target, timeframe, left, right-1)
            known = {r[0]: r for r in cached}
            cached_count += len(known)
            batches = defaultdict(list)

            def add(venue, rows, offset=0):
                for r in rows:
                    t = r[0]+offset
                    if left <= t < right and t not in known:
                        known[t] = [t, *r[1:]]
                        batches[venue, offset].append(known[t])

            try:
                if _gaps(known, left, right, timeframe):
                    if quotes:
                        self._quotes(pair, primary, source, left, right, known, add, warnings)
                    else:
                        self._crypto(pair, target, primary, source, timeframe, left, right, known, add, warnings)
            except Exception as exc:
                failed = True
                warnings.append({"source": primary, "start": left, "end": right, "error": str(exc)})
            for (venue, shift), rows in batches.items():
                totals[venue] += len(rows)
                if apply:
                    provenance = dict(source=venue, instrument=INSTRUMENTS[pair] if venue == "dukascopy" else pair,
                                      target=target, market="bid" if quotes else "usdm" if primary == PERP else "spot",
                                      time_offset_ms=shift, cross_venue_supplement=not quotes and venue != primary)
                    saved += self.store.archive_missing(target, timeframe, sorted(rows), provenance=provenance)
            if apply and batches:
                known = {r[0]: r for r in self.store.get_range(target, timeframe, left, right-1)}
            missing.extend(_gaps(known, left, right, timeframe))
            left = right
        gaps = merge_missing_ranges(missing)
        status = "complete"
        if failed:
            status = "partial"
        elif quotes:
            status = "observed" if cached_count or totals else "empty"
        elif gaps:
            status = "partial"
        return dict(symbol=symbol, storage_symbol=target, timeframe=timeframe, source=source,
                    status=status, start_ms=first, end_ms_exclusive=last, cached=cached_count,
                    candidates_by_source=dict(totals), saved=saved, warnings=warnings,
                    **({"unquoted_ranges": gaps} if quotes else {"missing_ranges": gaps}))

    def _crypto(self, pair, target, primary, mode, tf, a, b, known, add, warnings):
        step = timeframe_to_milliseconds(tf)
        for left, right in _gaps(known, a, b, tf):
            add(primary, self.client.crypto(primary, pair, tf, left, right))
        if mode != "auto" or primary != "binance":
            return
        # Do not extend Binance history into pre-listing or delisted periods.
        # Both edges must exist before another venue can bridge an interior hole.
        for left, right in _gaps(known, a, b, tf):
            edges = []
            for t in (left-step, right):
                if t in known:
                    edges.append(known[t])
                else:
                    rows = self.store.get_range(target, tf, t, t)
                    edges.extend(rows or self.client.crypto(primary, pair, tf, t, t+step))
            if len(edges) != 2:
                continue
            lo, hi = sorted([edges[0][4], edges[1][1]])
            for venue in SPOT[1:]:
                gaps = _gaps({t: r for t, r in known.items() if left <= t < right}, left, right, tf)
                if not gaps:
                    break
                try:
                    for start, end in gaps:
                        rows = self.client.crypto(venue, pair, tf, start, end)
                        accepted = [r for r in rows if lo*0.85 <= r[4] <= hi*1.15]
                        if len(accepted) != len(rows):
                            warnings.append(dict(source=venue, start=start, end=end, rejected=len(rows)-len(accepted)))
                        add(venue, accepted)
                except Exception as exc:
                    warnings.append(dict(source=venue, start=left, end=right, error=str(exc)))

    def _quotes(self, pair, primary, mode, a, b, known, add, warnings):
        if primary == "histdata":
            add(primary, histdata(self.client, pair, a, b))
            if mode != "auto":
                return
        days = set()
        for t in range(a, b, MINUTE):
            if t in known or (primary == "histdata" and not _active_window(pair, t)):
                continue
            days.add(t//DAY*DAY)
            if primary == "histdata":
                days.add((t-60*MINUTE)//DAY*DAY)
        reference = known.copy()
        for day in sorted(days):
            if datetime.fromtimestamp(day/1000, timezone.utc).weekday() == 5:
                continue
            try:
                rows = dukascopy(self.client, pair, day)
                if primary == "dukascopy":
                    add(primary, rows)
                    continue
                if not rows:
                    continue
                if day < a or day+DAY+60*MINUTE > b:
                    for r in self.store.get_range("histdata:bid:"+pair, "1m", day, day+DAY+60*MINUTE-1):
                        reference.setdefault(r[0], r)
                shift = align_bids(reference, rows)
                if shift is None:
                    warnings.append(dict(source="dukascopy", start=day, error="重叠买价不足或时间无法核实"))
                    continue
                add("dukascopy", [r for r in rows if _active_window(pair, r[0]+shift)], shift)
            except Exception as exc:
                if primary == "dukascopy":
                    raise
                warnings.append(dict(source="dukascopy", start=day, error=str(exc)))
