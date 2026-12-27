import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from app.contracts.dto.market_catalog import MarketIndexHistoryResponse
from app.contracts.market_history import build_ohlcv_points
from app.services.tools.pair_compare_service import PairCompareService
from app.services.tools.app_service import ToolsAppService
from app.contracts.tools import ComparePairsCommand
from app.application.errors import InvalidRequestError
from app.market_http import MarketReadMiddleware
from app.services.market.history_range_coordinator import OhlcvRangeResult


@pytest.mark.asyncio
@pytest.mark.parametrize("symbol", ["QQQB", "qqqb/usdt", "binance:spot:QQQBUSDT"])
async def test_compare_app_accepts_exchange_listings_outside_configured_favorites(symbol):
    market = MagicMock()
    market.symbol_routing.gateway_for_symbol.return_value.has_spot_pair.return_value = False
    market.load_ohlcv_range.return_value = OhlcvRangeResult([
        [1704067200000, 100, 110, 90, 105, 10],
        [1704153600000, 105, 120, 100, 115, 10],
    ], [])
    app = ToolsAppService(MagicMock(), PairCompareService(market, MagicMock()))

    result = await app.compare_pairs(ComparePairsCommand(symbol_a="BTC", symbol_b=symbol, days=7, timeframe="1h"))

    assert result["symbol_a"] == "BTC/USDT"
    assert result["symbol_b"] in {"QQQB/USDT", "binance:spot:QQQBUSDT"}
    assert result["timeframe"] == "1h"
    assert result["statistics"]["aligned_points"] == 2
    assert len(result["ratio_ohlc"]) == 2
    assert market.load_ohlcv_range.call_args_list[1].args[0] == result["symbol_b"]


@pytest.mark.parametrize("left,right", [("BTC", "BTC/USDT"), (" btc ", "BTC"), ("BTC", "binance:spot:BTCUSDT"), ("hk_hsi", "HK_HSI")])
def test_compare_app_rejects_two_names_for_the_same_asset(left, right):
    app = ToolsAppService(MagicMock(), MagicMock())
    with pytest.raises(InvalidRequestError, match="两个标的不能相同"):
        app._validate_compare(ComparePairsCommand(symbol_a=left, symbol_b=right))


@pytest.mark.parametrize(
    ("timeframe", "dates"),
    [("1w", ["2024-01-29"]), ("1M", ["2024-01-01", "2024-02-01"])],
    ids=["monday-week", "calendar-month"],
)
def test_compare_calendar_buckets_cross_february(timeframe, dates):
    start = datetime(2024, 1, 31, tzinfo=timezone.utc)
    rows = [
        [int((start + timedelta(minutes=5 * i)).timestamp() * 1000), 100, 102, 99, 101, 1]
        for i in range(3 * 24 * 12)
    ]
    market = MagicMock()
    market.symbol_routing.gateway_for_symbol.return_value.has_spot_pair.return_value = False
    service = PairCompareService(market, MagicMock())
    native_rows = service._aggregate_klines(rows, timeframe)
    market.load_ohlcv_range.return_value = OhlcvRangeResult(native_rows, [])

    result = service.compare_pairs("BTC", "ETH", days=3, timeframe=timeframe)

    assert "error" not in result
    actual = [datetime.fromtimestamp(row["time"], timezone.utc).strftime("%Y-%m-%d") for row in result["data_a"]]
    assert actual == dates
    assert [row["time"] for row in result["data_b"]] == [row["time"] for row in result["data_a"]]
    assert result["statistics"]["aligned_points"] == len(dates)
    assert [call.args[1] for call in market.load_ohlcv_range.call_args_list] == [timeframe, timeframe, "1m", "1m"]


