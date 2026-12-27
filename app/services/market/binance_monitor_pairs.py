"""Match the monitor universe before applying per-view eligibility filters."""
import re

from app.contracts.dto.binance.page import BinanceMarketPairResponse, BinanceMarketPairsResponse


def _spot_contracts(pairs: dict[str, BinanceMarketPairResponse], equity_contracts: dict[str, str]) -> dict[str, str]:
    """Resolve listings before any liquidity, direction or move filters."""
    contracts = {p.symbol for p in pairs.values()
                 if p.market == "usdm" and p.quote_asset == "USDT" and p.asset_class == "crypto"}
    matched = {
        spot: contract for spot, contract in equity_contracts.items()
        if (pair := pairs.get(f"spot:{spot}")) and pair.asset_class == "tradfi"
        and (future := pairs.get(f"usdm:{contract}")) and future.asset_class == "tradfi"
    }
    for symbol in sorted(contracts):
        spot = symbol
        if f"spot:{spot}" not in pairs:
            # A bundle uses its native contract price. Only the chart link
            # uses the unbundled symbol, and an exact listing takes precedence.
            spot = re.sub(r"^(?:1000000|10000|1000|1M)(?=[A-Z])", "", symbol)
            if spot in contracts or spot in matched:
                continue
        pair = pairs.get(f"spot:{spot}")
        if pair and pair.quote_asset == "USDT" and pair.asset_class == "crypto":
            matched[spot] = symbol
    return matched


def monitor_pairs(response: BinanceMarketPairsResponse, previous, equity_contracts):
    pairs = {f"{p.market}:{p.symbol}": p for p in response.items}
    for key, old in previous.items():
        if f"{old.market}Listings" in response.load_errors:
            pairs[key] = old
    # Keep both exchange quotes available to the chart. Only one of them
    # may enter the queue, even if only the spot move crosses the threshold.
    if not {"usdmListings", "spotListings", "bStocks"}.intersection(response.load_errors):
        equity_contracts = {
            spot: contract for spot, contract in response.contract_by_spot.items()
            if (item := pairs.get(f"spot:{spot}")) and item.asset_class == "tradfi"
        }
    response.contract_by_spot = _spot_contracts(pairs, equity_contracts)
    for symbol in response.contract_by_spot:
        pairs.pop(f"spot:{symbol}")
    return pairs, equity_contracts


def eligible(pair, thresholds):
    return (pair is not None and not pair.low_volume and not pair.coarse_tick and pair.price_change_pct is not None
            and pair.asset_class in thresholds and abs(pair.price_change_pct) > thresholds[pair.asset_class])
