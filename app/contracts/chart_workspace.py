"""Public contracts for the independent chart workspace."""

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field, model_validator, field_validator
import re

from app.domain.chart_workspace import (
    WorkspaceDocument as WorkspaceDocument,
    WorkspaceWrite as WorkspaceWrite,
)


class ChartSymbol(BaseModel):
    id: str
    symbol: str
    name: str
    exchange: str
    market: Literal["spot", "usdm", "coinm", "alpha", "web3", "index", "fx", "commodity", "stock", "etf"]
    currency: str
    timeframes: list[str]
    close_only: bool = False
    timezone: str = "Etc/UTC"
    session: str = "24x7"
    metadata: dict[str, Any] = Field(default_factory=dict)
    aliases: list[str] = Field(default_factory=list)


class ChartBar(BaseModel):
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float = 0
    closeTime: int
    closed: bool
    closeOnly: bool = False
    sessionStart: int | None = None
    sessionEnd: int | None = None


class ReplayRange(BaseModel):
    start: int
    end: int


class ChartIntervalWindow(BaseModel):
    time: int
    closeTime: int


class ReplayCoverage(BaseModel):
    complete: bool
    non_trading_ranges: list[ReplayRange] = Field(default_factory=list)
    missing_ranges: list[ReplayRange] = Field(default_factory=list)
    next_start: int | None = None
    sparse: bool = False


class ChartBars(BaseModel):
    symbol: ChartSymbol
    timeframe: str
    bars: list[ChartBar]
    source: str
    observed_at: int | None = None
    replay_coverage: ReplayCoverage | None = None


class ChartMinuteHistory(BaseModel):
    """Closed one-minute rows in [start, end), each [time, open, high, low, close, volume]."""

    symbol: ChartSymbol
    rows: list[list[float]]


class ChartQuote(BaseModel):
    id: str
    price: float | None = None
    change: float | None = None
    change_pct: float | None = None
    basis: str = "24h"
    updated_at: int
    error: str | None = None


class FundingSettlement(BaseModel):
    time: int = Field(ge=0)
    rate: float
    markPrice: float = Field(gt=0)


class FundingSettlements(BaseModel):
    items: list[FundingSettlement]
    next_start: int | None = None


class CurrencyRatePoint(BaseModel):
    time: int
    rate: float = Field(gt=0, allow_inf_nan=False)
    expires_at: int | None = None


class CurrencyRateSource(BaseModel):
    symbol: str
    provider: str
    snapshot_hash: str
    coverage: str


class PineCurrencyRates(BaseModel):
    from_currency: str
    to_currency: str
    rates: list[CurrencyRatePoint]
    sources: list[CurrencyRateSource] = Field(default_factory=list)
    nominal_currencies: list[str] = Field(default_factory=list)


class PineDataPoint(BaseModel):
    time: int
    value: float | None = Field(allow_inf_nan=False)
    session_time: int | None = None


class PineDataSource(BaseModel):
    provider: str
    symbol: str
    url: str
    snapshot_hash: str


class PineExternalData(BaseModel):
    kind: Literal["financial", "economic", "dividends", "splits", "earnings"]
    symbol: str
    field: str
    period: str = ""
    points: list[PineDataPoint]
    currency: str = ""
    unit: str = ""
    sources: list[PineDataSource]
    warnings: list[str] = Field(default_factory=list)


class PineSeedData(BaseModel):
    source: str
    symbol: str
    metadata: dict[str, Any]
    bars: list[ChartBar]
    sources: list[PineDataSource]
    warnings: list[str] = Field(default_factory=list)


class PineRunRequest(BaseModel):
    script_id: str
    script_version: int = Field(ge=1)
    script_source: str | None = Field(None, min_length=1)
    script_name: str | None = Field(None, min_length=1, max_length=160)
    symbol: str
    timeframe: str
    start: int
    end: int
    inputs: dict[str, Any] = Field(default_factory=dict)
    props: dict[str, Any] = Field(default_factory=dict)
    libraries: dict[str, str] = Field(default_factory=dict, max_length=64)

    @field_validator("libraries")
    @classmethod
    def validate_libraries(cls, value):
        if sum(len(source.encode("utf-8")) for source in value.values()) > 8 * 1024 * 1024:
            raise ValueError("Pine 库源码合计超过 8 MB")
        if any(
            not re.fullmatch(r"[A-Za-z0-9_]+/[A-Za-z_]\w*/[1-9]\d*", key) or not source.strip()
            for key, source in value.items()
        ):
            raise ValueError("Pine 库标识应为 作者/库名/版本，且必须包含完整源码")
        return value


class PineProgress(BaseModel):
    """Work in the current phase; percentages are derived only for measured work."""

    phase: Literal["loading", "computing", "saving"]
    mode: Literal["indeterminate", "measured"]
    completed: int | None = Field(default=None, ge=0)
    total: int | None = Field(default=None, gt=0)
    unit: Literal["candles"] | None = None

    @model_validator(mode="after")
    def validate_measurement(self):
        if self.mode == "measured" and (
            self.completed is None or self.total is None or self.unit is None or self.completed > self.total
        ):
            raise ValueError("Measured Pine progress requires valid candle counts")
        if self.mode == "indeterminate" and self.total is not None:
            raise ValueError("Indeterminate Pine progress has no total")
        return self


class PineRun(BaseModel):
    id: str
    status: Literal["queued", "loading", "running", "completed", "failed", "cancelled", "interrupted"]
    progress: PineProgress | None = None
    created_at: int
    request: PineRunRequest
    recording: Literal["report", "research"] = "research"
    error: str | None = None
    summary: dict[str, Any] = Field(default_factory=dict)
    provenance: dict[str, Any] = Field(default_factory=dict)


class PineRunPage(BaseModel):
    items: list[PineRun] = Field(default_factory=list)
    total: int
    offset: int
    limit: int


class PineRunDeleteRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=200)


class PineRunDeleteResponse(BaseModel):
    deleted: int


class PineRecords(BaseModel):
    items: list[dict[str, Any]]
    total: int
    offset: int


class PineCapabilities(BaseModel):
    engine: str = "PineTS"
    version: str = "0.9.34"
    versions: list[int] = [5, 6]
    supported: list[str]
    limited: list[str]
    unsupported: list[str]