def test_compare_index_symbols_uses_index_history():
    index_service = MagicMock()
    index_service.get_instrument.side_effect = lambda symbol: object() if symbol in {"HK_HSI", "US_SP500"} else None
    index_service.get_history.side_effect = lambda **kwargs: MarketIndexHistoryResponse(
            coverage={"complete": True, "calendar": "XHKG", "start_date": "2024-01-02", "end_date": "2024-01-04"},
        symbol=kwargs["symbol"],
        name=kwargs["symbol"],
        market="test",
        currency="USD",
        native_currency="USD",
        timeframe="1d",
        source="test",
        price_basis="index",
        count=2,
        data=build_ohlcv_points([
            [1704067200000, 100.0, 110.0, 90.0, 105.0, 0],
            [1704153600000, 105.0, 120.0, 100.0, 115.0, 0],
        ])
        if kwargs["symbol"] == "HK_HSI"
        else build_ohlcv_points([
            [1704067200000, 10.0, 11.0, 9.0, 10.5, 0],
            [1704153600000, 10.5, 12.0, 10.0, 11.5, 0],
        ]),
    )

    service = PairCompareService(market_data_service=MagicMock(), index_data_service=index_service)
    result = service.compare_pairs("HK_HSI", "US_SP500", days=7, timeframe="1h")

    assert "error" not in result
    assert result["symbol_a"] == "HK_HSI"
    assert result["symbol_b"] == "US_SP500"
    assert result["timeframe"] == "1d"
    assert result["ratio_symbol"] == "HK_HSI/US_SP500"
    assert len(result["ratio_ohlc"]) == 2
    assert result["statistics"]["aligned_points"] == 2
    assert result["statistics"]["symbol_a_return_pct"] == result["statistics"]["symbol_b_return_pct"]
    assert result["statistics"]["excess_return_pct"] == 0


def test_closed_history_window_excludes_the_open_base_candle():
    start, end = PairCompareService._closed_history_window(
        7,
        "5m",
        now=datetime(2026, 8, 24, 10, 7, 42, tzinfo=timezone.utc),
    )

    assert end == datetime(2026, 8, 24, 10, 5, tzinfo=timezone.utc)
    assert start == datetime(2026, 8, 17, 10, 5, tzinfo=timezone.utc)
    assert int(end.timestamp() * 1000) % (5 * 60 * 1000) == 0


def test_native_daily_index_history_excludes_the_current_utc_day():
    indexes = MagicMock()
    indexes.get_history.return_value = MarketIndexHistoryResponse(
        symbol="US_SP500", name="S&P 500", market="US", currency="USD", native_currency="USD",
        timeframe="1d", source="test", price_basis="index", count=0, data=[],
        coverage={"complete": True, "calendar": "XNYS", "start_date": "2026-11-23", "end_date": "2026-11-25"},
    )
    service = PairCompareService(MagicMock(), indexes)
    window = service._closed_history_window(3, "1d", now=datetime(2026, 11, 26, 10, tzinfo=timezone(timedelta(hours=8))))
    service._fetch_history({"asset_class": "index", "symbol": "US_SP500"}, *window, "1d")
    assert indexes.get_history.call_args.kwargs["start_date"] == "2026-11-23"
    assert indexes.get_history.call_args.kwargs["end_date"] == "2026-11-25"


def test_compare_hides_internal_history_errors():
    market_service = MagicMock()
    market_service.load_ohlcv_range.side_effect = RuntimeError(
        "BTC/USDT 5m missing_range end=1787537220000"
    )
    service = PairCompareService(
        market_data_service=market_service,
        index_data_service=MagicMock(),
    )

    result = service.compare_pairs("BTC", "ETH", days=7, timeframe="1h")

    assert result == {"error": "对比所需行情暂时不完整，请稍后重试"}


@pytest.mark.parametrize("left,right,inverse", [("ETH", "BTC", False), ("BTC", "ETH", True)])
def test_native_cross_pair_is_loaded_directly_or_inverted_with_high_low_exchanged(left, right, inverse):
    market = MagicMock()
    gateway = market.symbol_routing.gateway_for_symbol.return_value
    gateway.has_spot_pair.side_effect = lambda pair: pair == "ETH/BTC"
    stamp = 1704067200000
    native = [[stamp, .05, .07, .04, .06, 1], [stamp + 3600000, .06, .08, .05, .07, 1]]
    prices = [[stamp, 100, 110, 90, 105, 1], [stamp + 3600000, 105, 120, 100, 115, 1]]
    market.load_ohlcv_range.side_effect = lambda symbol, *_: OhlcvRangeResult(native if symbol == "binance:spot:ETHBTC" else prices, [])
    result = PairCompareService(market, MagicMock()).compare_pairs(left, right)
    assert "error" not in result
    assert result["ratio_price_basis"] == ("inverse_exchange_pair" if inverse else "exchange_pair")
    assert result["ratio_source_symbol"] == "ETH/BTC"
    assert result["ratio_source_exchange"] == "binance"
    point = result["ratio_ohlc"][0]
    expected = {"open": 20, "high": 25, "low": 1 / .07, "close": 1 / .06} if inverse else dict(zip(("open", "high", "low", "close"), native[0][1:5]))
    for key, value in expected.items():
        assert point[key] == pytest.approx(value)
    assert market.load_ohlcv_range.call_args_list[-1].args[0] == "binance:spot:ETHBTC"
    assert all(call.args[1] == "1h" for call in market.load_ohlcv_range.call_args_list)
    assert gateway.has_spot_pair.call_args_list[0].args[0] == f"{left}/{right}"


