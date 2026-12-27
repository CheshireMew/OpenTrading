from __future__ import annotations

import json
import asyncio
import threading
import io
import time
import urllib.error

import pytest
from fastapi import Request, Response

from app.dependencies import get_binance_account_service
from app.exceptions import AppError
from app.routers.config_router import _require_private_account
from app.services.binance_account_service import BinanceAccountService, MARKETS, PERMISSIONS, WRITE_FLAGS
from app.contracts.dto.config import BinanceAccountUpdateRequest
from config import settings

KEY = "fixture-key-never-return-this-complete-value"
SECRET = "fixture-secret-never-log-or-return-this-value"


class BinanceFixture:
    def __init__(self, now):
        self.now, self.calls = now, []
        self.permission = {"enableReading": True, **dict.fromkeys(WRITE_FLAGS, False)}
        self.fail = False

    def __call__(self, market, path, params, credentials):
        self.calls.append((market, path, dict(params)))
        if path.endswith("/time"):
            assert credentials is None
            return {"serverTime": self.now}
        assert credentials["apiKey"] == KEY and credentials["apiSecret"] == SECRET
        if path == PERMISSIONS:
            return self.permission.copy()
        assert path == MARKETS[market][2]  # No trading, balance or ledger endpoints.
        if params["symbol"] not in ("BTCUSDC", "龙虾USDT"):
            if self.fail:
                raise AppError("读取失败", status_code=502)
            return []
        rows = [dict(id=1, orderId=10, time=self.now-360000, price="100", qty=".002", side="BUY", positionSide="LONG", realizedPnl="0"),
                dict(id=2, orderId=11, time=self.now-120000, price="103", qty=".002", side="SELL", positionSide="LONG", realizedPnl=".006")]
        return [r for r in rows if params["startTime"] <= r["time"] <= params["endTime"]]


@pytest.fixture
def account_service(tmp_path, monkeypatch):
    now = int(time.time()*1000)
    monkeypatch.setattr("app.services.binance_account_service.time.time", lambda: now/1000)
    transport = BinanceFixture(now)
    service = BinanceAccountService(tmp_path / "private/account.json", tmp_path / "private/cache", transport=transport)
    return service, transport


def configure(service):
    return service.save_config({"apiKey": KEY, "apiSecret": SECRET, "markets": ["usdm"]})


@pytest.mark.asyncio
async def test_history_cancellation_stops_after_current_window_and_keeps_config_responsive(account_service, monkeypatch):
    service, _ = account_service
    configure(service)
    started, release, stopped = threading.Event(), threading.Event(), threading.Event()
    windows = []
    original = service.history

    def load(*args):
        try:
            return original(*args)
        finally:
            stopped.set()

    def read_window(*args):
        windows.append(args[1])
        started.set()
        release.wait(4)
        return []

    monkeypatch.setattr(service, "history", load)
    monkeypatch.setattr(service, "_window", read_window)
    reading = asyncio.create_task(service.history_async("BTCUSDT", 90))
    try:
        assert await asyncio.to_thread(started.wait, 2)
        assert (await asyncio.wait_for(asyncio.to_thread(service.read_config), 1))["readOnly"]
        reading.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reading
        await asyncio.sleep(0)
    finally:
        release.set()
    assert await asyncio.to_thread(stopped.wait, 2)
    assert windows == ["BTCUSDT"]
    assert not list(service.cache_dir.rglob("*.json"))


def test_history_does_not_publish_a_superseded_account(account_service, monkeypatch):
    service, _ = account_service
    configure(service)

    def change_account(*args):
        service.save_config({"apiKey": "", "apiSecret": ""})
        return []

    monkeypatch.setattr(service, "_window", change_account)
    with pytest.raises(AppError, match="账户设置已更改"):
        service.history("BTCUSDT", 90)
    assert not service.read_config()["configured"]
    assert not list(service.cache_dir.rglob("*.json"))


