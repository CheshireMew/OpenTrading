"""Offline upstream fixture; filtering, HTTP and persistence remain production code."""
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.infra.persistence.market_screener_repository import MarketScreenerRepository
from app.services.market_screener_service import MarketScreenerService


def full_universe_screener(database):
    snapshot = {"updated_at": int(datetime.now().timestamp() * 1000), "spot_ticker": {"items": [
        {"symbol": f"C{i:04}USDT", "last_price": 100, "price_change_pct": 501-i, "quote_volume": 1000}
        for i in range(501)
    ]}}
    page = SimpleNamespace(updated_at=snapshot["updated_at"], monitor=SimpleNamespace(items=[]), contract_boards={})

    class Query:
        async def get_realtime(self, *, symbol, **kwargs):
            return SimpleNamespace(indicators=SimpleNamespace(rsi=75 if symbol == "C0500/USDT" else 10))

    return MarketScreenerService(repository=MarketScreenerRepository(database), market_query_service=Query(),
        binance_market_service=SimpleNamespace(
            page=SimpleNamespace(get_ready_page=AsyncMock(return_value=page)),
            snapshot_service=SimpleNamespace(get_ready_snapshot=AsyncMock(return_value=snapshot))))