def test_synthetic_ratio_aggregates_only_aligned_price_observations():
    service = PairCompareService(object(), object())
    left = [[0, 100, 180, 40, 120, 1], [60000, 130, 150, 80, 90, 1], [120000, 110, 120, 90, 100, 1]]
    right = [[stamp, 10, 100, 1, 10, 1] for stamp in (0, 60000, 120000)]
    assert service._calculate_ratio_ohlc(left, right, "5m") == [{"time": 0, "open": 10, "high": 13, "low": 9, "close": 10}]
    assert service._calculate_ratio_ohlc(left, right[::2], "5m") == [{"time": 0, "open": 10, "high": 12, "low": 10, "close": 10}]


def test_ratio_sampling_stays_bounded_for_long_api_windows():
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    assert PairCompareService._ratio_sample_timeframe(start, start + timedelta(days=90), "1d") == "1m"
    assert PairCompareService._ratio_sample_timeframe(start, start + timedelta(days=3650), "1d") == "1h"
    with pytest.raises(ValueError, match="150000"):
        PairCompareService._ratio_sample_timeframe(start, start + timedelta(days=3650), "5m")


@pytest.mark.asyncio
async def test_compare_rejects_excessive_history_before_submitting_work():
    compare = MagicMock()
    service = ToolsAppService(object(), compare)
    with pytest.raises(InvalidRequestError, match="150000"):
        await service.compare_pairs(ComparePairsCommand(days=3650, timeframe="5m"))
    compare.compare_pairs.assert_not_called()
    assert service._validate_compare(ComparePairsCommand(days=3650, timeframe="1h")) == ("BTC", "ETH")


@pytest.mark.asyncio
async def test_tool_queue_rejects_excess_work_and_releases_timed_out_slots(monkeypatch):
    from app.exceptions import AppError
    from config import settings

    monkeypatch.setattr(settings, "BLOCKING_TOOL_MAX_WORKERS", 1)
    monkeypatch.setattr(settings, "TOOL_REQUEST_TIMEOUT_SECONDS", 0.15)
    service = ToolsAppService(object(), object())
    started = asyncio.Queue()
    stopped = []

    async def work():
        started.put_nowait(True)
        try:
            await asyncio.Event().wait()
        finally:
            stopped.append(True)

    pending = [asyncio.create_task(service._shared_request(key, work)) for key in ("a", "b")]
    for _ in pending:
        await asyncio.wait_for(started.get(), 1)
    with pytest.raises(AppError) as busy:
        await service._shared_request("c", work)
    assert busy.value.status_code == 429
    errors = await asyncio.gather(*pending, return_exceptions=True)
    assert [error.status_code for error in errors] == [504, 504]
    assert stopped == [True, True]
    assert await service._shared_request("c", lambda: asyncio.sleep(0, result={"ok": True})) == {"ok": True}


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["compare_pairs", "dca_simulate"])
async def test_tool_post_disconnect_stops_last_reader(endpoint):
    service = ToolsAppService(object(), object())
    started, stopped = asyncio.Event(), asyncio.Event()
    request = {"type": "http.request", "body": b"{}"}
    body = [request]

    async def receive():
        if body:
            return body.pop()
        await started.wait()
        return {"type": "http.disconnect"}

    async def work():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    async def handler(scope, read, send):
        assert await read() == request
        await service._shared_request("pending", work)

    async def send(message):
        pytest.fail(f"unexpected response after disconnect: {message}")

    scope = {"type": "http", "method": "POST", "path": f"/api/v1/tools/{endpoint}"}
    await asyncio.wait_for(MarketReadMiddleware(handler, 30)(scope, receive, send), 2)
    await asyncio.wait_for(stopped.wait(), 1)
    assert not service._reads.tasks