def test_private_config_and_history_api_roundtrip(api_harness, account_service, caplog):
    service, transport = account_service
    client = api_harness["client"]
    client.app.dependency_overrides[get_binance_account_service] = lambda: service
    result = client.put("/api/v1/binance-account", json={"apiKey": KEY, "apiSecret": SECRET, "markets": ["usdm"]})
    assert result.status_code == 200 and result.json()["readOnly"] is True
    assert result.headers["cache-control"] == "no-store"
    assert KEY not in result.text and SECRET not in result.text
    assert "apiKey" not in result.json() and "apiSecret" not in result.json()
    checked = client.get("/api/v1/binance-account/check")
    assert checked.json()["readOnly"] is True
    response = client.get("/api/v1/binance-trades", params={"symbol": "BTCUSDT", "days": 30})
    assert response.status_code == 200 and response.json()["complete"] is True
    assert response.headers["cache-control"] == "no-store"
    trades = response.json()["trades"]
    assert len(trades) == 2 and all(t["symbol"] == "BTCUSDC" and t["market"] == "usdm" for t in trades)
    assert trades[1]["side"] == "SELL" and trades[1]["price"] == 103
    assert trades[1]["realizedPnl"] == .006
    count = len(transport.calls)
    assert client.get("/api/v1/binance-trades?symbol=BTCUSDT&days=30").json()["trades"] == trades
    assert len(transport.calls) == count  # Completed and empty coverage both cache.
    assert KEY not in caplog.text and SECRET not in caplog.text
    for path in service.cache_dir.rglob("*.json"):
        assert KEY not in path.read_text() and SECRET not in path.read_text()


def test_chinese_pair_chart_executions(api_harness, account_service):
    service, transport = account_service
    configure(service)
    client = api_harness["client"]
    client.app.dependency_overrides[get_binance_account_service] = lambda: service
    response = client.get("/api/v1/binance-trades", params={"symbol": "龙虾USDT", "days": 7})
    assert response.status_code == 200
    result = response.json()
    assert result["symbol"] == "龙虾USDT" and result["complete"]
    assert result["sources"] == ["usdm:龙虾USDT"]
    assert [row["id"] for row in result["trades"]] == ["usdm:龙虾USDT:1", "usdm:龙虾USDT:2"]
    count = len(transport.calls)
    assert service.history("龙虾/usdt", 7)["trades"] == result["trades"]
    for invalid in ("龙/虾USDT", "龙虾//USDT", "../龙虾USDT", "龙虾BTC", "龙" * 25 + "USDT"):
        with pytest.raises(AppError):
            service.history(invalid)
    assert len(transport.calls) == count


def test_rejects_non_read_only_keys_and_preserves_previous_pair(account_service):
    service, transport = account_service
    configure(service)
    before = service.config_path.read_bytes()
    transport.permission["enableFutures"] = True
    with pytest.raises(AppError, match="仅开启读取权限"):
        configure(service)
    assert service.config_path.read_bytes() == before
    with pytest.raises(AppError, match="同时填写"):
        service.save_config({"apiKey": "replacement", "apiSecret": None, "markets": ["usdm"]})
    transport.permission["enableFutures"] = False
    transport.permission["enableUnknownFutureTradingPermission"] = True
    with pytest.raises(AppError, match="仅开启读取权限"):
        configure(service)


@pytest.mark.parametrize("flag", sorted(WRITE_FLAGS) + ["canTrade", "enableUnknownFutureTradingPermission"])
def test_every_write_permission_is_rejected_before_saving_or_reading_trades(account_service, flag):
    service, transport = account_service
    transport.permission[flag] = True
    with pytest.raises(AppError, match="仅开启读取权限"):
        configure(service)
    assert not service.config_path.exists()
    assert not any(path.endswith("userTrades") for _, path, _ in transport.calls)


@pytest.mark.parametrize("value", [None, 0, "false"])
def test_missing_or_non_boolean_write_permissions_cannot_pass_verification(account_service, value):
    service, transport = account_service
    if value is None:
        transport.permission.pop("enableFutures")
    else:
        transport.permission["enableFutures"] = value
    with pytest.raises(AppError):
        configure(service)
    assert not service.config_path.exists()


def test_refresh_rechecks_permissions_and_stops_before_reading_trades(account_service):
    service, transport = account_service
    configure(service)
    service.history("BTCUSDT", 7)
    count = len(transport.calls)
    transport.permission["enableSpotAndMarginTrading"] = True
    with pytest.raises(AppError, match="仅开启读取权限"):
        service.history("BTCUSDT", 7, True)
    assert transport.calls[count:] == [("spot", PERMISSIONS, {})]
    assert service.read_config()["readOnly"] is False
    transport.permission["enableSpotAndMarginTrading"] = False
    assert service.check_connection()["readOnly"] is True
    assert service.history("BTCUSDT", 7, True)["complete"] is True


def test_partial_source_failure_is_visible_and_does_not_erase_success(account_service):
    service, transport = account_service
    configure(service)
    transport.fail = True
    value = service.history("BTCUSDT", 7)
    assert not value["complete"] and value["warnings"]
    assert len(value["trades"]) == 2


