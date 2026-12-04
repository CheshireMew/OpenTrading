"""Real Windows workers must leave no hung SDK process or occupied thread."""

import asyncio
from datetime import date
from types import SimpleNamespace
import time

import pytest

from app.infra.executor import run_external_io
from app.infra.market_data import sdk_process
from app.infra.market_data.providers import AkShareProvider
from app.domain.market.history.models import Instrument
from config import settings


@pytest.fixture
def workers(monkeypatch):
    original = sdk_process.start_worker
    state = SimpleNamespace(children=[], command=None)

    def start(command, **kwargs):
        process, job = original(state.command or command, **kwargs)
        state.children.append(process)
        return process, job

    monkeypatch.setattr(sdk_process, "start_worker", start)
    yield state
    for child in state.children:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=3)


@pytest.fixture
def sdk_stub(tmp_path, workers):
    import sys

    script = tmp_path / "sdk.py"
    script.write_text(
        """import json,sys,time
assert sys.stdin.buffer.read(1)==b"1"
request=json.loads(sys.stdin.buffer.read())
if request["operation"]=="hang":time.sleep(60)
if request["operation"]=="invalid":print("invalid")
elif request["operation"]=="value-error":print(json.dumps({"ok":False,"error_type":"ValueError","error":"unsupported instrument"}))
else:print(json.dumps({"ok":True,"result":{"value":42}}))
""",
        encoding="utf-8",
    )
    workers.command = [sys.executable, "-B", str(script)]
    return workers


def test_hung_sdk_is_killed_and_the_next_acquisition_succeeds(monkeypatch, sdk_stub):
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 0.5)
    started = time.monotonic()
    with pytest.raises(TimeoutError, match="未完成"):
        sdk_process.sdk_request("hang", {})
    assert time.monotonic() - started < 2
    assert sdk_stub.children[0].poll() is not None
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 3)
    assert sdk_process.sdk_request("ok", {}) == {"value": 42}
    assert all(child.poll() is not None for child in sdk_stub.children)


@pytest.mark.asyncio
async def test_cancelling_external_work_terminates_its_real_sdk_worker(monkeypatch, sdk_stub):
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 20)
    task = asyncio.create_task(run_external_io(lambda: sdk_process.sdk_request("hang", {})))
    async with asyncio.timeout(3):
        while not sdk_stub.children:
            await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    async with asyncio.timeout(2):
        while sdk_stub.children[0].poll() is None:
            await asyncio.sleep(0.01)
    assert await run_external_io(lambda: sdk_process.sdk_request("ok", {})) == {"value": 42}


def test_invalid_sdk_output_also_releases_capacity(monkeypatch, sdk_stub):
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 3)
    for _ in range(3):
        with pytest.raises(RuntimeError, match="有效结果"):
            sdk_process.sdk_request("invalid", {})
    assert sdk_process.sdk_request("ok", {}) == {"value": 42}
    assert all(child.poll() is not None for child in sdk_stub.children)


def test_sdk_keeps_request_validation_errors_distinct_from_source_failures(monkeypatch, sdk_stub):
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 3)
    with pytest.raises(ValueError, match="unsupported instrument"):
        sdk_process.sdk_request("value-error", {})
    assert sdk_stub.children[0].poll() == 0


