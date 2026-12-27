from __future__ import annotations

from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"


def _default_runtime_root() -> Path:
    return BASE_DIR / ".opentrading_runtime"


class AppSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    EXCHANGE_ID: str = "binance"
    SYMBOLS: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: ["BTC/USDT", "ETH/USDT", "SOL/USDT", "DOGE/USDT"]
    )
    TIMEFRAME: str = "1h"
    LIMIT: int = 1000

    DEEPSEEK_API_KEY: str = ""
    DEEPSEEK_BASE_URL: str = "https://api.deepseek.com"
    AI_MODEL: str = "deepseek-chat"

    CACHE_MEMORY_MAX_ENTRIES: int = 512
    CACHE_MEMORY_MAX_BYTES: int = 64 * 1024 * 1024

    DATABASE_URL: str = ""
    DATABASE_CONNECT_TIMEOUT: int = 3
    TIINGO_API_TOKEN: str = ""
    FRED_API_KEY: str = Field(default="", repr=False, exclude=True)
    SEC_USER_AGENT: str = ""
    PINE_SEEDS_REPOSITORIES: dict[str,str] = Field(default_factory=dict)
    PINE_SEEDS_GITHUB_TOKEN: str = ""
    MARKET_DATA_MAX_MANAGED_BYTES: int = Field(
        default=50 * 1024**3, gt=0,
        validation_alias=AliasChoices("MARKET_DATA_MAX_MANAGED_BYTES", "SIGNAL_LAB_MAX_MANAGED_BYTES"),
    )
    MARKET_DATA_MIN_FREE_BYTES: int = Field(
        default=5 * 1024**3, gt=0,
        validation_alias=AliasChoices("MARKET_DATA_MIN_FREE_BYTES", "SIGNAL_LAB_MIN_FREE_BYTES"),
    )
    BLOCKING_WORKSPACE_MAX_WORKERS: int = 2
    MARKET_QUOTE_MAX_AGE_SECONDS: float = 120
    MARKET_STREAM_STALE_SECONDS: float = 120

    EMA_PERIOD: int = 20
    RSI_PERIOD: int = 14
    MACD_FAST: int = 12
    MACD_SLOW: int = 26
    MACD_SIGNAL: int = 9

    CORS_ORIGINS: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: [
            "http://localhost:4173",
            "http://127.0.0.1:4173",
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        ]
    )

    API_HOST: str = "0.0.0.0"
    API_PORT: int = 8000
    FRONTEND_DEV_PORT: int = 4173
    APP_RUNTIME_ROLE: str = "api"
    PUBLIC_SITE: bool = False
    ALPHAPILOT_SYNC_ON_OPEN: bool = False
    PUBLIC_HOST: str = "trade.blacknico.com"
    REMOTE_DATA_SERVER_URL: str = ""
    REMOTE_DATA_REFRESH_SECONDS: int = Field(default=1800, ge=60, le=86400)

    @property
    def uses_remote_data(self) -> bool:
        return bool(self.REMOTE_DATA_SERVER_URL) and not self.PUBLIC_SITE

    @field_validator("REMOTE_DATA_SERVER_URL", mode="before")
    @classmethod
    def normalize_remote_data_server(cls, value: Any) -> str:
        from urllib.parse import urlsplit

        origin = str(value or "").strip().rstrip("/")
        if not origin:
            return ""
        parsed = urlsplit(origin)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.path
                or parsed.query or parsed.fragment or parsed.username or parsed.password):
            raise ValueError("REMOTE_DATA_SERVER_URL 请填写服务器根地址，例如 https://trade.blacknico.com")
        return origin

    RATE_LIMIT_DEFAULT: str = "60/minute"
    RATE_LIMIT_HEAVY: str = "10/minute"
    RATE_LIMIT_HISTORY: str = "60/minute"

    EXCHANGE_MAX_RETRIES: int = 3
    EXCHANGE_RETRY_DELAY: int = 2
    EXCHANGE_REQUEST_TIMEOUT_MS: int = 5000
    EXCHANGE_TAIL_MAX_RETRIES: int = 1
    EXCHANGE_TASK_TIMEOUT: int = 90
    EXCHANGE_FETCH_LIMIT: int = 1000
    KLINE_UPSERT_BATCH_SIZE: int = 1000

    KLINE_CACHE_TTL: int = 300
    WS_UPDATE_INTERVAL: int = 5

    API_MAX_LIMIT: int = 2000
    FULL_HISTORY_MAX_POINTS: int = 10000
    HISTORY_BATCH_MAX_SYMBOLS: int = 10
    HISTORY_BATCH_CONCURRENCY: int = 4
    PRICE_BATCH_MAX_SYMBOLS: int = 50
    PRICE_BATCH_CONCURRENCY: int = 8
    HISTORY_DEFAULT_LIMIT: int = 500
    INDICATORS_DEFAULT_DAYS: int = 30

    DCA_INDICATOR_BUFFER_DAYS: int = 200
    DCA_MA_PERIOD: int = 200
    DCA_DEFAULT_MULTIPLIER: float = 3.0
    DCA_MULTIPLIER_MIN: float = 0.01
    DCA_MULTIPLIER_MAX: float = 100.0
    DCA_VA_MAX_MULTIPLE: int = 10
    DCA_STANDARD_MAX_MULTIPLE: int = 5
    DCA_COIN_PRECISION: float = 1e-8
    DCA_CACHE_TTL: int = 600

    PAIR_COMPARE_BASE_TIMEFRAME: str = "5m"

    BTC_GENESIS_DATE: str = "2009-01-03"
    BTC_EARLY_HISTORY_CUTOFF_TS: int = 1502928000000
    BTC_SYNTHETIC_HISTORY_CUTOFF_TS: int = 1313625600000
    AHR999_COEFF_A: float = 5.84
    AHR999_COEFF_B: float = 17.01

    LLM_TEMPERATURE: float = 0.1
    LLM_REQUEST_TIMEOUT: float = 30.0
    LLM_RESPONSE_MAX_BYTES: int = 131_072
    LLM_TRACE_CONTENT: bool = False

    MARKET_CRON_INTERVAL_HOURS: int = 4
    BACKGROUND_HEARTBEAT_INTERVAL_SECONDS: int = 10
    BACKGROUND_HEARTBEAT_STALE_SECONDS: int = 45
    MARKET_EXPENSIVE_INDICATOR_TTL: int = 86400

    SENTIMENT_API_URL: str = "https://api.alternative.me/fng/"
    MEMPOOL_API_URL: str = "https://mempool.space/api/v1/mining/hashrate/3d"
    STABLECOIN_CHART_API_URL: str = "https://stablecoins.llama.fi/stablecoincharts/all"
    STABLECOIN_LIST_API_URL: str = "https://stablecoins.llama.fi/stablecoins?includePrices=false"
    BINANCE_PUBLIC_BASE_URL: str = "https://api.binance.com"
    BINANCE_FUTURES_USDM_BASE_URL: str = "https://fapi.binance.com"
    BINANCE_FUTURES_COINM_BASE_URL: str = "https://dapi.binance.com"
    BINANCE_WEB3_BASE_URL: str = "https://web3.binance.com"
    BINANCE_WEB3_KLINE_BASE_URL: str = "https://dquery.sintral.io"
    BINANCE_PUBLIC_TIMEOUT: float = 20.0
    BINANCE_PUBLIC_CACHE_TTL: int = 120
    BINANCE_PUBLIC_MAX_RETRIES: int = 2
    BINANCE_PUBLIC_RETRY_DELAY: float = 1.0
    BINANCE_PUBLIC_MAX_CONNECTIONS: int = 32
    BINANCE_PUBLIC_MAX_KEEPALIVE_CONNECTIONS: int = 16
    BINANCE_SPOT_WS_URL: str = "wss://stream.binance.com:9443/ws/!ticker_1d@arr"
    BINANCE_FUTURES_USDM_TICKER_WS_URL: str = "wss://fstream.binance.com/market/ws/!ticker@arr"
    BINANCE_FUTURES_USDM_MARK_WS_URL: str = "wss://fstream.binance.com/market/ws/!markPrice@arr"
    BINANCE_MARKET_SNAPSHOT_RECONNECT_DELAY: float = 3.0
    BINANCE_MARKET_PAGE_REFRESH_INTERVAL: float = 60.0
    RESEARCH_ALERT_INTERVAL_SECONDS: int = 60
    TRADE_SIGNAL_EVALUATION_INTERVAL_SECONDS: int = 300
    BINANCE_MARKET_PAGE_MAX_CONFIGS: int = 8
    BINANCE_MARKET_PAGE_CONFIG_TTL: float = 600.0
    BINANCE_BREAKOUT_MAX_CONCURRENCY: int = 8
    BINANCE_CONTRACT_OI_CANDIDATE_LIMIT: int = 30
    INDEX_HISTORY_REQUEST_TIMEOUT: int = 15
    MARKET_SDK_TIMEOUT_SECONDS: float = Field(default=30.0, gt=0, le=120)
    MARKET_REQUEST_TIMEOUT_SECONDS: float = Field(default=90.0, gt=0, le=120)
    ACCOUNT_HISTORY_TIMEOUT_SECONDS: float = Field(default=165, gt=0, le=175)
    TOOL_REQUEST_TIMEOUT_SECONDS: float = Field(default=600, gt=0, le=640)

    CURRENCY_RATES_URL: str = "https://open.er-api.com/v6/latest/USD"
    CURRENCY_RATES_TIMEOUT: float = 5.0
    CURRENCY_RATES_TTL: int = 3600
    DISPLAY_CURRENCIES: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: ["USD", "CNY", "EUR", "GBP", "JPY", "HKD", "SGD", "AUD"]
    )

    MINING_ELECTRICITY_COST_KWH: float = 0.08
    BTC_BLOCK_REWARD: float = 3.125
    BTC_BLOCKS_PER_DAY: int = 144
    MINER_EFFICIENCY_JTH: dict[str, float] = Field(
        default_factory=lambda: {"S19 Pro": 29.5, "S21": 17.5, "S23": 10.0}
    )

    LOG_LEVEL: str = "INFO"

    KLINE_RETENTION_DAYS: int = 365
    KLINE_RETENTION_BATCH_SIZE: int = 5000
    KLINE_ARCHIVE_DIR: Path = Field(default_factory=lambda: _default_runtime_root() / "market_archive")

    RUNTIME_ROOT_DIR: Path = Field(default_factory=_default_runtime_root)
    LOG_DIR: Path = Field(default_factory=lambda: _default_runtime_root() / "logs")
    TEMP_DIR: Path = Field(default_factory=lambda: _default_runtime_root() / "tmp")
    BACKGROUND_RUNTIME_LOCK_PATH: Path = Field(default_factory=lambda: _default_runtime_root() / "runtime" / "background.lock")
    LLM_CONFIG_PATH: Path = Field(default_factory=lambda: _default_runtime_root() / "config" / "llm_provider_config.json")
    CHART_WORKSPACE_DIR: Path = Field(default_factory=lambda: _default_runtime_root() / "chart_workspace")
    MARKET_DATA_DIR: Path = Field(
        default_factory=lambda: _default_runtime_root() / "signal-lab",
        validation_alias=AliasChoices("MARKET_DATA_DIR", "SIGNAL_LAB_DATA_DIR"),
    )
    NODE_EXECUTABLE: str = ""
    PINE_RUN_CONCURRENCY: int = Field(default=2, ge=1, le=16)
    TECHNICAL_ALERT_CONCURRENCY: int = Field(default=2, ge=1, le=16)
    TECHNICAL_ALERT_TIMEOUT_SECONDS: float = Field(default=90, gt=0, le=3600)
    PINE_RUN_QUEUE_LIMIT: int = Field(default=8, ge=0, le=100)
    PINE_RUN_TIMEOUT_SECONDS: float = Field(default=300, gt=0, le=3600)
    PINE_RUN_QUEUE_TIMEOUT_SECONDS: float = Field(default=600, gt=0, le=7200)
    PINE_RUN_MAX_BARS: int = Field(default=250_000, ge=1000, le=2_000_000)
    PINE_RUN_MAX_INPUT_BYTES: int = Field(default=64 * 1024**2, ge=1024**2, le=512 * 1024**2)
    PINE_RUN_MEMORY_MB: int = Field(default=1024, ge=256, le=8192)
    STRATEGY_COMPARISON_AUTOSTART: bool = False
    WEB_PUSH_SUBJECT: str = ''
    WEB_PUSH_MAX_SYMBOLS: int = Field(default=128, ge=1, le=1000)
    PERSONAL_SYNC_MAX_VAULT_BYTES:int=Field(default=256*1024*1024,ge=1024*1024)
    PERSONAL_SYNC_MAX_TOTAL_BYTES:int=Field(default=2*1024**3,ge=1024*1024)
    PERSONAL_SYNC_MAX_VAULTS:int=Field(default=128,ge=1)
    ALERT_SMTP_HOST:str=''
    ALERT_SMTP_PORT:int=Field(default=587,ge=1,le=65535)
    ALERT_SMTP_MODE:Literal['starttls','ssl','plain']='starttls'
    ALERT_SMTP_USERNAME:str=Field(default='',exclude=True,repr=False)
    ALERT_SMTP_PASSWORD:str=Field(default='',exclude=True,repr=False)
    ALERT_SMTP_FROM:str=''
    ALERT_EMAIL_VERIFICATION_LIMIT:int=Field(default=20,ge=1,le=1000)

    @model_validator(mode="after")
    def derive_runtime_paths(self):
        self.RUNTIME_ROOT_DIR = self.RUNTIME_ROOT_DIR.expanduser().resolve()
        defaults = {"LOG_DIR": "logs", "TEMP_DIR": "tmp",
                    "BACKGROUND_RUNTIME_LOCK_PATH": "runtime/background.lock",
                    "LLM_CONFIG_PATH": "config/llm_provider_config.json",
                    "CHART_WORKSPACE_DIR": "chart_workspace", "KLINE_ARCHIVE_DIR": "market_archive",
                    "MARKET_DATA_DIR": "signal-lab"}
        for name, suffix in defaults.items():
            if name not in self.model_fields_set:
                object.__setattr__(self, name, self.RUNTIME_ROOT_DIR / suffix)
        return self
    BLOCKING_DATABASE_MAX_WORKERS: int = 8
    BLOCKING_COMPUTE_MAX_WORKERS: int = 2
    BLOCKING_EXTERNAL_IO_MAX_WORKERS: int = 8
    BLOCKING_BACKGROUND_MAX_WORKERS: int = 4
    BLOCKING_TOOL_MAX_WORKERS: int = 4

    @field_validator("TIINGO_API_TOKEN", "FRED_API_KEY", "PINE_SEEDS_GITHUB_TOKEN", mode="before")
    @classmethod
    def strip_market_data_credentials(cls, value: Any) -> str:
        return str(value or "").strip()

    @field_validator("CORS_ORIGINS", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: Any) -> list[str]:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @field_validator("SYMBOLS", mode="before")
    @classmethod
    def parse_symbols(cls, value: Any) -> list[str]:
        if isinstance(value, str):
            return [symbol.strip() for symbol in value.split(",") if symbol.strip()]
        return value

    @field_validator("DISPLAY_CURRENCIES", mode="before")
    @classmethod
    def parse_display_currencies(cls, value: Any) -> list[str]:
        if isinstance(value, str):
            return [currency.strip().upper() for currency in value.split(",") if currency.strip()]
        return value

    @field_validator("APP_RUNTIME_ROLE", mode="before")
    @classmethod
    def parse_app_runtime_role(cls, value: Any) -> str:
        normalized = str(value or "all").strip().lower()
        if normalized not in {"all", "api", "background"}:
            raise ValueError("APP_RUNTIME_ROLE 只支持 all、api、background")
        return normalized


settings = AppSettings()

__all__ = ["AppSettings", "settings", "BASE_DIR", "DATA_DIR"]
