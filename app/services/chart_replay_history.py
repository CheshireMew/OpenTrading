"""Replay cutoffs and coverage checks for completed candles."""

from __future__ import annotations
import asyncio
import time
from app.services.shared_requests import SharedRequests
from app.contracts.chart_workspace import ReplayCoverage
from app.domain.market.chart_intervals import has_trading_sessions
from app.infra.executor import run_external_io
from config import settings
from app.services.chart_equity_market import equity_key


class ChartReplayHistory:
    def __init__(self, resolve, bars):
        self.resolve, self.bars = resolve, bars
        self.reads = SharedRequests()

    async def close(self):
        await self.reads.close()

    async def replay_bars(self, key, timeframe, limit, start, end):
        """Share concurrent public history reads; personal replay stays in the browser."""
        identity = (key, timeframe, limit, start, end)

        async def load():
            # Equity sources validate the observation cutoff as well as the
            # candle label. Keep a candle that closes exactly at this clock.
            cutoff = end if equity_key(key) is not None else end - 1
            # A backwards page counts *closed* bars. Session markets can
            # have a shortened last bar, so use the vendor's actual close.
            count = limit
            if start is None:
                info = await self.resolve(key)
                if has_trading_sessions(info):
                    count += 1
                else:
                    from app.domain.market.chart_intervals import interval_bounds

                    cutoff = interval_bounds(min(end, int(time.time() * 1000)), timeframe)[0] - 1
            result = await self.bars(key, timeframe, count, start, cutoff)
            bars = [bar for bar in result.bars if bar.closed and bar.closeTime <= end]
            if start is None:
                bars = bars[-limit:]
            coverage = None
            if start is not None and has_trading_sessions(result.symbol):
                from app.services.chart_replay_coverage import index_replay_coverage, daily_replay_coverage

                coverage = await run_external_io(
                    lambda: (
                        daily_replay_coverage(result.symbol, timeframe, start, end, bars, limit)
                        if timeframe.endswith(("d", "w", "M"))
                        else index_replay_coverage(result.symbol, start, end, bars, limit)
                    )
                )
            elif result.symbol.market in {"alpha", "web3"}:
                # Absence of trades is a property of these source candles.
                coverage = ReplayCoverage(complete=True, sparse=True)
            return result.model_copy(update={"bars": bars, "replay_coverage": coverage})

        async def acquire():
            async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                return await load()

        return await self.reads.run(identity, acquire, name=f"chart-replay:{key}:{timeframe}")
