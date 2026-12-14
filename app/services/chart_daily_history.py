"""Expose the existing cross-asset daily history to the chart workspace."""
from __future__ import annotations

import asyncio
from app.services.shared_requests import SharedRequests
from datetime import date,datetime,timezone

from app.contracts.chart_workspace import ChartSymbol
from app.domain.market.history.catalog_seed import seed_records
from app.infra.executor import run_external_io
from app.infra.market_data.exchange import MarketDataError
from config import settings
from app.services.chart_cross_asset_catalog import intraday_symbol


def daily_chart_symbols() -> list[ChartSymbol]:
    symbols = []
    for record in seed_records():
        instrument = record.instrument
        if instrument.asset_class not in {"fx", "commodity"}:
            continue
        symbols.append(intraday_symbol(ChartSymbol(
            id=f"{instrument.asset_class}:{instrument.exchange.lower()}:{instrument.canonical_code}",
            symbol=instrument.canonical_code,
            name=instrument.name,
            exchange=instrument.exchange,
            market=instrument.asset_class,
            currency=instrument.currency,
            timeframes=["1d"],
            timezone=instrument.timezone,
            session="regular",
            aliases=sorted({alias for alias, _ in record.aliases} | set(record.provider_mappings.values())),
            metadata={"price_basis": "raw", "is_continuous": instrument.is_continuous,
                'name_zh':next((alias for alias,kind in record.aliases if kind=='chinese_name'),instrument.name),'name_en':instrument.name,
                'history_start':int(datetime.combine(instrument.listed_on or date(1900,1,1),datetime.min.time(),timezone.utc).timestamp()*1000)},
        ),record.provider_mappings['yfinance']))
    return symbols


class ChartDailyHistory:
    def __init__(self, market_data) -> None:
        self.runtime = market_data
        self._reads = SharedRequests()
        self.requests, self.waiters = self._reads.tasks, self._reads.waiters

    async def snapshot(self, symbol: str, start: date, end: date):
        identity = (symbol, start, end)

        def load():
            return self.runtime.prices.daily_snapshot(symbol, start=start, end=end)
        async def acquire():
            async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                return await run_external_io(load)

        return await self._reads.run(identity, acquire, name=f"chart-daily:{symbol}", limit=8, busy=lambda: MarketDataError("日线行情正在刷新，请稍后重试"))

    async def close(self):
        await self._reads.close()
