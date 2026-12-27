"""Tradable Binance instruments, independent of ranking and signal limits."""

from __future__ import annotations

import asyncio
import math
import time
from decimal import Decimal
from typing import TYPE_CHECKING, Any, Literal

from app.contracts.dto.binance.page import BinanceMarketPairResponse, BinanceMarketPairsResponse
from app.domain.market.symbol_catalog import is_binance_perpetual
from app.infra.market_data.binance_api import BinanceApiSupport
from utils.logger import logger

from .binance_spot_market import BinanceSpotMarketService
from .binance_turnover import MIN_TURNOVER_USDT
from .binance_usdm_market import BinanceUsdmMarketService
from .equity_catalog_normalizers import binance_equity_perpetual_ticker

if TYPE_CHECKING:
    from .equity_catalog_service import EquityCatalogService


MAX_TICK_FRACTION = Decimal("0.0008")
BINANCE_API_PREFIX = {"spot": "/api/v3", "usdm": "/fapi/v1", "coinm": "/dapi/v1"}


def price_tick(listing: dict) -> float | None:
    for rule in listing.get("filters") or []:
        if rule.get("filterType") == "PRICE_FILTER":
            try:
                tick = float(rule["tickSize"])
            except (KeyError, TypeError, ValueError):
                return None
            return tick if math.isfinite(tick) and tick > 0 else None
    return None


def coarse_tick(tick: float | None, price: float | None) -> bool:
    if not tick or not price or not math.isfinite(price) or price <= 0:
        return False
    return Decimal(str(tick)) > Decimal(str(price)) * MAX_TICK_FRACTION


def quote_rates(listings: dict, tickers: list[dict]) -> dict[str, float]:
    """Convert turnover using this batch's spot prices, preferring direct rates."""
    rates = {"USDT": 1.0}
    crosses = {}
    for item in tickers:
        pair = listings.get(item["symbol"])
        price = item.get("last_price")
        if not pair or not price or not math.isfinite(price) or price <= 0:
            continue
        base, quote = pair.get("baseAsset"), pair["quoteAsset"]
        if quote == "USDT" and base:
            rates[base] = price
        elif base == "USDT":
            rates[quote] = 1 / price
        elif base in {"BTC", "ETH", "BNB"}:
            crosses[base, quote] = price
    # Some fiat quotes (e.g. JPY) have BTC/fiat but no USDT/fiat market.
    for bridge in ("BTC", "ETH", "BNB"):
        if bridge not in rates:
            continue
        for (base, quote), price in crosses.items():
            if base == bridge:
                rates.setdefault(quote, rates[bridge] / price)
    return rates


async def trading_listings(
    client: BinanceApiSupport,
    market: Literal["spot", "usdm", "coinm"],
) -> dict[str, dict[str, Any]]:
    payload = await client.get_json(BINANCE_API_PREFIX[market] + "/exchangeInfo", ttl=600)
    listings = {}
    for row in payload["symbols"]:
        status = row.get("contractStatus", row.get("status")) if market == "coinm" else row.get("status")
        if status != "TRADING" or not row.get("symbol") or not row.get("quoteAsset"):
            continue
        if market == "spot" and row.get("isSpotTradingAllowed") is False:
            continue
        coin_margined = row.get("marginAsset") and row["marginAsset"] == row.get("baseAsset")
        if market == "usdm" and (str(row.get("st")) == "2" or coin_margined):
            continue
        listings[row["symbol"]] = row
    return listings


async def load_market_pairs(
    spot: BinanceSpotMarketService, usdm: BinanceUsdmMarketService,
    *, usdt_monitor: bool = False, equity_catalog: EquityCatalogService | None = None,
) -> BinanceMarketPairsResponse:
    errors: list[str] = []

    async def load(label, request):
        try:
            return await request
        except Exception as exc:
            logger.warning("Binance market %s unavailable: %s", label, type(exc).__name__)
            errors.append(label)
            return {}

    async def bstock_tickers():
        if equity_catalog is None:
            return {}
        return await load("bStocks", equity_catalog.get_binance_bstock_tickers())

    spot_listings, futures_listings, spot_ticker, futures_ticker, marks, bstocks = await asyncio.gather(
        load("spotListings", trading_listings(spot.client, "spot")),
        load("usdmListings", trading_listings(usdm.client, "usdm")),
        load("spotTicker", spot.get_ticker_24hr()),
        load("contractTicker", usdm.get_ticker_24hr()),
        load("contractFunding", usdm.get_mark_price()),
        bstock_tickers(),
    )
    mark_by_symbol = {item["symbol"]: item for item in marks.get("items", [])}
    rates = {"USDT": 1.0} if usdt_monitor else quote_rates(spot_listings, spot_ticker.get("items", []))
    items = []
    equity_contracts: dict[str, str] = {}
    for market, listings, ticker in (
        ("spot", spot_listings, spot_ticker),
        ("usdm", futures_listings, futures_ticker),
    ):
        prices = {item["symbol"]: item for item in ticker.get("items", [])}
        # A newly listed pair may not have a 24h ticker yet. Keep it searchable.
        for symbol, listing in listings.items():
            perpetual = market == "usdm" and is_binance_perpetual(listing.get("contractType"))
            if usdt_monitor and (listing["quoteAsset"] != "USDT" or (market == "usdm" and not perpetual)):
                continue
            price = prices.get(symbol, {})
            tick = price_tick(listing)
            mark = mark_by_symbol.get(symbol, {}) if market == "usdm" else {}
            funding = mark.get("last_funding_rate")
            volume = price.get("quote_volume")
            rate = rates.get(listing["quoteAsset"])
            turnover = volume * rate if rate and volume is not None and math.isfinite(volume) else None
            equity = market == "usdm" and "EQUITY" in (listing.get("underlyingType") or "")
            if equity and listing["quoteAsset"] == "USDT" and perpetual:
                equity_contracts[binance_equity_perpetual_ticker(listing["baseAsset"])] = symbol
            tradfi = symbol in bstocks if market == "spot" else (
                equity or listing.get("contractType") == "TRADIFI_PERPETUAL"
                or "TradFi" in (listing.get("underlyingSubType") or [])
            )
            items.append(BinanceMarketPairResponse(
                market=market, symbol=symbol, quote_asset=listing["quoteAsset"],
                asset_class="tradfi" if tradfi else "crypto",
                last_price=price.get("last_price"), price_change_pct=price.get("price_change_pct"),
                quote_volume=volume, volume_usdt=turnover,
                low_volume=turnover is None or turnover < MIN_TURNOVER_USDT,
                tick_size=tick, coarse_tick=coarse_tick(tick, price.get("last_price")),
                mark_price=mark.get("mark_price"),
                funding_rate_pct=funding * 100 if funding is not None else None,
            ))
    # Only a tagged bStock and an equity perpetual tracking the same security
    # can share a row. Crypto symbols like BB and QNT also exist on Binance.
    contracts = {
        symbol: equity_contracts[ticker] for symbol, ticker in bstocks.items()
        if ticker in equity_contracts and spot_listings.get(symbol, {}).get("quoteAsset") == "USDT"
    }
    return BinanceMarketPairsResponse(items=items, updated_at=int(time.time() * 1000),
                                      load_errors=errors, contract_by_spot=contracts)
