from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class EquityOfferingResponse(BaseModel):
    source_id: str
    platform: Literal["binance", "okx", "bitget"]
    trading_type: Literal["spot", "perpetual"]
    product: str
    symbol: str
    quote: str
    status: str
    url: str


class EquityCatalogItemResponse(BaseModel):
    ticker: str
    name: str
    name_zh: str
    logo_url: str | None
    asset_type: Literal["stock", "etf", "index", "unknown"]
    market: str
    platforms: list[str]
    trading_types: list[str]
    offerings: list[EquityOfferingResponse]


class EquityCatalogSourceResponse(BaseModel):
    id: str
    platform: Literal["binance", "okx", "bitget"]
    label: str
    trading_type: Literal["spot", "perpetual", "metadata"]
    status: Literal["ok", "stale", "unavailable"]
    count: int
    updated_at: str | None
    error: str | None
    url: str


class EquityTokenResponse(BaseModel):
    ticker: str
    symbol: str
    source_id: Literal["binance_bstocks", "binance_alpha"]
    chart_id: str
    shares_per_token: float | None


class EquityCatalogResponse(BaseModel):
    updated_at: str
    complete: bool
    items: list[EquityCatalogItemResponse]
    sources: list[EquityCatalogSourceResponse]
    tokens: list[EquityTokenResponse] = Field(default_factory=list)


class EquityScreenRowResponse(BaseModel):
    chart_id: str
    status: Literal["ok", "stale", "empty", "unavailable"]
    history_id: str | None = None
    close_time: int | None = None
    last_trade_time: int | None = None
    count: int = 0
    gaps: int = 0
    truncated: bool = False
    price: float | None = None
    change: float | None = None
    rvol: float | None = None
    atr: float | None = None
    atr_pct: float | None = None
    sma20: float | None = None
    sma60: float | None = None
    sma120: float | None = None
    # Only requested for a Pine run. Array order is time, open, high, low, close, volume.
    bars: list[list[float]] | None = None
    mintick: float | None = None
    mincontract: float | None = None


class EquityScreenResponse(BaseModel):
    timeframe: str
    close_time: int
    items: list[EquityScreenRowResponse]


class EquityFinancialResponse(BaseModel):
    ticker: str
    status: Literal["ok", "unsupported", "stale", "unavailable"]
    period_end: str | None = None
    filed: str | None = None
    source: str | None = None
    earnings_per_share: float | None = None
    book_per_share: float | None = None
    roe: float | None = None
    gross_margin: float | None = None
    liabilities_pct: float | None = None
    current_ratio: float | None = None


class EquityFinancialBatchResponse(BaseModel):
    items: list[EquityFinancialResponse]
