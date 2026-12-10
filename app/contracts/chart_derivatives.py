from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class DerivativesSource(BaseModel):
    id: str
    endpoint: str
    state: Literal["ok", "stored", "partial", "unavailable"]
    records: int = 0
    first_time: int | None = None
    last_time: int | None = None
    stored_first_time: int | None = None
    stored_last_time: int | None = None


class DerivativesPoint(BaseModel):
    time: int
    spot_price: float | None = None
    perp_price: float | None = None
    oi: float | None = None
    oi_notional: float | None = None
    spot_volume: float | None = None
    perp_volume: float | None = None
    spot_delta: float | None = None
    perp_delta: float | None = None
    spot_cvd: float | None = None
    perp_cvd: float | None = None
    premium_pct: float | None = None
    basis_pct: float | None = None
    index_basis_pct: float | None = None
    official_basis_pct: float | None = None
    global_ratio: float | None = None
    top_accounts: float | None = None
    top_positions: float | None = None
    taker_ratio: float | None = None
    perp_taker_ratio: float | None = None
    spot_buy: float | None = None
    spot_sell: float | None = None
    perp_buy: float | None = None
    perp_sell: float | None = None


class DerivativesFunding(BaseModel):
    time: int
    rate_pct: float
    interval_hours: float | None = None


class DerivativesMetric(BaseModel):
    id: str
    value: float | None = None
    unit: str
    change_pct: float | None = None
    percentile: float | None = None
    samples: int = 0
    complete: bool = False


class DerivativesCollection(BaseModel):
    enabled: bool = False
    last_attempt: int | None = None
    last_success: int | None = None
    state: str = "idle"


class ChartDerivatives(BaseModel):
    schema_version: Literal["chart.derivatives.v1"] = "chart.derivatives.v1"
    exchange: Literal["binance"] = "binance"
    market: Literal["usdm"] = "usdm"
    symbol: str
    base_asset: str
    quote_asset: str
    interval: Literal["1h"] = "1h"
    window_hours: int
    as_of: int
    fetched_at: int
    window_start: int
    history_start: int
    sources: list[DerivativesSource]
    points: list[DerivativesPoint]
    funding: list[DerivativesFunding]
    metrics: list[DerivativesMetric]
    collection: DerivativesCollection
