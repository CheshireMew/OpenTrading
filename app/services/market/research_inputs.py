"""Research uses the configured collector, including callers outside HTTP."""
from app.contracts.dto.binance.page import BinanceMarketPageResponse
from app.exceptions import ServiceUnavailableError
from .binance_market_observations import market_identity


async def research_snapshot(market, *, symbols=(), required=None):
    remote = getattr(market, "remote", None)
    if remote is None:
        if required:
            return await market.snapshot_service.get_ready_snapshot(required)
        return await market.snapshot_service.get_market_page_snapshot_data()
    try:
        snapshot = await remote.market_json("snapshot")
    except LookupError:
        # Servers released before the universe API still expose qualified
        # observations. Never use an unqualified pair for their spot lookup.
        if not symbols:
            # An older server has no full universe route. Use its existing
            # on-demand REST seed without launching a duplicate stream pool.
            await market.snapshot_service.seed()
            snapshot = await market.snapshot_service.get_market_page_snapshot_data()
        else:
            snapshot = await _legacy_snapshot(remote, symbols)
    if required and any(not snapshot.get(source, {}).get("items") for source in required):
        raise ServiceUnavailableError("服务器市场快照不完整，请稍后重试")
    return snapshot


async def _legacy_snapshot(remote, symbols):
    result = {k: {"items": []} for k in ("spot_ticker", "usdm_ticker", "usdm_mark")}
    keys = sorted({key for symbol in symbols if (key := market_identity(symbol)[0])})
    for offset in range(0, len(keys), 32):
        chunk = keys[offset:offset+32]
        pairs = [f"BINANCE:{kind}:{key}" for key in chunk for kind in ("SPOT", "USDM")]
        values = await remote.market_json("observations", symbols=",".join(pairs))
        for key in chunk:
            for market in ("spot", "usdm"):
                item = values.get(f"BINANCE:{market.upper()}:{key}", {})
                if item.get("price") is not None:
                    result[market+"_ticker"]["items"].append(dict(
                        symbol=key, last_price=item["price"], price_change_pct=item.get("price_change_24h")))
                if market == "usdm" and item.get("funding_rate_pct") is not None:
                    result["usdm_mark"]["items"].append(dict(symbol=key, funding_rate_pct=item["funding_rate_pct"]))
    return result


async def research_page(market, *, quote="USDT", ready=False):
    remote = getattr(market, "remote", None)
    if remote is None:
        loader = market.page.get_ready_page if ready else market.page.get_page
        return await loader(min_rise_pct=0, limit=100, quote_asset=quote)
    page = BinanceMarketPageResponse.model_validate(
        await remote.market_json("page", min_rise_pct=0.5, limit=30, quote_asset=quote))
    if not page.refresh_status.snapshot_ready or not page.refresh_status.monitor_ready:
        raise ServiceUnavailableError("服务器市场指标正在准备中")
    return page
