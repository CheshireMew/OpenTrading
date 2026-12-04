"""Expose the existing cross-asset daily history to the chart workspace."""
from __future__ import annotations

import asyncio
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
        self.requests: dict[tuple[str, date, date], asyncio.Task] = {}
        self.waiters: dict[tuple, int] = {}

    async def snapshot(self, symbol: str, start: date, end: date):
        identity = (symbol, start, end)
        task = self.requests.get(identity)
        if task is None:
            if len(self.requests) >= 8:
                raise MarketDataError("日线行情正在刷新，请稍后重试")
            def load():
                return self.runtime.prices.daily_snapshot(symbol, start=start, end=end)
            async def acquire():
                async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                    return await run_external_io(load)
            task = asyncio.create_task(acquire(), name=f"chart-daily:{symbol}")
            self.requests[identity] = task
            def finished(completed):
                if self.requests.get(identity) is completed:
                    self.requests.pop(identity, None)
                if not completed.cancelled():
                    completed.exception()
            task.add_done_callback(finished)
        self.waiters[identity] = self.waiters.get(identity, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self.waiters[identity] - 1
            if remaining:
                self.waiters[identity] = remaining
            else:
                self.waiters.pop(identity, None)
                if not task.done():
                    task.cancel()
                    if self.requests.get(identity) is task:
                        self.requests.pop(identity, None)

    async def close(self):
        for task in self.requests.values():
            task.cancel()
        await asyncio.gather(*self.requests.values(), return_exceptions=True)
