"""One FRED credential for the local settings page and both runtime processes."""
from __future__ import annotations

import os
from threading import Lock

from dotenv import dotenv_values, set_key

from config.settings import BASE_DIR


FRED_KEY_ENV = "FRED_API_KEY"
ENV_PATH = BASE_DIR / ".env"
_WRITE_LOCK = Lock()


def managed_by_environment() -> bool:
    return FRED_KEY_ENV in os.environ


def read_fred_key() -> str:
    # The scheduler lives in a separate process. Read once per refresh, not at startup.
    if managed_by_environment():
        return os.environ[FRED_KEY_ENV].strip()
    values = dotenv_values(ENV_PATH, encoding="utf-8-sig")
    return (values.get(FRED_KEY_ENV) or "").strip()


def write_fred_key(value: str) -> None:
    with _WRITE_LOCK:
        if managed_by_environment():
            raise PermissionError("FRED_API_KEY is managed by the environment")
        set_key(ENV_PATH, FRED_KEY_ENV, value, quote_mode="never")
