from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.services.chart_currency_rates import ChartCurrencyRates, DAY


def stamp(day):
    return int(datetime(2026,1,day,tzinfo=timezone.utc).timestamp()*1000)


class History:
    def __init__(self, observations):self.observations,self.calls=observations,[]
    async def snapshot(self,symbol,start,end):
        self.calls.append((symbol,start,end))
        return SimpleNamespace(provider='fixture',snapshot_hash='hash:'+symbol,coverage_status='complete',
            bars=[SimpleNamespace(observed_at=datetime(2026,1,day,tzinfo=timezone.utc),close=value) for day,value in self.observations[symbol]])


@pytest.mark.asyncio
async def test_currency_rate_crosses_use_previous_observations_and_preserve_source_identity():
    history=History({'GBP/USD':[(1,1.4),(2,1.5)],'USD/JPY':[(1,140),(2,150)]})
    rates=await ChartCurrencyRates(history).load('GBP','JPY',stamp(2),stamp(4))
    assert rates.rates[0].time==stamp(2) and rates.rates[0].rate==pytest.approx(196)
    assert rates.rates[1].time==stamp(3) and rates.rates[1].rate==pytest.approx(225)
    assert rates.rates[0].expires_at==stamp(2)+7*DAY
    assert [row.symbol for row in rates.sources]==['GBP/USD','USD/JPY']
    assert history.calls[0][1].isoformat()=='2025-12-19'
    assert all(source.snapshot_hash.startswith('hash:') for source in rates.sources)


@pytest.mark.asyncio
async def test_nominal_stablecoin_units_are_explicit_and_no_fx_is_invented_when_history_is_missing():
    rates=await ChartCurrencyRates(None).load('USDT','USD',stamp(2),stamp(3))
    assert rates.rates[0].rate==1 and rates.nominal_currencies==['USDT'] and not rates.sources
    with pytest.raises(RuntimeError,match='尚未就绪'):
        await ChartCurrencyRates(None).load('USD','EUR',stamp(2),stamp(3))
    with pytest.raises(ValueError,match='币种'):
        await ChartCurrencyRates(None).load('BAD','EUR',stamp(2),stamp(3))


@pytest.mark.asyncio
async def test_stale_cross_leg_cannot_be_hidden_by_a_fresher_other_currency():
    history=History({'GBP/USD':[(1,1.4)],'USD/JPY':[(1,140),(10,150)]})
    with pytest.raises(RuntimeError,match='七天'):
        await ChartCurrencyRates(history).load('GBP','JPY',stamp(2),stamp(12))
