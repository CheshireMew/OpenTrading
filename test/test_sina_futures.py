from datetime import date
import gzip
import json

import httpx
import pytest

from app.domain.market.history.models import Instrument
from app.infra.market_data.http import HttpPolicy, HttpxJsonTransport
from app.infra.market_data.providers import AkShareProvider
from app.infra.market_data.sina_futures import SinaFuturesHistoryClient


VALID = {"date": "2026-12-03", "open": "3687.100", "high": "3803.600", "low": "3662.900",
         "close": "3758.400", "volume": "0"}
INVALID = {"date": "2026-11-23", "open": "3538.500", "high": "3720.900", "low": "3582.700",
           "close": "3665.600", "volume": "0"}


def response(request, rows):
    day = request.url.params["_"]
    return httpx.Response(200, text="/*<script>location.href='//sina.com';</script>*/\n"
                          + f"var _S{day}=(" + json.dumps(rows) + ");")


def test_interrupted_response_retries_on_a_new_connection_and_returns_real_rows():
    calls = []
    class Interrupted(httpx.SyncByteStream):
        def __iter__(self):
            yield b"var _S"
            raise httpx.ReadTimeout("upstream stopped midway through the response")
    def serve(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(200, stream=Interrupted())
        return response(request, [VALID])
    transport = HttpxJsonTransport(HttpPolicy(timeout_seconds=.1, attempts=2, retry_delay_seconds=0),
                                   transport=httpx.MockTransport(serve), allow_compression=True)
    assert SinaFuturesHistoryClient(transport).history("GC") == [VALID]
    assert len(calls) == 2
    assert all(request.url.params["symbol"] == "GC" for request in calls)
    assert all("gzip" in request.headers["Accept-Encoding"] for request in calls)


def test_sina_compressed_response_is_decoded_before_jsonp_parsing():
    def serve(request):
        assert "gzip" in request.headers["Accept-Encoding"]
        data = response(request, [VALID]).content
        return httpx.Response(200, content=gzip.compress(data), headers={"Content-Encoding": "gzip"})
    transport = HttpxJsonTransport(transport=httpx.MockTransport(serve), allow_compression=True)
    assert SinaFuturesHistoryClient(transport).history("GC") == [VALID]


def test_invalid_envelope_is_rejected_instead_of_parsing_an_html_error_as_data():
    transport = HttpxJsonTransport(transport=httpx.MockTransport(lambda _request:
        httpx.Response(200, text="<html>request blocked</html>")))
    with pytest.raises(ValueError, match="格式无效"):
        SinaFuturesHistoryClient(transport).history("GC")


def test_bad_source_candles_are_disclosed_without_altering_their_raw_prices(monkeypatch):
    monkeypatch.setattr("app.infra.market_data.sina_futures.SinaFuturesHistoryClient",
        lambda: type("Source", (), {"history": lambda self, symbol: [INVALID, VALID]})())
    instrument = Instrument("GC1.COMEX", "Gold", "commodity", "US", "COMEX", "USD", "America/New_York")
    result = AkShareProvider()._fetch(instrument, "GC", date(2026, 11, 20), date(2026, 12, 3))
    assert len(result.bars) == 1 and result.bars[0].close == 3758.4
    assert result.payload["raw"][0]["open"] == INVALID["open"]
    assert result.payload["raw"][0]["low"] == INVALID["low"]
    assert "2026-11-23" in result.warnings[0] and "excluded 1" in result.warnings[0]


def test_all_bad_rows_fail_explicitly_instead_of_returning_empty_success(monkeypatch):
    monkeypatch.setattr("app.infra.market_data.sina_futures.SinaFuturesHistoryClient",
        lambda: type("Source", (), {"history": lambda self, symbol: [INVALID]})())
    instrument = Instrument("GC1.COMEX", "Gold", "commodity", "US", "COMEX", "USD", "America/New_York")
    with pytest.raises(ValueError, match="no valid OHLC"):
        AkShareProvider()._fetch(instrument, "GC", date(2026, 11, 20), date(2026, 12, 3))
