"""Reference prices must never borrow perpetual trades or traded volume."""
import asyncio
from contextlib import suppress
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.services.chart_gold_reference import ChartGoldReference, GOLD_REFERENCE_ID, gold_reference_symbol
from app.services.chart_workspace_market import ChartWorkspaceMarket
from app.services.chart_index_catalog import index_symbol

NOW = int(datetime(2026, 12, 2, 10, tzinfo=timezone.utc).timestamp() * 1000)
DAY = 86_400_000


class PublicClient:
    def __init__(self):
        self.calls = []
        self.price = "3600"

    async def get_json(self, path, **kwargs):
        self.calls.append((path, kwargs))
        if path.endswith("premiumIndex"):
            return {"indexPrice": self.price, "markPrice": "5000", "time": NOW}
        assert path == "/fapi/v1/indexPriceKlines"
        query = kwargs["params"]
        stamp = NOW - DAY if query["interval"] == "1d" else NOW - 60_000
        return [[stamp, "3490", "3510", "3480", "3500", "99999", stamp + 59999, "0", 60, "0", "0", "0"]]


@pytest.fixture
def feed(monkeypatch):
    monkeypatch.setattr("app.services.chart_gold_reference.time.time", lambda: NOW / 1000)
    return PublicClient()


@pytest.mark.asyncio
async def test_reference_candles_use_public_index_endpoint_and_no_volume(feed):
    result = await ChartGoldReference(SimpleNamespace(client=feed)).bars("1m", 2, NOW - 120_000, NOW)
    assert result.symbol.id == GOLD_REFERENCE_ID
    assert result.symbol.market == "commodity" and result.symbol.metadata["has_volume"] is False
    assert result.source == "binance-gold-reference-index"
    assert result.bars[0].close == 3500 and result.bars[0].volume == 0
    assert result.bars[0].closeTime == NOW and result.bars[0].closed is True
    path, call = feed.calls[0]
    assert path.endswith("indexPriceKlines") and call["params"]["pair"] == "XAUUSDT"
    assert call["params"]["startTime"] == NOW - 120_000
    assert "symbol" not in call["params"]


@pytest.mark.asyncio
async def test_reference_quote_uses_index_price_and_previous_index_close(feed):
    result = await ChartGoldReference(SimpleNamespace(client=feed)).quote()
    assert result.id == GOLD_REFERENCE_ID and result.price == 3600
    assert result.change == 100 and result.updated_at == NOW
    assert result.change_pct == pytest.approx(100 / 3500 * 100)
    feed.price = "nan"
    with pytest.raises(ValueError, match="报价无效"):
        await ChartGoldReference(SimpleNamespace(client=feed)).quote()


def test_catalog_keeps_reference_gold_and_exchange_indices_separate():
    market = ChartWorkspaceMarket(None, None)
    market.directory._static_symbols()
    assert market.catalog[GOLD_REFERENCE_ID].metadata["price_basis"] == "reference_index"
    assert market.catalog[GOLD_REFERENCE_ID].currency == "USDT"
    dax = index_symbol("DE_DAX")
    assert dax.exchange == "XETRA" and dax.timezone == "Europe/Berlin"
    assert dax.metadata["intraday_source"] == "Yahoo Finance · ^GDAXI"
    assert dax.metadata["candle_offset_ms"] == {"1h": 0, "4h": 0}
    assert "GER40" in dax.aliases and dax.metadata["price_basis"] == "index"


@pytest.mark.asyncio
async def test_reference_live_channel_polls_index_candles_without_a_trade_socket(feed, monkeypatch):
    market = ChartWorkspaceMarket(SimpleNamespace(usdm=SimpleNamespace(client=feed)), None)

    async def resolve(_key):
        return gold_reference_symbol()

    def wrong_socket(*args):
        raise AssertionError("A reference index must not subscribe to perpetual trade candles")

    monkeypatch.setattr(market, "resolve", resolve)
    monkeypatch.setattr(market.http, "websocket", wrong_socket)
    queue = asyncio.Queue()
    task = asyncio.create_task(market.streams._pump(GOLD_REFERENCE_ID, "1m", {queue}))
    try:
        messages = []
        while not any(message["type"] == "bar" for message in messages):
            messages.append(await asyncio.wait_for(queue.get(), 2))
        bar = next(message for message in messages if message["type"] == "bar")
        assert bar["bar"]["volume"] == 0 and bar["bar"]["close"] == 3500
        assert any(message.get("status") == "polling" for message in messages)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        await market.close()
