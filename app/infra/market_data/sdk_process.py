"""Bound third-party SDK calls, including SDK network calls without timeouts."""
from __future__ import annotations

from datetime import date, datetime
import json
from pathlib import Path
import subprocess
import sys
from threading import BoundedSemaphore
import time

from app.infra.executor import check_external_cancellation
from app.infra.worker_process import start_worker
from config import settings


_slots = BoundedSemaphore(2)
MAX_RESULT_BYTES = 32 * 1024 * 1024


def json_date(value):
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    raise TypeError(f"Unsupported SDK value: {type(value).__name__}")


def sdk_request(operation: str, payload: dict):
    timeout = float(settings.MARKET_SDK_TIMEOUT_SECONDS)
    deadline = time.monotonic() + timeout
    check_external_cancellation()
    # Do not fill every external-I/O thread waiting for an SDK process slot.
    if not _slots.acquire(timeout=min(2.0, timeout)):
        raise TimeoutError("行情数据源正在处理其他请求，请稍后重试")
    process = job = None
    try:
        check_external_cancellation()
        if time.monotonic() >= deadline:
            raise TimeoutError(f"行情数据源在 {timeout:g} 秒内未完成，请稍后重试")
        request = json.dumps({"operation": operation, "payload": payload}, default=json_date).encode("utf-8")
        process, job = start_worker(
            [sys.executable, "-B", "-m", "app.infra.market_data.sdk_worker"],
            input_payload=request, cwd=Path(__file__).resolve().parents[3],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        # start_worker has sent the managed-start gate and closed this pipe.
        process.stdin = None
        while True:
            check_external_cancellation()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"行情数据源在 {timeout:g} 秒内未完成，请稍后重试")
            try:
                output, _ = process.communicate(timeout=min(0.1, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
        check_external_cancellation()
        if len(output) > MAX_RESULT_BYTES:
            raise ValueError("行情数据源返回的数据超出大小限制")
        try:
            response = json.loads(output)
        except (ValueError, UnicodeError) as exc:
            raise RuntimeError("行情数据源进程未返回有效结果") from exc
        if not isinstance(response, dict):
            raise RuntimeError("行情数据源进程未返回有效结果")
        if process.returncode != 0 or not response.get("ok"):
            error = response.get("error") or "行情数据源进程执行失败"
            if response.get("error_type") == "ValueError":
                raise ValueError(error)
            if response.get("error_type") == "TimeoutError":
                raise TimeoutError(error)
            raise RuntimeError(error)
        if "result" not in response:
            raise RuntimeError("行情数据源进程未返回有效结果")
        return response["result"]
    finally:
        try:
            if job is not None:
                job.close()
                job = None
            if process is not None:
                if process.poll() is None:
                    process.kill()
                # Reap the worker before releasing capacity, including cancellation.
                process.communicate(timeout=5)
        finally:
            try:
                if job is not None:
                    job.close()
            finally:
                _slots.release()
