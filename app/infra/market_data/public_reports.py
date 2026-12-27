"""Public reports with source dates, not assumed trading-signal timestamps."""

import csv
from datetime import date, timedelta
import io
import json
import math
import re
from urllib.request import Request
import zipfile

from app.infra.structured_data import loads_json
from .http import DEFAULT_USER_AGENT, HttpPolicy, HttpTransport, read_request


_TFF = "https://publicreporting.cftc.gov/resource/gpe5-46if.json"
_TFF_GROUPS = {
    "dealer": ("dealer", "_all"),
    "assetManager": ("asset_mgr", ""),
    "leveragedMoney": ("lev_money", ""),
    "otherReportable": ("other_rept", ""),
    "nonreportable": ("nonrept", "_all"),
}


def cot(client: HttpTransport, symbol: str, start: date, stop: date):
    code = {"BTC": "133741", "ETH": "146021"}.get(symbol, symbol)
    if not re.fullmatch("[A-Z0-9]{6}", code):
        raise ValueError("请输入 BTC、ETH 或 6 位 CFTC 合约市场代码")
    field = "report_date_as_yyyy_mm_dd"
    columns = ["cftc_contract_market_code", "market_and_exchange_names", field, "open_interest_all"]
    columns.extend(
        f"{prefix}_positions_{side}{suffix}" for prefix, suffix in _TFF_GROUPS.values() for side in ("long", "short")
    )
    params = {
        "cftc_contract_market_code": code,
        "$select": ",".join(columns),
        "$where": f"{field} >= '{start}T00:00:00' AND {field} < '{stop}T00:00:00'",
        "$order": field,
        "$limit": "5000",
    }
    reports = client.get_json(_TFF, params, {})
    if not isinstance(reports, list) or len(reports) >= 5000:
        raise RuntimeError("CFTC 返回格式异常或达到查询上限，请缩小范围")
    rows = []
    for record in reports:
        day = date.fromisoformat(record[field][:10])
        if record["cftc_contract_market_code"] != code or not start <= day < stop:
            raise RuntimeError("CFTC 合约或日期不匹配")
        if rows and day.isoformat() <= rows[-1]["reportDate"]:
            raise RuntimeError("CFTC 持仓日期重复或乱序")
        row = dict(
            reportDate=day.isoformat(),
            market=record["market_and_exchange_names"],
            openInterest=int(record["open_interest_all"]),
        )
        for label, (prefix, suffix) in _TFF_GROUPS.items():
            row[label] = {side: int(record[f"{prefix}_positions_{side}{suffix}"]) for side in ("long", "short")}
        rows.append(row)
    return (
        _TFF,
        dict(
            contractCode=code,
            report="TFF Futures Only",
            unit="contracts",
            dateField="reportDate",
            publicationDateIncluded=False,
        ),
        rows,
    )


_FINRA = {
    "volume": ("regShoDaily", "securitiesInformationProcessorSymbolIdentifier", "tradeReportDate"),
    "interest": ("consolidatedShortInterest", "symbolCode", "settlementDate"),
    "ats": ("weeklySummary", "issueSymbolIdentifier", "weekStartDate"),
    "otc": ("weeklySummary", "issueSymbolIdentifier", "weekStartDate"),
}


def finra(symbol: str, dataset: str, start: date, stop: date, policy: HttpPolicy):
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9.\-]{0,19}", symbol):
        raise ValueError("请输入 FINRA 股票代码，例如 AAPL")
    name, ticker, field = _FINRA[dataset]
    url = "https://api.finra.org/data/group/otcMarket/name/" + name
    conditions = {ticker: symbol}
    if name == "weeklySummary":
        # Exclude the firm-by-firm breakdown, which duplicates the security totals.
        conditions["summaryTypeCode"] = dataset.upper() + "_W_SMBL"
    query = {
        "compareFilters": [dict(compareType="EQUAL", fieldName=k, fieldValue=v) for k, v in conditions.items()],
        "dateRangeFilters": [
            dict(fieldName=field, startDate=start.isoformat(), endDate=(stop - timedelta(days=1)).isoformat())
        ],
        "limit": 5000,
    }
    headers = {"Accept": "application/json", "Content-Type": "application/json", "User-Agent": DEFAULT_USER_AGENT}
    request = Request(url, data=json.dumps(query).encode(), headers=headers, method="POST")
    # FINRA returns HTTP 204 without a JSON document for an empty date range.
    raw = read_request(request, policy=policy)
    rows = loads_json(raw, source=url) if raw else []
    if not isinstance(rows, list) or len(rows) >= query["limit"]:
        raise RuntimeError("FINRA 返回格式异常或达到查询上限，请缩小范围")
    for row in rows:
        if any(row[k] != v for k, v in conditions.items()) or not start <= date.fromisoformat(row[field]) < stop:
            raise RuntimeError("FINRA 返回的股票、分类或日期与请求不符")
    rows.sort(key=lambda r: (r[field], r.get("reportingFacilityCode", "")))
    meta = dict(dateField=field, report=name, publicationDateIncluded=name == "weeklySummary")
    if dataset == "volume":
        meta["groupedBy"] = "reportingFacilityCode"
    if name != "consolidatedShortInterest":
        meta["rollingMonths"] = 12
    return url, meta, rows


_FACTORS = {
    "ff3": ("F-F_Research_Data_Factors", ["Mkt-RF", "SMB", "HML", "RF"]),
    "ff5": ("F-F_Research_Data_5_Factors_2x3", ["Mkt-RF", "SMB", "HML", "RMW", "CMA", "RF"]),
    "mom": ("F-F_Momentum_Factor", ["Mom"]),
}


def factors(client: HttpTransport, model: str, tf: str, start: date, stop: date):
    filename, columns = _FACTORS[model]
    if tf == "1d":
        filename += "_daily"
    url = f"https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/{filename}_CSV.zip"
    raw = client.get_bytes(url, max_response_bytes=2 * 1024**2)
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        entries = z.infolist()
        if len(entries) != 1 or entries[0].file_size > 4 * 1024**2:
            raise RuntimeError("Fama-French 压缩包格式异常")
        text = z.read(entries[0]).decode("utf-8-sig")
    reader = csv.reader(io.StringIO(text))
    for line in reader:
        if [v.strip() for v in line] == ["", *columns]:
            break
    else:
        raise RuntimeError("Fama-French 因子列不匹配")
    rows = []
    previous = None
    for line in reader:
        if not line or not line[0].strip():
            break  # Monthly archives have a separate annual table below the blank line.
        stamp = line[0].strip()
        if len(line) != len(columns) + 1 or not stamp.isdigit() or len(stamp) != (8 if tf == "1d" else 6):
            raise RuntimeError("Fama-French 日期或列数异常")
        day = date.fromisoformat(stamp if tf == "1d" else stamp + "01")
        if previous and day <= previous:
            raise RuntimeError("Fama-French 数据重复或乱序")
        previous = day
        if start <= day < stop:
            row = {"periodStart": day.isoformat()}
            for key, cell in zip(columns, line[1:], strict=True):
                number = float(cell)
                if not math.isfinite(number):
                    raise RuntimeError("Fama-French 因子数值异常")
                row[key] = None if number in (-99.99, -999) else number
            rows.append(row)
    if previous is None:
        raise RuntimeError("Fama-French 未返回因子数据")
    return url, dict(timeframe=tf, unit="percent", dateField="periodStart", publicationDateIncluded=False), rows
