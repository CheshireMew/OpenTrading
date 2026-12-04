"""One read-only SDK acquisition; the parent owns persistence and the deadline."""
from __future__ import annotations

from contextlib import redirect_stdout
from dataclasses import asdict
from datetime import date, datetime
import json
import os
import sys

from app.infra.market_data.sdk_process import MAX_RESULT_BYTES, json_date


def execute(operation, payload):
    if operation == "price":
        from app.domain.market.history.models import Instrument
        from app.infra.market_data.providers import AkShareProvider, BaoStockProvider, YFinanceProvider

        instrument = dict(payload["instrument"])
        if instrument.get("listed_on"):
            instrument["listed_on"] = date.fromisoformat(instrument["listed_on"])
        provider = {"akshare": AkShareProvider, "baostock": BaoStockProvider, "yfinance": YFinanceProvider}[payload["provider"]]()
        return asdict(provider._fetch(Instrument(**instrument), payload["symbol"],
                                     date.fromisoformat(payload["start"]), date.fromisoformat(payload["end"])))
    if operation in {"index-yfinance", "index-baostock"}:
        from app.domain.market.index_catalog import IndexInstrument
        from app.infra.market_data.index_source_catalog import IndexSourceBinding
        from app.infra.market_data.index_history_http import BaostockIndexHistoryProvider, YFinanceIndexHistoryProvider

        provider = YFinanceIndexHistoryProvider() if operation == "index-yfinance" else BaostockIndexHistoryProvider()
        return asdict(provider._fetch_history(IndexInstrument(**payload["instrument"]),
            IndexSourceBinding(**payload["source"]), datetime.fromisoformat(payload["start"]),
            datetime.fromisoformat(payload["end"])))
    if operation == "index-sina":
        from app.infra.market_data.index_history_sina import SinaIndexHistoryProvider
        return asdict(SinaIndexHistoryProvider()._fetch_frame_direct(source_name=payload["source_name"],
            start_dt=datetime.fromisoformat(payload["start"]), end_dt=datetime.fromisoformat(payload["end"]),
            loader=payload["loader"], loader_kwargs=payload["loader_kwargs"]))
    if operation == "earnings":
        from app.infra.market_data.pine_data import PineDataClient
        return PineDataClient()._earnings_direct(payload["ticker"], date.fromisoformat(payload["start"]))
    raise ValueError("Unknown market SDK operation")


def main():
    if "--managed" not in sys.argv or sys.stdin.buffer.read(1) != b"1":
        return 2
    # Linux complements the Windows owner job used by start_worker.
    if sys.platform == "linux":
        import ctypes
        import signal
        owner = os.getppid()
        ctypes.CDLL(None).prctl(1, signal.SIGKILL)
        if os.getppid() != owner:
            return 2
    request = json.loads(sys.stdin.buffer.read())
    try:
        # SDK progress output must never enter the structured result stream.
        with redirect_stdout(sys.stderr):
            result = execute(request["operation"], request["payload"])
        response = json.dumps({"ok": True, "result": result}, default=json_date, allow_nan=False).encode("utf-8")
        if len(response) > MAX_RESULT_BYTES:
            raise ValueError("行情数据源返回的数据超出大小限制")
    except Exception as exc:
        error_type = "ValueError" if isinstance(exc, ValueError) else "TimeoutError" if isinstance(exc, TimeoutError) else "RuntimeError"
        response = json.dumps({"ok": False, "error_type": error_type, "error": str(exc)}).encode("utf-8")
    sys.stdout.buffer.write(response)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
