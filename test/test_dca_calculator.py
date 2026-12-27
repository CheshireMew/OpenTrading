import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest
import pandas as pd

from app.contracts.dto.market_catalog import MarketIndexHistoryResponse
from app.contracts.market_history import build_ohlcv_points

from app.services.market.history_range_coordinator import OhlcvRangeResult
from app.services.tools.dca_service import DCAService
from app.services.tools.dca_calculator import prepare_dca_dataset


@pytest.mark.parametrize("strategy,column,closes,expected,warmup", [
    ("rsi_dynamic", "rsi", [100.0] * 30, 50.0, 14),
    ("rsi_dynamic", "rsi", [100.0 + i % 2 for i in range(15)] + [102.0], 100 * 8.5 / 15, 14),
    ("ema_deviation", "ema20", [100.0 + 2 * i for i in range(21)], 121.0, 19),
])
def test_dca_indicators_follow_shared_smoothing_and_warmup(strategy, column, closes, expected, warmup):
    start = datetime(2026, 1, 1)
    rows = [[int((start.replace(tzinfo=timezone.utc) + timedelta(days=i)).timestamp() * 1000), price, price, price, price, 1]
            for i, price in enumerate(closes)]
    frame = prepare_dca_dataset(rows, timezone="UTC", start_dt_local=start, target_hour=None, strategy=strategy)
    assert frame[column].iloc[:warmup].isna().all()
    assert pd.notna(frame[column].iloc[warmup])
    assert frame[column].iloc[-1] == pytest.approx(expected)


@pytest.mark.parametrize("fee_rate", [0.0, 0.001, 0.01], ids=["zero", "default", "one-percent"])
def test_value_averaging_sell_conserves_assets_and_cash(fee_rate):
    rows = [
        [int(datetime(2024, 1, day, 23, tzinfo=timezone.utc).timestamp() * 1000), price, price, price, price, 1000]
        for day, price in [(1, 100.0), (2, 1000.0)]
    ]
    market = MagicMock()
    market.load_ohlcv_range.return_value = OhlcvRangeResult(rows, [])
    service = DCAService(market, MagicMock(), MagicMock())

    result = service.calculate_dca(
        symbol="BTC/USDT", start_date_str="2024-01-01", end_date_str="2024-01-02",
        daily_investment=1000.0, target_time_str="23:00", timezone="UTC",
        strategy="value_averaging", strategy_params={"fee_rate": fee_rate},
    )

    assert "error" not in result
    # The first buy spends 1000 including its fee. The sell removes the excess
    # assets at the execution price, and only its net proceeds leave invested cash.
    gross_sale = 10 * (1 - fee_rate) * 1000 - 2000
    expected_invested = round(1000 - gross_sale * (1 - fee_rate), 2)
    assert result["total_coins"] == 2.0
    assert result["total_invested"] == expected_invested
    assert result["final_value"] == 2000.0
    assert result["history"][-1]["coins"] == 2.0
    assert result["history"][-1]["invested"] == expected_invested


