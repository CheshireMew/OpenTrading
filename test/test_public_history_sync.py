from datetime import datetime, timedelta, timezone
import gzip
import io
import json
import lzma
import zipfile

import httpx
import pyarrow.parquet as pq
import pytest
from sqlalchemy import select

from app.application.errors import InvalidRequestError
from app.infra.db.schema import KlineArchiveSegment
from app.infra.market_data.exchange import ExchangeGateway, MarketDataError
from app.infra.market_data.public_history import MINUTE, PublicHistory
from app.infra.market_data.public_quotes import RECORD, dukascopy, histdata
from app.infra.persistence.market.kline_store import KlineStore
from app.services.market.app_service_support import validate_market_request
from app.services.market.history_query_service import _validate_history
from app.services.market.market_data_service import MarketDataService
from app.services.market.public_history_sync import PublicHistorySync, align_bids

START = datetime(2025, 1, 1, tzinfo=timezone.utc)
T = int(START.timestamp()*1000)


def polo(t):
    return ["95", "112", "100", "105", "317", "3", "0", "0", 2, t, "105", "MINUTE_1", t, t+MINUTE-1]


def test_poloniex_pages_by_time_through_empty_pages_and_deduplicates():
    calls = []

    def reply(req):
        assert req.url.path == "/markets/BTC_USDT/candles"
        params = req.url.params
        calls.append((int(params["startTime"]), int(params["endTime"])))
        assert params["interval"] == "MINUTE_1"
        return httpx.Response(200, json=[] if len(calls) == 1 else [polo(T+501*MINUTE), polo(T+500*MINUTE)]*2)

    feed = PublicHistory(transport=httpx.MockTransport(reply))
    rows = feed.crypto("poloniex", "BTC/USDT", "1m", T, T+502*MINUTE)
    assert calls == [(T, T+500*MINUTE-1), (T+500*MINUTE, T+502*MINUTE-1)]
    assert rows == [[T+i*MINUTE, 100, 112, 95, 105, 3] for i in (500, 501)]
    feed.close()


