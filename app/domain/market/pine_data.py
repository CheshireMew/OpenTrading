"""Point-in-time projections from public filings and economic vintages."""

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import math
from zoneinfo import ZoneInfo

# Direct XBRL concepts, in preference order. No vendor-specific adjusted metrics
# are substituted for GAAP figures. Values retain the SEC's reported unit.
FINANCIAL_FIELDS = {
    "TOTAL_REVENUE": (
        "Revenues",
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ),
    "NET_INCOME": ("NetIncomeLoss", "ProfitLoss"),
    "OPER_INCOME": ("OperatingIncomeLoss",),
    "GROSS_PROFIT": ("GrossProfit",),
    "COST_OF_GOODS": ("CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"),
    "TOTAL_OPER_EXPENSE": ("__TotalOperatingExpense",),
    "OPERATING_EXPENSES": ("OperatingExpenses",),
    "RESEARCH_AND_DEV": ("ResearchAndDevelopmentExpense",),
    "SELL_GEN_ADMIN_EXP_OTHER": ("SellingGeneralAndAdministrativeExpense",),
    "INCOME_TAX": ("IncomeTaxExpenseBenefit",),
    "EARNINGS_PER_SHARE_BASIC": ("EarningsPerShareBasic",),
    "EARNINGS_PER_SHARE_DILUTED": ("EarningsPerShareDiluted",),
    "EARNINGS_PER_SHARE": ("EarningsPerShareDiluted",),
    "TOTAL_ASSETS": ("Assets",),
    "TOTAL_LIABILITIES": ("Liabilities",),
    "TOTAL_EQUITY": ("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "StockholdersEquity"),
    "TOTAL_CURRENT_ASSETS": ("AssetsCurrent",),
    "TOTAL_CURRENT_LIABILITIES": ("LiabilitiesCurrent",),
    "CASH_N_EQUIVALENTS": ("CashAndCashEquivalentsAtCarryingValue",),
    "TOTAL_SHARES_OUTSTANDING": ("CommonStockSharesOutstanding",),
    "CASH_F_OPERATING_ACTIVITIES": ("NetCashProvidedByUsedInOperatingActivities",),
    "CASH_F_INVESTING_ACTIVITIES": ("NetCashProvidedByUsedInInvestingActivities",),
    "CASH_F_FINANCING_ACTIVITIES": ("NetCashProvidedByUsedInFinancingActivities",),
    "CAPITAL_EXPENDITURES": ("PaymentsToAcquirePropertyPlantAndEquipment",),
}
INSTANT_FIELDS = frozenset(
    key for key in FINANCIAL_FIELDS if key.startswith("TOTAL_") and key not in {"TOTAL_REVENUE", "TOTAL_OPER_EXPENSE"}
) | {"CASH_N_EQUIVALENTS"}
# Precisely identified series. CPI is the unadjusted CPI index; UR is the
# seasonally adjusted unemployment rate. Their source metadata travels with data.
ECONOMIC_FIELDS = {
    ("US", "UR"): ("UNRATE", "percent"),
    ("US", "GDPQQ"): ("A191RL1Q225SBEA", "percent, annualized"),
    ("US", "CPI"): ("CPIAUCNS", "index 1982-1984=100, not seasonally adjusted"),
    ("US", "PCEPI"): ("PCEPI", "index 2017=100, seasonally adjusted"),
    ("US", "CPCEPI"): ("PCEPILFE", "index 2017=100, seasonally adjusted"),
}


def day_after(value):
    return int(
        datetime.combine(date.fromisoformat(value) + timedelta(days=1), datetime.min.time(), timezone.utc).timestamp()
        * 1000
    )


def validate_financial_request(field, period):
    if field not in FINANCIAL_FIELDS:
        raise ValueError(f"尚未映射财务指标 {field}；不使用名称相近但口径不同的数据替代")
    if period not in {"FQ", "FH", "FY", "TTM"}:
        raise ValueError("财报期间应为 FQ、FH、FY 或 TTM")
    if field in INSTANT_FIELDS and period == "TTM":
        raise ValueError(f"{field} 是时点数据，请使用 FQ、FH 或 FY")


def financial_points(payload, field, period):
    validate_financial_request(field, period)
    instant = field in INSTANT_FIELDS
    events, units = defaultdict(list), set()
    facts = payload.get("facts", {}).get("us-gaap", {})
    if field == "TOTAL_OPER_EXPENSE":
        # TradingView's total includes COGS. The SEC OperatingExpenses concept
        # alone does not, so derive the exact revenue - operating-income identity
        # from matching periods and reporting units, as each filing arrives.
        events_by_day = defaultdict(list)
        for side, component in enumerate(("TOTAL_REVENUE", "OPER_INCOME")):
            for priority, name in enumerate(FINANCIAL_FIELDS[component]):
                for unit, rows in facts.get(name, {}).get("units", {}).items():
                    for row in rows:
                        if row.get("filed") and row.get("start") and row.get("end"):
                            events_by_day[row["filed"]].append((side, priority, unit, row))
        books = [{}, {}]
        synthetic = defaultdict(list)
        for filed, rows in sorted(events_by_day.items()):
            touched = set()
            for side, _, unit, row in sorted(rows, key=lambda item: -item[1]):
                key = (unit, row["start"], row["end"])
                books[side][key] = row
                touched.add(key)
            for key in sorted(touched):
                if key in books[0] and key in books[1]:
                    a, b = books[0][key], books[1][key]
                    synthetic[key[0]].append({**a, "filed": filed, "val": a["val"] - b["val"]})
        facts = {**facts, "__TotalOperatingExpense": {"units": dict(synthetic)}}
    for priority, name in enumerate(FINANCIAL_FIELDS[field]):
        for unit, rows in facts.get(name, {}).get("units", {}).items():
            for row in rows:
                if row.get("form") not in {"10-K", "10-Q", "10-K/A", "10-Q/A", "20-F", "20-F/A", "6-K"}:
                    continue
                value = row.get("val")
                if (
                    not isinstance(value, (int, float))
                    or not math.isfinite(value)
                    or not row.get("filed")
                    or not row.get("end")
                ):
                    continue
                if not instant and not row.get("start"):
                    continue
                if instant and period == "FY" and row["form"] not in {"10-K", "10-K/A", "20-F", "20-F/A"}:
                    continue
                units.add(unit)
                events[row["filed"]].append((priority, row))
    if len(units) > 1:
        raise RuntimeError("SEC 财报存在多种报告单位，不能合并成同一序列")
    unit = next(iter(units), "")
    ledger, points = {}, []
    for filed, rows in sorted(events.items()):
        for _, row in sorted(rows, key=lambda item: -item[0]):
            ledger[(row.get("start", ""), row["end"])] = row
        if instant:
            value = max(ledger.values(), key=lambda row: row["end"])["val"]
        else:
            candidates = {}

            def duration(row):
                return (date.fromisoformat(row["end"]) - date.fromisoformat(row["start"])).days + 1

            target = {"FQ": (70, 110), "FH": (160, 205), "FY": (340, 385), "TTM": (70, 110)}[period]
            for (start, end), row in ledger.items():
                if target[0] <= duration(row) <= target[1]:
                    candidates[(start, end)] = row["val"]
            # US quarterly cash-flow reports are often cumulative YTD. Derive a
            # quarter only from adjacent disclosures with the same fiscal start.
            if period in {"FQ", "TTM"} and not field.startswith("EARNINGS_PER_SHARE"):
                cumulative = defaultdict(list)
                for (start, end), row in ledger.items():
                    cumulative[start].append((end, row))
                for start, group in cumulative.items():
                    for end, row in group:
                        for prior_end, previous in group:
                            days = (date.fromisoformat(end) - date.fromisoformat(prior_end)).days
                            next_start = (date.fromisoformat(prior_end) + timedelta(days=1)).isoformat()
                            if 70 <= days <= 110:
                                candidates.setdefault((next_start, end), row["val"] - previous["val"])
            if not candidates:
                annual = [row for row in ledger.values() if 340 <= duration(row) <= 385]
                if period == "TTM" and annual:
                    points.append({"time": day_after(filed), "value": max(annual, key=lambda row: row["end"])["val"]})
                else:
                    points.append({"time": day_after(filed), "value": None})
                continue
            if period == "TTM":
                # Use four non-overlapping, contiguous quarters; prefer the
                # latest period end. Missing quarters are never filled with 0.
                by_end = {end: (start, value) for (start, end), value in sorted(candidates.items())}
                end = max(by_end)
                values = []
                annual = [row for row in ledger.values() if 340 <= duration(row) <= 385]
                latest_annual = max(annual, key=lambda row: row["end"], default=None)
                if latest_annual and latest_annual["end"] >= end:
                    points.append({"time": day_after(filed), "value": latest_annual["val"]})
                    continue
                for _ in range(4):
                    if end not in by_end:
                        break
                    start, value = by_end[end]
                    values.append(value)
                    end = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
                if len(values) != 4:
                    points.append({"time": day_after(filed), "value": None})
                    continue
                value = sum(values)
            else:
                (start, end), value = max(candidates.items(), key=lambda item: item[0][1])
                # A new annual disclosure may not contain its standalone Q4
                # EPS. Cumulative per-share ratios cannot be subtracted, and
                # the old Q3 value must not masquerade as the new quarter.
                if max(row["end"] for row in ledger.values()) > end:
                    value = None
        points.append({"time": day_after(filed), "value": value})
    return points, unit


def economic_points(payload):
    events = defaultdict(list)
    for row in payload.get("observations", []):
        value = None if row.get("value") in {None, ".", ""} else float(row["value"])
        if value is not None and not math.isfinite(value):
            raise RuntimeError("FRED 包含无效数值")
        events[row["realtime_start"]].append((row["date"], value))
    ledger, points = {}, []
    for vintage, rows in sorted(events.items()):
        for observed, value in rows:
            if observed <= vintage:
                if value is None:
                    ledger.pop(observed, None)
                else:
                    ledger[observed] = value
        points.append({"time": day_after(vintage), "value": ledger[max(ledger)] if ledger else None})
    return points


def corporate_points(payload, kind, field):
    field = field.removeprefix(kind + "_")
    if kind == "dividends" and field != "gross":
        raise ValueError("分红来源仅提供 gross；缺少实际税费资料，不能推算 net")
    if kind == "splits" and field not in {"numerator", "denominator"}:
        raise ValueError("拆股字段应为 numerator 或 denominator")
    result = payload["chart"]["result"][0]
    zone = ZoneInfo(result["meta"]["exchangeTimezoneName"])
    points = []
    for event in result.get("events", {}).get(kind, {}).values():
        stamp = int(event["date"]) * 1000
        value = float(event["amount"] if kind == "dividends" else event[field])
        if not math.isfinite(value) or value < 0 or kind == "splits" and value == 0:
            raise RuntimeError("公司行动数据包含无效金额或比例")
        session = datetime.fromtimestamp(stamp / 1000, zone).date()
        session_time = int(datetime.combine(session, datetime.min.time(), timezone.utc).timestamp() * 1000)
        points.append({"time": stamp, "session_time": session_time, "value": value})
    points.sort(key=lambda point: point["time"])
    if any(a["time"] == b["time"] for a, b in zip(points, points[1:])):
        raise RuntimeError("公司行动数据存在重复的生效时间")
    return points, result["meta"].get("currency", "") if kind == "dividends" else ""


def earnings_points(payload, field):
    field = field.removeprefix("earnings_")
    if field not in {"actual", "estimate"}:
        raise ValueError("盈利公告仅提供 actual 与 estimate；来源不提供 standardized，不使用其它 EPS 替代")
    points = {}
    for row in payload["observations"]:
        stamp = datetime.fromisoformat(row["date"])
        if stamp.tzinfo is None:
            raise RuntimeError("盈利公告缺少源时区")
        # Yahoo's calendar rounds timestamps to the hour, and cannot prove the
        # actual publication minute. Wait until the next local midnight.
        zone = ZoneInfo(row["timezone"]) if row.get("timezone") else stamp.tzinfo
        effective = datetime.combine(stamp.astimezone(zone).date() + timedelta(days=1), datetime.min.time(), zone)
        time = int(effective.timestamp() * 1000)
        value = row[field]
        if value is not None and not math.isfinite(value):
            raise RuntimeError("盈利公告 EPS 无效")
        point = {"time": time, "value": value}
        if time in points and points[time] != point:
            raise RuntimeError("同一公告日有互相冲突的 EPS")
        points[time] = point
    return [points[time] for time in sorted(points)]