class TestValueAveraging(unittest.TestCase):
    def setUp(self):
        self.calculator = DCAService(
            market_data_service=MagicMock(),
            sentiment_service=MagicMock(),
            index_data_service=MagicMock(),
        )

    def test_value_averaging_zero_invested(self):
        d1 = datetime(2024, 1, 1, 23, 0, tzinfo=timezone.utc)
        d2 = datetime(2024, 1, 2, 23, 0, tzinfo=timezone.utc)
        d3 = datetime(2024, 1, 3, 23, 0, tzinfo=timezone.utc)

        def make_kline(dt, price):
            ts = int(dt.timestamp() * 1000)
            return [ts, price, price, price, price, 1000]

        mock_data = [
            make_kline(d1, 100.0),
            make_kline(d2, 300.0),
            make_kline(d3, 1000.0),
        ]

        self.calculator.market_data_service.load_ohlcv_range.return_value = OhlcvRangeResult(mock_data, [])
        self.calculator.market_data_service.get_recent_candles.return_value = [[
            int(d3.timestamp() * 1000), 1000.0, 1000.0, 1000.0, 1000.0, 1000
        ]]

        result = self.calculator.calculate_dca(
            symbol='BTC/USDT',
            start_date_str='2024-01-01',
            end_date_str='2024-01-03',
            daily_investment=100.0,
            target_time_str='23:00',
            timezone='UTC',
            strategy='value_averaging',
            strategy_params={'fee_rate': 0},
        )

        if 'error' in result:
            self.fail(f"Calculator returned error: {result['error']}")

        h1 = result['history'][1]
        self.assertEqual(h1['invested'], 0.0)
        self.assertEqual(h1['roi'], 200.0)

        h2 = result['history'][2]
        self.assertTrue(h2['invested'] < 0)
        self.assertEqual(h2['roi'], 666.67)
        self.assertEqual(result['roi'], h2['roi'])
        self.assertEqual(result['total_withdrawn'], 466.67)
        self.assertEqual(result['data_quality'], 'exchange')

    def test_btc_early_history_is_labeled_synthetic(self):
        early = datetime(2010, 7, 18, 23, 0, tzinfo=timezone.utc)
        timestamp = int(early.timestamp() * 1000)
        mock_data = [[timestamp, 0.08, 0.08, 0.08, 0.08, 1000]]
        self.calculator.market_data_service.load_ohlcv_range.return_value = OhlcvRangeResult(mock_data, [])
        self.calculator.market_data_service.get_recent_candles.return_value = mock_data

        result = self.calculator.calculate_dca(
            symbol='BTC/USDT',
            start_date_str='2010-07-18',
            end_date_str='2010-07-18',
            daily_investment=100.0,
            target_time_str='23:00',
            timezone='UTC',
            strategy='standard',
            strategy_params={'fee_rate': 0},
        )

        self.assertNotIn('error', result)
        self.assertEqual(result['data_quality'], 'synthetic_and_exchange_proxy')

    def test_index_standard_dca_uses_daily_history(self):
        index_service = MagicMock()
        index_service.get_pricing_history.return_value = MarketIndexHistoryResponse(
            coverage={"complete": True, "calendar": "XHKG", "start_date": "2024-01-02", "end_date": "2024-01-04"},
            symbol="HK_HSI",
            name="Hang Seng Index",
            market="HK",
            currency="HKD",
            native_currency="HKD",
            timeframe="1d",
            source="test",
            price_basis="proxy_etf",
            pricing_symbol="02800",
            pricing_name="Tracker Fund of Hong Kong",
            pricing_currency="USD",
            is_close_only=False,
            count=3,
            data=build_ohlcv_points([
                [1704067200000, 100.0, 100.0, 100.0, 100.0, 0],
                [1704153600000, 110.0, 110.0, 110.0, 110.0, 0],
                [1704240000000, 120.0, 120.0, 120.0, 120.0, 0],
            ]),
        )
        calculator = DCAService(
            market_data_service=MagicMock(),
            sentiment_service=MagicMock(),
            index_data_service=index_service,
        )

        result = calculator.calculate_dca(
            symbol='HK_HSI',
            start_date_str='2024-01-01',
            end_date_str='2024-01-03',
            daily_investment=100.0,
            target_time_str='23:00',
            timezone='Asia/Shanghai',
            strategy='standard',
            strategy_params={'fee_rate': 0},
        )

        self.assertNotIn('error', result)
        self.assertEqual(result['asset_class'], 'index')
        self.assertEqual(result['total_days'], 3)
        self.assertEqual(result['current_price'], 120.0)
        self.assertEqual(result['price_basis'], 'proxy_etf')
        self.assertEqual(result['pricing_symbol'], '02800')
        self.assertEqual(result['pricing_currency'], 'USD')
        self.assertEqual(result['data_quality'], 'index_proxy')