def test_history_display_range_is_saved_and_used_as_the_api_default(api_harness, account_service):
    service, _ = account_service
    configure(service)
    client = api_harness["client"]
    client.app.dependency_overrides[get_binance_account_service] = lambda: service
    response = client.put("/api/v1/binance-account", json={"markets": ["usdm"], "historyDays": 7})
    assert response.status_code == 200 and response.json()["historyDays"] == 7
    assert service.read_config()["historyDays"] == 7
    result = client.get("/api/v1/binance-trades?symbol=BTCUSDT").json()
    assert result["end"] - result["start"] == 7*86400000
    service.save_config({"markets": ["usdm"]})
    assert service.read_config()["historyDays"] == 7
    stored = json.loads(service.config_path.read_text())
    assert stored["apiKey"] == KEY and stored["apiSecret"] == SECRET


def test_refresh_merges_new_fills_without_duplicates(account_service):
    service, transport = account_service
    configure(service)
    first = service.history("BTCUSDT", 7)
    count = len(transport.calls)
    second = service.history("BTCUSDT", 7, True)
    assert first["trades"] == second["trades"] and len(second["trades"]) == 2
    assert len(transport.calls) > count
    recent = [params for _, path, params in transport.calls[count:] if path.endswith("userTrades")]
    assert all(params["startTime"] >= transport.now-5*60000 for params in recent)


def test_dense_timestamp_pagination_does_not_mix_id_and_time_filters(tmp_path):
    def transport(market, path, params, credentials):
        if path.endswith("/time"):
            return {"serverTime": 1}
        if "fromId" in params:
            assert "startTime" not in params and "endTime" not in params
            first = params["fromId"]
            return [dict(id=i, time=7) for i in range(first, min(first+1000, 2501))]
        return [dict(id=i, time=7) for i in range(1000)]
    service = BinanceAccountService(tmp_path / "config.json", tmp_path / "cache", transport=transport)
    rows = service._window("usdm", "BTCUSDT", 7, 7, {"apiKey": KEY, "apiSecret": SECRET})
    assert len(rows) == len({r["id"] for r in rows}) == 2501


def test_private_endpoints_block_public_mode_and_foreign_origins(api_harness, account_service, monkeypatch):
    service, transport = account_service
    client = api_harness["client"]
    client.app.dependency_overrides[get_binance_account_service] = lambda: service
    response = client.get("/api/v1/binance-account", headers={"Origin": "https://example.com"})
    assert response.status_code == 403 and not transport.calls
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    for path in ("/api/v1/binance-account", "/api/v1/binance-account/check", "/api/v1/binance-trades?symbol=BTCUSDT"):
        assert client.get(path).status_code == 404
    assert not transport.calls
    monkeypatch.setattr(settings, "PUBLIC_SITE", False)
    remote = Request({"type": "http", "client": ("192.0.2.10", 123), "headers": [], "method": "GET", "path": "/", "query_string": b""})
    with pytest.raises(AppError) as error:
        _require_private_account(remote, Response())
    assert error.value.status_code == 403


def test_validation_and_secret_repr_do_not_echo_input(api_harness, account_service):
    service, _ = account_service
    client = api_harness["client"]
    client.app.dependency_overrides[get_binance_account_service] = lambda: service
    payload = BinanceAccountUpdateRequest(apiKey=KEY, apiSecret=SECRET, markets=["usdm"])
    assert KEY not in repr(payload) and SECRET not in repr(payload)
    response = client.put("/api/v1/binance-account", json={"apiKey": [KEY], "apiSecret": SECRET, "markets": ["usdm"]})
    assert response.status_code == 422
    assert KEY not in response.text and SECRET not in response.text
    assert not service.config_path.exists()


def test_clear_credential_status_does_not_return_or_use_old_secret(account_service):
    service, transport = account_service
    configure(service)
    status = service.save_config({"apiKey": "", "apiSecret": "", "markets": ["usdm"]})
    assert not status["configured"] and not status["apiSecretSet"]
    count = len(transport.calls)
    with pytest.raises(AppError):
        service.history("BTCUSDT")
    assert len(transport.calls) == count


def test_upstream_errors_never_propagate_signed_url_or_key_values(tmp_path, monkeypatch):
    def fail(request, **kwargs):
        assert request.method == "GET"
        assert request.headers.get("X-mbx-apikey") == KEY
        raise urllib.error.HTTPError(request.full_url, 401, SECRET, {},
                                     io.BytesIO(json.dumps({"code": -2015, "msg": KEY+SECRET}).encode()))
    monkeypatch.setattr("urllib.request.urlopen", fail)
    service = BinanceAccountService(tmp_path / "config.json", tmp_path / "cache")
    with pytest.raises(AppError) as result:
        service._wire("spot", PERMISSIONS, {}, {"apiKey": KEY, "apiSecret": SECRET})
    assert KEY not in str(result.value) and SECRET not in str(result.value)
    assert "signature" not in str(result.value)
