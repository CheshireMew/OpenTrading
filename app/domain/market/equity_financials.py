"""Latest comparable US-GAAP periods for tokenized equity screening."""
from __future__ import annotations

from datetime import date, timedelta
from math import isfinite

from app.domain.market.pine_data import FINANCIAL_FIELDS

DAY = timedelta(days=1)
FORMS = {"10-K", "10-Q", "10-K/A", "10-Q/A"}


def _ledger(facts, names, today, *, unit="USD", flow=False):
    # Use only reported units and distinguish a duration from a point in time.
    # Newer filings supersede comparatives, even if the concept changed.
    result = {}
    for name in reversed(names):
        for row in facts.get(name, {}).get("units", {}).get(unit, []):
            if row.get("form") not in FORMS or bool(row.get("start")) != flow:
                continue
            if not row.get("end") or not row.get("filed"):
                continue
            end = date.fromisoformat(row["end"])
            filed = date.fromisoformat(row["filed"])
            if not today - timedelta(days=1100) <= end <= filed < today:
                continue
            value = row.get("val")
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not isfinite(value):
                continue
            key = (date.fromisoformat(row["start"]), end) if flow else end
            if key not in result or filed >= result[key][0]:
                result[key] = (filed, value)
    return result


def _trailing(ledger, end):
    """Return (previous year-end instant, total), without prorating missing quarters."""
    periods = {key: row[1] for key, row in ledger.items()}
    for (start, finish), amount in periods.items():
        if finish == end and 350 <= (end - start).days + 1 <= 380:
            return start - DAY, amount
    # FY + YTD - comparable prior YTD, including issuers with a 52/53-week year.
    for (start, finish), amount in periods.items():
        if finish != end or not 70 <= (end - start).days + 1 <= 300:
            continue
        for (base, last), annual in periods.items():
            if last + DAY != start or not 350 <= (start - base).days <= 380:
                continue
            for (prior_start, prior_end), prior in periods.items():
                if prior_start == base and 350 <= (end - prior_end).days <= 380:
                    return prior_end, annual + amount - prior
    # Some companies report standalone quarters without the comparatives above.
    quarters = {b: (a, value) for (a, b), value in periods.items() if 70 <= (b - a).days + 1 <= 110}
    cursor, total = end, 0
    for _ in range(4):
        if cursor not in quarters:
            return None, None
        start, value = quarters[cursor]
        cursor = start - DAY
        total += value
    return (cursor, total) if 350 <= (end - cursor).days <= 380 else (None, None)


def _divide(value, divisor, factor=1):
    if value is None or divisor is None or divisor <= 0:
        return None
    return value * factor / divisor


def equity_financials(payload: dict, ticker: str, today: date) -> dict:
    """Amounts are USD. Period-end shares approximate the current share count."""
    facts = payload.get("facts", {})
    gaap = facts.get("us-gaap", {})
    assets = _ledger(gaap, ("Assets",), today)
    if not assets:
        return {"status": "unsupported"}
    end = max(assets)
    filed, total_assets = assets[end]
    dates = {"filed": filed.isoformat(), "period_end": end.isoformat()}
    if (today - end).days > 200:
        return {"status": "stale", **dates}

    def instant(name):
        return _ledger(gaap, (name,), today).get(end, (None, None))[1]

    def flow(key):
        return _trailing(_ledger(gaap, FINANCIAL_FIELDS[key], today, flow=True), end)

    equity = _ledger(gaap, ("StockholdersEquity",), today)
    book = equity.get(end, (None, None))[1]
    prior_end, income = flow("NET_INCOME")
    prior_book = equity.get(prior_end, (None, None))[1]
    average = (book + prior_book) / 2 if book and book > 0 and prior_book and prior_book > 0 else None
    sales_start, sales = flow("TOTAL_REVENUE")
    gross_start, gross = flow("GROSS_PROFIT")
    if gross is None:
        cost_start, cost = flow("COST_OF_GOODS")
        if sales is not None and cost is not None and sales_start == cost_start:
            gross_start, gross = sales_start, sales - cost
    shares = _ledger(gaap, ("CommonStockSharesOutstanding",), today, unit="shares").get(end, (None, None))[1]
    if not shares:
        # The cover page often reports a later date than the balance sheet.
        cover = _ledger(facts.get("dei", {}), ("EntityCommonStockSharesOutstanding",), today, unit="shares")
        shares = next((cover[day][1] for day in sorted(cover, reverse=True)
                       if end <= day <= filed and cover[day][0] == filed), None)
    # A single all-class count cannot price economically distinct Berkshire classes.
    if ticker in {"BRK.A", "BRK.B"}:
        shares = None
    return {
        "status": "ok", **dates,
        "earnings_per_share": _divide(income, shares),
        "book_per_share": _divide(book, shares),
        "roe": _divide(income, average, 100),
        "gross_margin": _divide(gross, sales, 100) if gross_start == sales_start else None,
        "liabilities_pct": _divide(instant("Liabilities"), total_assets, 100),
        "current_ratio": _divide(instant("AssetsCurrent"), instant("LiabilitiesCurrent")),
    }
