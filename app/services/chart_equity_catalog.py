"""Verified listing identities for stock and ETF chart feeds."""

import re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from app.contracts.chart_workspace import ChartSymbol

PERIODS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"]
RETENTION = {"1m": 7, "5m": 60, "15m": 60, "30m": 60, "1h": 730, "4h": 730}
# Only venues for which the host has a real session calendar are exposed.
VENUES = {
    **{code: ("NASDAQ", "US", "America/New_York", "USD", "0930-1600:23456") for code in ["NMS", "NGM", "NCM", "NAS"]},
    "NYQ": ("NYSE", "US", "America/New_York", "USD", "0930-1600:23456"),
    "ASE": ("AMEX", "US", "America/New_York", "USD", "0930-1600:23456"),
    "PCX": ("NYSEARCA", "US", "America/New_York", "USD", "0930-1600:23456"),
    "BTS": ("BATS", "US", "America/New_York", "USD", "0930-1600:23456"),
    "SHH": ("SSE", "CN", "Asia/Shanghai", "CNY", "0930-1130,1300-1500:23456"),
    "SHZ": ("SZSE", "CN", "Asia/Shanghai", "CNY", "0930-1130,1300-1500:23456"),
    "HKG": ("HKEX", "HK", "Asia/Hong_Kong", "HKD", "0930-1200,1300-1600:23456"),
    "GER": ("XETRA", "DE", "Europe/Berlin", "EUR", "0900-1730:23456"),
}
TICKER = re.compile(r"^[A-Z0-9][A-Z0-9.^-]{0,29}$")


def equity_symbol(meta, *, verified=True, expected_kind=None):
    ticker = meta.get("symbol")
    kind = {"EQUITY": "stock", "ETF": "etf"}.get(meta.get("instrumentType", meta.get("quoteType")))
    venue = VENUES.get(meta.get("exchangeName", meta.get("exchange")))
    if not isinstance(ticker, str) or not TICKER.fullmatch(ticker) or kind is None or venue is None:
        raise ValueError("该股票或 ETF 的品种身份、交易所或交易日历尚未接入")
    if expected_kind and kind != expected_kind:
        raise ValueError("数据源返回的资产类型与保存的股票／ETF 身份不符")
    exchange, calendar, zone, currency, session = venue
    if verified and (meta.get("exchangeTimezoneName") != zone or meta.get("currency") != currency):
        raise ValueError("股票来源的时区或报价币种与交易所不符")
    hint = meta.get("priceHint", 2)
    if not isinstance(hint, int) or not 0 <= hint <= 8:
        raise ValueError("股票报价精度无效")
    aliases = {ticker, exchange + ":" + ticker}
    if calendar == "US":
        aliases.add(ticker + ".US")
    if ticker.endswith(".SS"):
        aliases.update({ticker[:-3], ticker[:-3] + ".SH", "SSE:" + ticker[:-3]})
    if ticker.endswith(".SZ"):
        aliases.update({ticker[:-3], "SZSE:" + ticker[:-3]})
    if ticker.endswith(".HK"):
        aliases.update({ticker.zfill(8), "HKEX:" + ticker[:-3]})
    metadata = {
        "provider_symbol": ticker,
        "calendar_market": calendar,
        "price_basis": "split_adjusted",
        "symbol_verified": verified,
        "mintick": 10**-hint,
        "minmove": 1,
        "pricescale": 10**hint,
        "pointvalue": 1,
        "mincontract": 1,
        "has_volume": True,
        "tick_size_source": "quote_precision",
        "tick_size_estimated": True,
        "data_status": "delayed",
        "data_delay_ms": 900000,
        "source": "Yahoo Finance",
        "intraday_retention_days": RETENTION,
    }
    provider_sessions = {}

    def sessions(value):
        if isinstance(value, list):
            for part in value:
                sessions(part)
        elif isinstance(value, dict) and all(isinstance(value.get(key), (int, float)) for key in ("start", "end")):
            left, right = int(value["start"] * 1000), int(value["end"] * 1000)
            if right > left and right - left < 86400000:
                day = datetime.fromtimestamp(left / 1000, ZoneInfo(zone)).date().isoformat()
                provider_sessions[day] = {"start": left, "end": right}

    trading = meta.get("tradingPeriods")
    sessions(trading.get("regular", []) if isinstance(trading, dict) else trading)
    sessions(meta.get("currentTradingPeriod", {}).get("regular"))
    if len(provider_sessions) > 2048:
        raise ValueError("股票来源的交易时段超出单次读取范围")
    if provider_sessions:
        metadata["provider_sessions"] = provider_sessions
    first = meta.get("firstTradeDate")
    if isinstance(first, (float, int)) and -2208988800 <= first <= 4102444800:
        date = datetime.fromtimestamp(first, timezone.utc).astimezone(ZoneInfo(zone)).date()
        metadata["history_start"] = int(
            datetime(date.year, date.month, date.day, tzinfo=timezone.utc).timestamp() * 1000
        )
        metadata["first_trade_time"] = int(first * 1000)
    return ChartSymbol(
        id="yahoo:" + kind + ":" + ticker,
        symbol=ticker,
        name=str(meta.get("longName") or meta.get("shortName") or meta.get("shortname") or ticker),
        exchange=exchange,
        market=kind,
        currency=currency,
        timeframes=PERIODS,
        timezone=zone,
        session=session,
        aliases=sorted(aliases),
        metadata=metadata,
    )


def equity_defaults():
    from app.domain.market.history.catalog_seed import seed_records

    exchanges = {"XNAS": "NMS", "ARCX": "PCX", "XSHG": "SHH", "XSHE": "SHZ", "XHKG": "HKG", "XNYS": "NYQ"}
    result = []
    for record in seed_records():
        instrument = record.instrument
        if instrument.asset_class not in {"stock", "etf"} or instrument.exchange not in exchanges:
            continue
        ticker = record.provider_mappings.get("yfinance")
        if not ticker:
            continue
        info = equity_symbol(
            {
                "symbol": ticker,
                "shortName": instrument.name,
                "quoteType": "ETF" if instrument.asset_class == "etf" else "EQUITY",
                "exchange": exchanges[instrument.exchange],
            },
            verified=False,
        )
        info.aliases = sorted(set(info.aliases) | {alias for alias, _ in record.aliases} | {instrument.canonical_code})
        if instrument.listed_on:
            info.metadata["history_start"] = int(
                datetime.combine(instrument.listed_on, datetime.min.time(), timezone.utc).timestamp() * 1000
            )
        result.append(info)
    return result