@pytest.mark.parametrize("source,payload", [
    ("kucoin", {"code": "200000", "data": [[str(T//1000), "100", "105", "112", "95", "3", "317"]]}),
    ("binance_us", [[T, 100, 112, 95, 105, 3, T+MINUTE-1]]),
    ("okx", {"code": "0", "data": [[T, 100, 112, 95, 105, 3, 317, 0, "1"],
                                    [T+MINUTE, 100, 112, 95, 105, 3, 317, 0, "0"]]}),
])
def test_base_volume_and_close_flags(source, payload):
    feed = PublicHistory(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=payload)))
    assert feed.crypto(source, "BTC/USDT", "1m", T, T+MINUTE*2) == [[T, 100, 112, 95, 105, 3]]
    feed.close()


def test_gate_archive_and_bad_poloniex_ohlc():
    def reply(req):
        if "gatedata" in req.url.host:
            return httpx.Response(200, content=gzip.compress(f"{T//1000},3,105,112,95,100\n".encode()))
        broken = polo(T)
        broken[0] = "130"
        return httpx.Response(200, json=[broken])

    feed = PublicHistory(transport=httpx.MockTransport(reply))
    assert feed.crypto("gate", "BTC/USDT", "1m", T, T+MINUTE) == [[T, 100, 112, 95, 105, 3]]
    with pytest.raises(MarketDataError):
        feed.crypto("poloniex", "BTC/USDT", "1m", T, T+MINUTE)
    feed.close()


def test_rate_limit_stops_only_that_source():
    hosts = []

    def reply(request):
        hosts.append(request.url.host)
        if request.url.host == "api.poloniex.com":
            return httpx.Response(429)
        return httpx.Response(200, json={"code": "0", "data": []})

    feed = PublicHistory(transport=httpx.MockTransport(reply))
    with pytest.raises(httpx.HTTPStatusError):
        feed.crypto("poloniex", "BTC/USDT", "1m", T, T+MINUTE)
    with pytest.raises(MarketDataError):
        feed.crypto("poloniex", "BTC/USDT", "1m", T, T+MINUTE)
    assert not feed.crypto("okx", "BTC/USDT", "1m", T, T+MINUTE)
    assert hosts == ["api.poloniex.com", "www.okx.com"]
    feed.close()


def test_fallback_archived_only_in_hole_and_reread_without_requests(installed_database_runtime):
    calls = []

    def reply(req):
        calls.append(req.url.host)
        if req.url.host == "api.poloniex.com":
            return httpx.Response(200, json=[polo(T), polo(T+MINUTE)])
        if req.url.host == "www.okx.com":
            return httpx.Response(200, json={"code": "0", "data": []})
        if req.url.host == "api.kucoin.com":
            return httpx.Response(200, json={"code": "200000", "data": []})
        if "gatedata" in req.url.host:
            return httpx.Response(404)
        return httpx.Response(200, json=[])

    service = PublicHistorySync(installed_database_runtime, client=PublicHistory(transport=httpx.MockTransport(reply)))
    original = [[T, 100, 110, 98, 104, 2], [T+2*MINUTE, 104, 108, 90, 92, 5]]
    service.store.save("BTC/USDT", "1m", original)
    args = ("BTC/USDT", START, START+timedelta(minutes=3))
    assert service.sync(*args)["saved"] == 0
    assert service.store.get_range("BTC/USDT", "1m", T, T+3*MINUTE) == original
    result = service.sync(*args, apply=True)
    assert calls[0] == "data-api.binance.vision" and calls[-1] == "api.poloniex.com"
    assert result["saved"] == 1 and result["candidates_by_source"] == {"poloniex": 1}
    with installed_database_runtime.session_scope() as session:
        seg = session.scalar(select(KlineArchiveSegment))
        meta = pq.ParquetFile(service.store.archive._segment_path(seg)).schema_arrow.metadata
        assert json.loads(meta[b"opentrading.source"])["cross_venue_supplement"]
        assert meta[b"source_exchange"] == b"poloniex"
    calls.clear()
    assert service.sync(*args, apply=True)["cached"] == 3
    assert not calls
    assert service.store.get_range("BTC/USDT", "1m", T, T+3*MINUTE) == [
        original[0], [T+MINUTE, 100, 112, 95, 105, 3], original[1]]
    service.close()


def test_no_perp_fallback_or_replacement_on_failure(installed_database_runtime):
    calls = []

    def reply(req):
        calls.append(req.url.host)
        return httpx.Response(200, json=[]) if "fapi" in req.url.path else httpx.Response(403)

    service = PublicHistorySync(installed_database_runtime, client=PublicHistory(transport=httpx.MockTransport(reply)))
    end = START+timedelta(minutes=3)
    assert service.sync("BTC/USDT:PERPETUAL", START, end, apply=True)["status"] == "partial"
    assert len(calls) == 1
    with pytest.raises(ValueError):
        service.sync("BTC/USDT:PERPETUAL", START, end, source="poloniex")
    spot = service.sync("BTC/USDT", START, end, apply=True)
    assert spot["saved"] == 0 and spot["warnings"] and len(calls) == 2
    service.close()


def test_qualified_history_only_with_separate_storage(installed_database_runtime, monkeypatch):
    market = MarketDataService(exchange_gateway=ExchangeGateway(),
                               kline_store=KlineStore(database_runtime=installed_database_runtime))
    symbol = "poloniex:BTC/USDT"
    _validate_history(symbol, "1m")
    with pytest.raises(InvalidRequestError):
        validate_market_request(symbol, "1m")

    def reply(req):
        assert req.url.host == "api.poloniex.com"
        return httpx.Response(200, json=[polo(T+i*MINUTE) for i in range(5)])

    monkeypatch.setattr("app.services.market.market_data_service.PublicHistory",
                        lambda: PublicHistory(transport=httpx.MockTransport(reply)))
    result = market.load_ohlcv_range(symbol, "1m", START, START+timedelta(minutes=5, milliseconds=-1), strict=True)
    assert result.complete and len(result.rows) == 5
    assert market.get_history_data(symbol, "5m", T+5*MINUTE, 1) == [[T, 100, 112, 95, 105, 15]]
    assert market.get_history_data("BTC/USDT", "1m", T+5*MINUTE, 5) == []
    market.close()


def test_bid_clocks_conflicts_and_closed_minutes():
    downloads = []

    def reply(req):
        if req.url.host == "datafeed.dukascopy.com":
            active = RECORD.pack(0, 100000, 105000, 95000, 112000, 3)
            closed = RECORD.pack(60, 105000, 105000, 105000, 105000, 0)
            return httpx.Response(200, content=lzma.compress(active+closed))
        if req.method == "GET":
            return httpx.Response(200, text='<form id="file_down" action="/get.php"><input name="fxpair" '
                                           'value="XAUUSD"><input name="timeframe" value="M1"></form>')
        downloads.append(req.url.path)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("DAT_ASCII_XAUUSD_M1_2024.csv", "20241231 190000;100;112;95;105;0\n"
                       "20241231 190100;110;112;99;105;0\n20241231 190100;109;112;99;105;0\n")
        return httpx.Response(200, content=buf.getvalue())

    feed = PublicHistory(transport=httpx.MockTransport(reply))
    rows = histdata(feed, "XAUUSD", T, T+2*MINUTE)
    assert not histdata(feed, "XAUUSD", T-2*MINUTE, T)
    assert downloads == ["/get.php"]
    assert rows == dukascopy(feed, "XAUUSD", T) == [[T, 100, 112, 95, 105, 0]]
    assert align_bids({T: rows[0]}, rows) is None
    bars = [[T+i*MINUTE, i+1, i+2, i+1, i+2, 0] for i in range(120)]
    assert align_bids({r[0]+60*MINUTE: r for r in bars}, bars) == 60*MINUTE
    feed.close()
