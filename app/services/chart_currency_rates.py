"""Daily FX observations, published to Pine only on the following UTC date."""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone

from app.contracts.chart_workspace import CurrencyRatePoint, CurrencyRateSource, PineCurrencyRates
from app.domain.market.history.catalog_conventions import FX_FRED_SERIES

DAY = 86_400_000
CURRENCIES = frozenset(
    "AED ARS AUD BDT BHD BRL BTC CAD CHF CLP CNY COP CZK DKK EGP ETH EUR GBP HKD HUF IDR ILS INR ISK JPY KES KRW KWD LKR MAD MXN MYR NGN NOK NZD PEN PHP PKR PLN QAR RON RSD RUB SAR SEK SGD THB TND TRY TWD USD USDT USDC VES VND ZAR".split()
)
NOMINAL_USD = {"USDT", "USDC"}


class ChartCurrencyRates:
    def __init__(self, history):
        self.history = history

    async def load(self, from_currency: str, to_currency: str, start: int, end: int):
        if start > end:
            raise ValueError("汇率开始时间必须早于结束时间")
        if from_currency not in CURRENCIES or to_currency not in CURRENCIES:
            raise ValueError("不支持的换算币种")
        original = (from_currency, to_currency)
        nominal = sorted(set(original) & NOMINAL_USD)
        left, right = (("USD" if value in NOMINAL_USD else value) for value in original)
        if left == right:
            return PineCurrencyRates(
                from_currency=original[0],
                to_currency=original[1],
                rates=[CurrencyRatePoint(time=start - 14 * DAY, rate=1)],
                nominal_currencies=nominal,
            )
        if self.history is None:
            raise RuntimeError("历史汇率服务尚未就绪")
        first = datetime.fromtimestamp(start / 1000, timezone.utc).date() - timedelta(days=14)
        last = min(
            datetime.fromtimestamp(end / 1000, timezone.utc).date(),
            datetime.now(timezone.utc).date() - timedelta(days=1),
        )
        sources = []

        async def leg(currency):
            if currency == "USD":
                return {int(datetime.combine(first, datetime.min.time(), timezone.utc).timestamp() * 1000): 1.0}
            if currency in {"BTC", "ETH"}:
                symbol, inverse = f"{currency}/USDT@BINANCE", False
                if "USDT" not in nominal:
                    nominal.append("USDT")
            else:
                direct, reverse = f"{currency}/USD", f"USD/{currency}"
                symbol = direct if direct in FX_FRED_SERIES or reverse not in FX_FRED_SERIES else reverse
                inverse = symbol == reverse
            try:
                snapshot = await self.history.snapshot(symbol, first, last)
            except ValueError as exc:
                raise RuntimeError(f"{symbol} 历史汇率暂不可用") from exc
            sources.append(
                CurrencyRateSource(
                    symbol=symbol,
                    provider=snapshot.provider,
                    snapshot_hash=snapshot.snapshot_hash,
                    coverage=snapshot.coverage_status,
                )
            )
            observations = {}
            for bar in snapshot.bars:
                value = float(bar.close)
                if not math.isfinite(value) or value <= 0:
                    raise RuntimeError(f"{symbol} 包含无效汇率")
                # Observation date is independent of retrieval/publication time.
                # Today may use yesterday's close, never today's eventual close.
                effective = int(
                    datetime.combine(
                        bar.observed_at.date() + timedelta(days=1), datetime.min.time(), timezone.utc
                    ).timestamp()
                    * 1000
                )
                if effective <= end:
                    observations[effective] = 1 / value if inverse else value
            if not observations:
                raise RuntimeError(f"{symbol} 没有可用历史汇率")
            return observations

        a, b = await asyncio.gather(leg(left), leg(right))
        values, latest_a, latest_b, at_a, at_b = [], None, None, None, None
        for at in sorted(a.keys() | b.keys()):
            if at in a:
                latest_a, at_a = a[at], at
            if at in b:
                latest_b, at_b = b[at], at
            if latest_a is None or latest_b is None:
                continue
            if left != "USD" and at - at_a > 7 * DAY or right != "USD" and at - at_b > 7 * DAY:
                raise RuntimeError("历史汇率存在超过七天的数据缺口")
            expiry = min(
                [value for currency, value in ((left, at_a), (right, at_b)) if currency != "USD"], default=None
            )
            values.append(
                CurrencyRatePoint(
                    time=at, rate=latest_a / latest_b, expires_at=expiry + 7 * DAY if expiry is not None else None
                )
            )
        if not values:
            raise RuntimeError("没有可用于换算的重叠历史汇率")
        return PineCurrencyRates(
            from_currency=original[0],
            to_currency=original[1],
            rates=values,
            sources=sorted(sources, key=lambda value: value.symbol),
            nominal_currencies=sorted(nominal),
        )