@pytest.mark.parametrize("zone,day,hour,utc_hour", [
    ("America/New_York", "2026-03-08", 2, 7),
    ("America/New_York", "2026-11-01", 1, 5),
    ("Europe/London", "2026-03-29", 1, 1),
    ("Europe/London", "2026-10-25", 1, 0),
])
def test_dst_one_decision_per_local_day(zone, day, hour, utc_hour):
    start = datetime.fromisoformat(day)
    base = int(start.replace(tzinfo=timezone.utc).timestamp() * 1000)
    rows = [[base + offset * 3600000, 1, 2, 1, 2, 3] for offset in range(-24, 49)]
    frame = prepare_dca_dataset(rows, timezone=zone, start_dt_local=start, target_hour=hour, strategy="standard")
    same_day = frame[frame.local_dt.dt.date == start.date()]
    assert same_day.timestamp.tolist() == [base + utc_hour * 3600000]
    assert not frame.local_dt.dt.date.duplicated().any()


@pytest.mark.parametrize("hour,prior", [(0, "2023-12-30"), (23, "2023-12-31")])
def test_first_investment_uses_prior_utc_day_but_displays_local_date(hour, prior):
    from utils.time import to_utc
    stamp = to_utc(datetime(2024, 1, 1, hour), "Asia/Shanghai")
    rows = [[int(stamp.timestamp() * 1000), 100, 100, 100, 100, 1]]
    market, sentiment = MagicMock(), MagicMock()
    market.load_ohlcv_range.return_value = OhlcvRangeResult(rows, [])
    def load(left, right):
        assert left == datetime.fromisoformat(prior)
        assert right.date() == left.date()
        return {prior: 20}
    sentiment.get_sentiment_history.side_effect = load
    service = DCAService(market, sentiment, MagicMock())
    options = dict(symbol="BTC/USDT", start_date_str="2024-01-01", end_date_str="2024-01-01",
                   daily_investment=100, target_time_str=f"{hour:02d}:00", timezone="Asia/Shanghai",
                   strategy="fear_greed", strategy_params={"multiplier": 1, "fee_rate": 0})
    point = service.calculate_dca(**options)["history"][0]
    assert point["date"] == "2024-01-01" and point["invested"] == 160
    assert datetime.fromisoformat(point["execution_time"]) == stamp
    sentiment.get_sentiment_history.side_effect = lambda *_: {}
    assert service.calculate_dca(**options)["history"][0]["invested"] == 100


@pytest.mark.parametrize("options", [
    {"timezone": "unknown/zone"}, {"timezone": ""}, {"strategy_params": {"fee_rate": 1}},
    {"strategy_params": {"fee_rate": -0.01}}, {"strategy_params": {"fee_rate": "0.1"}},
    {"strategy_params": {"multiplier": 2}}, {"strategy": "value_averaging", "strategy_params": {"multiplier": 2}},
    {"strategy": "fear_greed", "strategy_params": {"multiplier": False}},
    {"strategy": "rsi_dynamic", "strategy_params": {"multiplier": float("nan")}},
    {"strategy": "ema_deviation", "strategy_params": {"multiplier": -2}},
    {"strategy": "ahr999", "strategy_params": {"multiplier": 101}},
    {"strategy_params": {"unexpected": 42}},
])
def test_dca_rejects_invalid_input_before_calculation(options):
    from app.contracts.tools import SimulateDcaCommand
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        SimulateDcaCommand(**options)


@pytest.mark.parametrize("symbol", ["binance:usdm:BTCUSDT", "BTC/USDT:PERPETUAL", "ETH/BTC", "BTC/USDC"])
@pytest.mark.asyncio
async def test_dca_rejects_non_usdt_spot_before_cache_and_pricing(symbol):
    from app.services.tools.app_service import ToolsAppService
    from app.application.errors import InvalidRequestError
    from app.contracts.tools import SimulateDcaCommand
    market = MagicMock()
    dca = DCAService(market, MagicMock(), MagicMock())
    service = ToolsAppService(dca, object(), object())
    with pytest.raises(InvalidRequestError, match="USDT"):
        await service.simulate_dca(SimulateDcaCommand(symbol=symbol))
    result = dca.calculate_dca(symbol=symbol, start_date_str="2024-01-01", end_date_str="2024-01-02", daily_investment=1)
    assert "USDT" in result["error"]
    market.load_ohlcv_range.assert_not_called()