def test_akshare_round_trip_preserves_real_price_shape_and_contains_sdk_output(tmp_path, monkeypatch, workers):
    import os

    (tmp_path / "akshare.py").write_text(
        """import pandas as pd
def stock_zh_a_hist(symbol,period,start_date,end_date,adjust):
    print("SDK progress must stay outside the JSON result")
    return pd.DataFrame({"date":["2024-01-02","2024-01-03"],"open":[100,101],
        "high":[104,105],"low":[99,100],"close":[102,103],"volume":[200,300]})
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("PYTHONPATH", str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", ""))
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 12)
    instrument = Instrument(
        "600519.SH",
        "Moutai",
        "stock",
        "CN",
        "XSHG",
        "CNY",
        "Asia/Shanghai",
        listed_on=date(2001, 8, 27),
        metadata={"fixture": True},
    )
    result = AkShareProvider().fetch(instrument, "600519", date(2024, 1, 2), date(2024, 1, 3))
    assert result.provider == "akshare" and result.provider_symbol == "600519"
    assert [bar.close for bar in result.bars] == [102, 103]
    assert [bar.observation_date for bar in result.bars] == [date(2024, 1, 2), date(2024, 1, 3)]
    assert result.payload["raw"][0]["open"] == 100
    assert len(workers.children) == 1 and workers.children[0].poll() == 0


def test_sdk_worker_preserves_index_session_dates_and_result_flags(tmp_path, monkeypatch, workers):
    import os
    from dataclasses import asdict
    from datetime import datetime, timezone
    from app.domain.market.index_catalog import INDEX_CATALOG
    from app.infra.market_data.index_source_catalog import get_index_source_binding
    from app.infra.market_data.index_history_http import YFinanceIndexHistoryProvider

    (tmp_path / "yfinance.py").write_text(
        """import pandas as pd
class Ticker:
    def __init__(self,symbol):assert symbol=="^GSPC"
    def history(self,**kwargs):
        assert kwargs["timeout"]>0
        return pd.DataFrame({"Open":[100],"High":[104],"Low":[99],"Close":[102],"Volume":[0]},
            index=pd.DatetimeIndex(["2024-07-01"],tz="America/New_York"))
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("PYTHONPATH", str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", ""))
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 12)
    day = datetime(2024, 7, 1, tzinfo=timezone.utc)
    result = YFinanceIndexHistoryProvider().fetch_history(
        INDEX_CATALOG["US_SP500"], get_index_source_binding("US_SP500"), day, day
    )
    assert result.data == [[day.timestamp() * 1000, 100, 104, 99, 102, 0]]
    assert asdict(result)["source"] == "yfinance" and not result.is_close_only
    assert workers.children[0].poll() == 0


def test_sina_sdk_process_keeps_index_identity_and_dates(tmp_path, monkeypatch, workers):
    import os
    from datetime import datetime, timezone
    from app.domain.market.index_catalog import INDEX_CATALOG
    from app.infra.market_data.index_source_catalog import get_index_source_binding
    from app.infra.market_data.index_history_sina import SinaIndexHistoryProvider

    (tmp_path / "akshare.py").write_text(
        """import pandas as pd
def stock_hk_index_daily_sina(symbol):
    assert symbol=="HSI"
    return pd.DataFrame([{"date":"2024-01-02","open":100,"high":104,"low":99,"close":102,"volume":30}])
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("PYTHONPATH", str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", ""))
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 12)
    day = datetime(2024, 1, 2, tzinfo=timezone.utc)
    result = SinaIndexHistoryProvider().fetch_hk_history(
        INDEX_CATALOG["HK_HSI"], get_index_source_binding("HK_HSI"), day, day
    )
    assert result.data == [[day.timestamp() * 1000, 100, 104, 99, 102, 30]]
    assert result.source == "sina_hk" and workers.children[0].poll() == 0


def test_earnings_sdk_process_keeps_original_timestamps_and_currency(tmp_path, monkeypatch, workers):
    import os
    from app.infra.market_data.pine_data import PineDataClient

    (tmp_path / "yfinance.py").write_text(
        """import pandas as pd
class Ticker:
    def __init__(self,symbol):assert symbol=="AAPL"
    def get_info(self):return {"symbol":"AAPL","quoteType":"EQUITY","currency":"USD","financialCurrency":"USD","country":"United States"}
    def get_earnings_dates(self,limit,offset):
        return pd.DataFrame({"Reported EPS":[2.1],"EPS Estimate":[2]},
            index=pd.DatetimeIndex(["2024-01-02"],tz="America/New_York"))
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("PYTHONPATH", str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", ""))
    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 12)
    payload, url = PineDataClient().earnings("AAPL", date(2024, 1, 3))
    assert payload["currency"] == "USD"
    assert payload["observations"] == [
        {"date": "2024-01-02T00:00:00-05:00", "timezone": "America/New_York", "actual": 2.1, "estimate": 2.0}
    ]
    assert url.endswith("symbol=AAPL") and workers.children[0].poll() == 0


@pytest.mark.asyncio
async def test_browser_disconnect_releases_the_sdk_and_the_same_external_pool_recovers(monkeypatch, sdk_stub):
    from app.infra.market_requests import MarketReadMiddleware
    from starlette.responses import JSONResponse

    monkeypatch.setattr(settings, "MARKET_SDK_TIMEOUT_SECONDS", 20)

    async def app(scope, receive, send):
        if scope["path"].endswith("slow"):
            await run_external_io(lambda: sdk_process.sdk_request("hang", {}))
        else:
            await JSONResponse({"ok": True})(scope, receive, send)

    middleware = MarketReadMiddleware(app, 5)

    async def send(_message):
        pass

    for index in range(12):
        incoming = asyncio.Queue()
        await incoming.put({"type": "http.request", "body": b"", "more_body": False})
        scope = {"type": "http", "method": "GET", "path": "/api/v1/slow"}
        request = asyncio.create_task(middleware(scope, incoming.get, send))
        async with asyncio.timeout(3):
            while len(sdk_stub.children) <= index:
                await asyncio.sleep(0.01)
        await incoming.put({"type": "http.disconnect"})
        await asyncio.wait_for(request, 1)
        async with asyncio.timeout(2):
            while sdk_stub.children[-1].poll() is None:
                await asyncio.sleep(0.01)
    assert all(child.poll() is not None for child in sdk_stub.children)
    assert await run_external_io(lambda: sdk_process.sdk_request("ok", {})) == {"value": 42}
