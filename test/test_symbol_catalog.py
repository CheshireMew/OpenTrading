from __future__ import annotations

import pytest
from types import SimpleNamespace

from app.services.market.symbol_catalog import get_usd_equivalent_symbols
from app.routers.market import list_market_symbols


@pytest.mark.asyncio
async def test_usd_equivalents_are_searchable_cash_symbols():
    result = await list_market_symbols(SimpleNamespace(require_api=lambda: SimpleNamespace(chart_workspace=None)))
    by_symbol = {item["symbol"]: item for item in result}

    for symbol in ("USD", "USDT", "USDC"):
        assert symbol in get_usd_equivalent_symbols()
        assert by_symbol[symbol]["asset_class"] == "cash"
        assert by_symbol[symbol]["pricing_currency"] == "USD"


@pytest.mark.asyncio
async def test_shared_symbol_catalog_can_wait_for_the_completed_exchange_snapshot():
    waits = []
    class Market:
        async def symbols(self, *, wait_for_refresh=False):
            waits.append(wait_for_refresh)
            if not wait_for_refresh:
                return []
            return [
                SimpleNamespace(market="spot", name="QQQB/USDT", symbol="QQQBUSDT", exchange="binance", currency="USDT", id="binance:spot:QQQBUSDT"),
                SimpleNamespace(market="spot", name="HYPE/USDC", symbol="HYPEUSDC", exchange="hyperliquid", currency="USDC", id="hyperliquid:spot:@107"),
            ]
    runtime = SimpleNamespace(require_api=lambda: SimpleNamespace(chart_workspace=SimpleNamespace(market=Market())))

    preview = await list_market_symbols(runtime)
    completed = await list_market_symbols(runtime, wait=True)

    assert not any(item["symbol"] == "QQQB/USDT" for item in preview)
    assert any(item["symbol"] == "QQQB/USDT" for item in completed)
    assert not any(item.get("exchange") == "HYPERLIQUID" for item in completed)
    assert waits == [False, True]
