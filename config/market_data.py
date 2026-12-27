from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from config.fred import FRED_KEY_ENV, read_fred_key
from config.settings import AppSettings, settings as runtime_settings

TIINGO_TOKEN_ENV = "TIINGO_API_TOKEN"


class ConfigurationError(ValueError):
    """Raised when a command requires configuration that is not available."""


@dataclass(frozen=True, slots=True)
class MarketDataConfig:
    """Market-service values derived from the application's validated settings."""

    data_dir: Path
    tiingo_api_token: str
    fred_api_key: str = field(repr=False)
    max_managed_bytes: int
    min_free_bytes: int
    fred_key_reader: Callable[[], str] | None = field(default=None, repr=False, compare=False)

    def current_fred_key(self) -> str:
        return self.fred_key_reader() if self.fred_key_reader else self.fred_api_key

    @classmethod
    def from_settings(cls, settings: AppSettings) -> MarketDataConfig:
        return cls(
            data_dir=settings.MARKET_DATA_DIR.expanduser().resolve(),
            tiingo_api_token=settings.TIINGO_API_TOKEN,
            fred_api_key=settings.FRED_API_KEY,
            fred_key_reader=read_fred_key if settings is runtime_settings else None,
            max_managed_bytes=settings.MARKET_DATA_MAX_MANAGED_BYTES,
            min_free_bytes=settings.MARKET_DATA_MIN_FREE_BYTES,
        )

    @classmethod
    def load(cls) -> MarketDataConfig:
        from config import settings

        return cls.from_settings(settings)

    def resolve_data_dir(self, override: Path | None) -> Path:
        """Resolve a command-level data directory override."""

        return (override or self.data_dir).expanduser().resolve()

    def require_tiingo_api_token(self) -> str:
        if not self.tiingo_api_token:
            raise ConfigurationError(f"{TIINGO_TOKEN_ENV} is required; set it in .env or the process environment")
        return self.tiingo_api_token

    def require_fred_api_key(self) -> str:
        key = self.current_fred_key()
        if not key:
            raise ConfigurationError(f"{FRED_KEY_ENV} is required; set it in .env or the process environment")
        return key
