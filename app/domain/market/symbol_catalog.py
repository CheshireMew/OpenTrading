from __future__ import annotations

from dataclasses import dataclass
import re

USD_EQUIVALENT_SYMBOLS = (
    "USD",
    "USDT",
    "USDC",
    "FDUSD",
    "BUSD",
    "DAI",
    "TUSD",
    "USDP",
    "PYUSD",
    "USDS",
)


def is_binance_perpetual(contract_type: str | None) -> bool:
    """Use the same contract family in rankings, chart discovery and the equity catalog."""
    return contract_type == "PERPETUAL" or (contract_type or "").endswith("_PERPETUAL")


@dataclass(frozen=True)
class MarketSymbolSource:
    symbol: str
    exchange_id: str
    storage_symbol: str
    request_symbol: str | None = None

    @property
    def market(self) -> str:
        return "usdm" if self.exchange_id == "binanceusdm" else "spot"

    @property
    def ticker(self) -> str:
        return self.symbol.split(":", 1)[0].replace("/", "")

    @property
    def snapshot_symbol(self) -> str:
        return self.storage_symbol if self.market == "usdm" else self.symbol


def _compact_pair(value: str, *, qualified: bool) -> str | None:
    # Bare assets (including WBTC or STETH) remain USDT shorthands.
    # Explicit venue IDs and slash-separated names can select other quotes.
    quotes = ("FDUSD", "USDT", "USDC", "BUSD", "TUSD", "USDS", "USDP")
    if qualified:
        quotes += ("BTC", "ETH", "BNB", "EUR", "TRY", "BRL", "AUD", "GBP", "JPY", "USD")
    for quote in quotes:
        if value.endswith(quote) and len(value) > len(quote):
            return value[:-len(quote)] + "/" + quote
    return None


def parse_market_symbol(value: str, *, default_exchange_id: str) -> MarketSymbolSource | None:
    """Resolve query identity without confusing configured favourites with coverage.

    The exchange adapter verifies listing availability; this boundary validates
    identifiers and keeps spot/perpetual storage and fetch identities distinct.
    """
    value = str(value or "").strip().upper()
    exchange, market, pair = default_exchange_id, "spot", value
    qualified = re.fullmatch(r"(BINANCE|OKX):(SPOT|USDM):([\w./-]+)", value)
    if qualified:
        venue, market, pair = qualified.groups()
        market = market.lower()
        if market == "usdm" and venue != "BINANCE":
            return None
        exchange = "binanceusdm" if market == "usdm" else venue.lower()
        pair = pair.replace("-", "/") if venue == "OKX" else pair
        if "/" not in pair:
            parsed = _compact_pair(pair, qualified=True)
            if parsed is None:
                return None
            pair = parsed
    elif value.endswith((":PERPETUAL", ".P")):
        pair, market, exchange = value.removesuffix(":PERPETUAL").removesuffix(".P"), "usdm", "binanceusdm"
        if "/" not in pair:
            pair = _compact_pair(pair, qualified=True) or pair + "/USDT"
    elif ":" in value:
        # A settlement-qualified perpetual identity must not become a spot key.
        pair, quote = value.rsplit(":", 1)
        if pair.rsplit("/", 1)[-1] != quote:
            return None
        market, exchange = "usdm", "binanceusdm"
    elif "/" not in pair:
        pair = _compact_pair(pair, qualified=False) or pair + "/USDT"
    if not re.fullmatch(r"[^\W_][\w.-]{0,39}/[A-Z0-9]{2,12}", pair):
        return None
    base, quote = pair.split("/")
    if market == "usdm" or exchange == "binanceusdm":
        return MarketSymbolSource(f"{pair}:{quote}", "binanceusdm", f"binance:usdm:{base}{quote}", f"{pair}:PERPETUAL")
    source = build_market_symbol_source(pair, exchange, default_exchange_id=default_exchange_id)
    request = f"{exchange}:spot:{base + '-' + quote if exchange == 'okx' else base + quote}" if qualified else pair
    return MarketSymbolSource(source.symbol, source.exchange_id, source.storage_symbol, request)


def normalize_market_symbol(value: str) -> str:
    symbol = str(value or "").strip().upper()
    if not symbol:
        return ""
    if "/" in symbol:
        return symbol
    return f"{symbol}/USDT"


def build_market_symbol_source(
    symbol: str,
    exchange_id: str,
    *,
    default_exchange_id: str,
) -> MarketSymbolSource:
    normalized_symbol = normalize_market_symbol(symbol)
    storage_symbol = normalized_symbol if exchange_id == default_exchange_id else f"{exchange_id}:{normalized_symbol}"
    return MarketSymbolSource(
        symbol=normalized_symbol,
        exchange_id=exchange_id,
        storage_symbol=storage_symbol,
    )


def crypto_storage_symbol(exchange: str, market: str, symbol: str, currency: str, *, default_exchange_id: str) -> str:
    """Keep spot, USDⓈ-M and COIN-M chart history separate."""
    if market in {"usdm", "coinm"}:
        return f"{exchange}:{market}:{symbol}"
    pair = symbol.replace("-", "/") if "-" in symbol else f"{symbol.removesuffix(currency)}/{currency}"
    return build_market_symbol_source(pair, exchange, default_exchange_id=default_exchange_id).storage_symbol


def build_market_symbol_catalog(
    symbols: tuple[str, ...] | list[str],
    *,
    default_exchange_id: str,
    extra_symbol_exchanges: dict[str, str] | None = None,
) -> dict[str, MarketSymbolSource]:
    catalog: dict[str, MarketSymbolSource] = {}
    for symbol in symbols:
        source = build_market_symbol_source(
            symbol,
            default_exchange_id,
            default_exchange_id=default_exchange_id,
        )
        catalog[source.symbol] = source
    for symbol, exchange_id in (extra_symbol_exchanges or {}).items():
        source = build_market_symbol_source(
            symbol,
            exchange_id,
            default_exchange_id=default_exchange_id,
        )
        catalog[source.symbol] = source
    return catalog


def get_usd_equivalent_symbols() -> list[str]:
    return list(USD_EQUIVALENT_SYMBOLS)


def is_usd_equivalent_symbol(symbol: str) -> bool:
    value = str(symbol or "").strip().upper()
    if not value:
        return False
    base_symbol = value.split("/")[0]
    return base_symbol in USD_EQUIVALENT_SYMBOLS


__all__ = [
    "MarketSymbolSource",
    "build_market_symbol_catalog",
    "build_market_symbol_source",
    "get_usd_equivalent_symbols",
    "is_usd_equivalent_symbol",
    "normalize_market_symbol",
]
