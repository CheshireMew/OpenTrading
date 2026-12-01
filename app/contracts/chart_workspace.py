"""Public contracts for the independent chart workspace."""
from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field, model_validator

from app.domain.chart_workspace import (
    WorkspaceDocument as WorkspaceDocument,
    WorkspaceWrite as WorkspaceWrite,
)


class ChartSymbol(BaseModel):
    id: str
    symbol: str
    name: str
    exchange: str
    market: Literal["spot", "usdm", "alpha", "web3", "index", "fx", "commodity"]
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


class ChartBars(BaseModel):
    symbol: ChartSymbol
    timeframe: str
    bars: list[ChartBar]
    source: str
    observed_at: int | None = None


class ChartQuote(BaseModel):
    id: str
    price: float | None = None
    change: float | None = None
    change_pct: float | None = None
    basis: str = "24h"
    updated_at: int
    error: str | None = None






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
