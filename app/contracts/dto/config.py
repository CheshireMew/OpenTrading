from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field, SecretStr


class FredConfigResponse(BaseModel):
    configured: bool
    managedByEnvironment: bool


class FredConfigUpdateRequest(BaseModel):
    apiKey: SecretStr


class BinanceAccountConfigResponse(BaseModel):
    configured: bool
    apiKeyPreview: str = ""
    apiSecretSet: bool = False
    markets: list[Literal["spot", "usdm", "coinm"]] = Field(default_factory=list)
    historyDays: Literal[7, 30, 90] = 30
    readOnly: bool | None = None
    checkedAt: int | None = None
    ipRestricted: bool | None = None


class BinanceAccountUpdateRequest(BaseModel):
    apiKey: SecretStr | None = None
    apiSecret: SecretStr | None = None
    markets: list[Literal["spot", "usdm", "coinm"]] = Field(min_length=1, max_length=3)
    historyDays: Literal[7, 30, 90] | None = None


class BinanceAccountTrade(BaseModel):
    id: str
    tradeId: str
    orderId: str
    market: Literal["spot", "usdm", "coinm"]
    symbol: str
    time: int
    price: float
    quantity: float
    side: Literal["BUY", "SELL"]
    positionSide: str
    realizedPnl: float | None = None
    settlementAsset: str


class BinanceTradeHistoryResponse(BaseModel):
    symbol: str
    start: int
    end: int
    updatedAt: int
    trades: list[BinanceAccountTrade]
    sources: list[str]
    complete: bool
    warnings: list[str]


class LlmProviderPresetResponse(BaseModel):
    id: str
    label: str
    baseUrl: str
    defaultModel: str
    supportsReasoning: bool = False


class LlmProviderConfigResponse(BaseModel):
    provider: str
    apiKey: str = ""
    apiKeySet: bool = False
    apiKeyPreview: str = ""
    baseUrl: str
    modelId: str
    reasoningEnabled: bool = False
    presets: list[LlmProviderPresetResponse] = Field(default_factory=list)


class LlmProviderConfigUpdateRequest(BaseModel):
    provider: str
    apiKey: str | None = None
    baseUrl: str = ""
    modelId: str = ""
    reasoningEnabled: bool = False


class SystemIndicatorConfigResponse(BaseModel):
    ema_period: int
    rsi_period: int
    macd_fast: int
    macd_slow: int
    macd_signal: int


class SystemRuntimeConfigResponse(BaseModel):
    app_role: str
    database_engine: str
    database_source: str
    cache_backend: str


class SystemConfigResponse(BaseModel):
    version: str
    exchange: str
    symbols: list[str]
    timeframe: str
    indicators: SystemIndicatorConfigResponse
    runtime: SystemRuntimeConfigResponse


class DisplayCurrencyResponse(BaseModel):
    code: str
    name: str
    symbol: str
    locale: str
    fraction_digits: int


class CurrencyRatesResponse(BaseModel):
    base: str
    rates: dict[str, float]
    supported: list[DisplayCurrencyResponse]
    aliases: dict[str, str] = Field(default_factory=dict)
    updated_at: str
    source: str
    is_fallback: bool = False
