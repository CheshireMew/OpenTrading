"""Compare rolling turnover with non-overlapping daily history for the same instrument."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from statistics import median

from app.contracts.dto.binance.page import BinanceMarketPairResponse, BinanceTurnoverComparisonResponse


DAY_MS = 86_400_000
HISTORY_DAYS = 30
MIN_HISTORY_DAYS = 7
MIN_TURNOVER_USDT = 200_000
MEDIAN_FRACTION = 0.5


def history_end_ms() -> int:
    # The latest completed UTC day normally overlaps the rolling 24h ticker.
    # Leave a minute for the ticker cache around the UTC day boundary.
    return ((int(time.time() * 1000) - 60_000) // DAY_MS - 1) * DAY_MS


@dataclass(frozen=True, slots=True)
class TurnoverHistory:
    end_ms: int
    days: int
    median_volume: float | None

    @classmethod
    def from_bars(cls, bars: list, end_ms: int) -> TurnoverHistory:
        samples = {}
        for bar in bars:
            try:
                start, amount = int(bar[0]), float(bar[7])
            except (IndexError, TypeError, ValueError):
                continue
            if not end_ms - HISTORY_DAYS * DAY_MS <= start < end_ms or start % DAY_MS:
                continue
            if math.isfinite(amount) and amount >= 0:
                samples[start] = amount
        value = median(samples.values()) if len(samples) >= MIN_HISTORY_DAYS else None
        return cls(end_ms, len(samples), value)

    def compare(self, pair: BinanceMarketPairResponse) -> BinanceTurnoverComparisonResponse | None:
        if not self.median_volume or not pair.quote_volume or pair.volume_usdt is None:
            return None
        # Compare in the pair's own quote, converting only for the common floor.
        rate = pair.volume_usdt / pair.quote_volume
        relative = self.median_volume * rate * MEDIAN_FRACTION
        threshold = max(MIN_TURNOVER_USDT, relative)
        return BinanceTurnoverComparisonResponse(
            days=self.days, median_quote_volume=self.median_volume,
            ratio=pair.quote_volume / self.median_volume, threshold_usdt=threshold,
            below_normal=pair.volume_usdt < MIN_TURNOVER_USDT or pair.quote_volume < self.median_volume * MEDIAN_FRACTION,
        )
