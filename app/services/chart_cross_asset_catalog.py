"""Public cross-asset quote identities and contract economics, separate from daily archives."""

PERIODS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]
RETENTION = {"1m": 7, "5m": 59, "15m": 59, "30m": 59, "1h": 729, "4h": 729}
# CME specifications: price points are expressed in the provider's quote unit.
# In particular, one cent/bushel on a 5,000 bushel contract is USD 50.
CONTRACTS = {
    "GC": (0.1, 100, "美元/金衡盎司"),
    "SI": (0.005, 5000, "美元/金衡盎司"),
    "HG": (0.0005, 25000, "美元/磅"),
    "CL": (0.01, 1000, "美元/桶"),
    "NG": (0.001, 10000, "美元/MMBtu"),
    "ZC": (0.25, 50, "美分/蒲式耳"),
    "ZW": (0.25, 50, "美分/蒲式耳"),
    "ZS": (0.25, 50, "美分/蒲式耳"),
}


def intraday_symbol(info, provider_symbol):
    metadata = {
        **info.metadata,
        "provider_symbol": provider_symbol,
        "intraday_source": "Yahoo Finance",
        "data_status": "delayed",
        "data_delay_ms": 900000,
        "price_basis": "raw",
        "intraday_retention_days": dict(RETENTION),
        "has_volume": info.market == "commodity",
    }
    if info.market == "fx":
        tick = 0.001 if info.currency == "JPY" else 0.00001
        metadata.update(
            mintick=tick,
            minmove=1,
            pricescale=round(1 / tick),
            pointvalue=1,
            mincontract=1,
            basecurrency=info.symbol.split("/")[0],
            source_currency=info.currency,
            calendar_market="YAHOO_FX",
            session_scope="provider_publication",
            calendar_note="Yahoo 外汇参考报价发布时段；不代表全部 OTC 成交时段",
            tick_size_source="quote_precision",
            tick_size_estimated=True,
        )
        zone, session = "Europe/London", "24x5"
    else:
        root = provider_symbol.removesuffix("=F")
        tick, point, unit = CONTRACTS[root]
        grains = root in {"ZC", "ZW", "ZS"}
        if grains:
            metadata["intraday_retention_days"].update({"1h": 59, "4h": 59})
        metadata.update(
            mintick=tick,
            minmove=1,
            pricescale=round(1 / tick),
            pointvalue=point,
            mincontract=1,
            source_currency="USX" if grains else "USD",
            price_unit=unit,
            quote_unit="US¢/bu"
            if grains
            else {"GC": "USD/oz t", "SI": "USD/oz t", "HG": "USD/lb", "CL": "USD/bbl", "NG": "USD/MMBtu"}[root],
            quote_unit_zh=unit,
            calendar_market="CMEGlobex_Grains" if grains else "CMEGlobex_" + root,
            session_scope="exchange",
            contract_root=root,
            settlement_currency="USD",
        )
        zone, session = "America/Chicago", "1900-0745,0830-1320:23456" if grains else "1700-1600:23456"
    return info.model_copy(
        update={"metadata": metadata, "timeframes": PERIODS.copy(), "timezone": zone, "session": session}
    )


def validate_quote_identity(info, meta):
    expected_type = "CURRENCY" if info.market == "fx" else "FUTURE"
    expected_zone = "Europe/London" if info.market == "fx" else "America/New_York"
    exchanges = {"COMEX": "CMX", "NYMEX": "NYM", "CBOT": "CBT", "OTC": "CCY"}
    if (
        meta.get("symbol") != info.metadata["provider_symbol"]
        or meta.get("instrumentType") != expected_type
        or meta.get("currency") != info.metadata["source_currency"]
        or meta.get("exchangeTimezoneName") != expected_zone
        or meta.get("exchangeName") != exchanges[info.exchange]
    ):
        raise ValueError("外汇或期货来源的品种、币种、交易所或时区不匹配")
