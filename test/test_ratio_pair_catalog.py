import httpx
import pytest

from app.infra.market_data.exchange import ExchangeGateway


@pytest.mark.parametrize("venue", ["binance", "okx"])
def test_cross_pair_catalog_checks_direct_and_inverse_and_caches_verified_results(venue):
    seen = []
    def handle(request):
        seen.append(request)
        if venue == "binance":
            if request.url.params["symbol"] == "ETHBTC":
                return httpx.Response(200, json={"symbols": [{"symbol": "ETHBTC", "status": "TRADING"}]})
            return httpx.Response(400, json={"code": -1121, "msg": "Invalid symbol"})
        return httpx.Response(200, json={"code": "0", "data": [{"instId": "ETH-BTC", "state": "live"}] if request.url.params["instId"] == "ETH-BTC" else []})
    with ExchangeGateway(venue, transport=httpx.MockTransport(handle)) as gateway:
        gateway._request_interval = 0
        assert gateway.has_spot_pair("BTC/ETH") is False
        assert gateway.has_spot_pair("ETH/BTC") is True
        assert gateway.has_spot_pair("BTC/ETH") is False
        assert gateway.has_spot_pair("ETH/BTC") is True
    assert len(seen) == 2


def test_catalog_transport_failure_is_not_cached_as_an_absent_pair():
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(503) if len(calls) == 1 else httpx.Response(200, json={"symbols": [{"symbol": "ETHBTC", "status": "TRADING"}]})
    with ExchangeGateway("binance", transport=httpx.MockTransport(handle)) as gateway:
        gateway._request_interval = 0
        with pytest.raises(httpx.HTTPStatusError):
            gateway.has_spot_pair("ETH/BTC")
        assert gateway.has_spot_pair("ETH/BTC") is True
    assert len(calls) == 2
