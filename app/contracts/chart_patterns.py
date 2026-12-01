"""A chart pattern is a query over observed candles, never a price forecast."""
from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field, model_validator

from app.contracts.chart_workspace import ChartBar, ChartSymbol


class PatternSearchRequest(BaseModel):
    symbol: str = Field(min_length=1, max_length=160)
    timeframe: str = Field(min_length=1, max_length=8)
    end: int = Field(gt=0)
    bars: int = Field(default=64, ge=12, le=500)
    start: int | None = Field(default=None, ge=0)
    search_start: int | None = Field(default=0, ge=0)
    search_end: int | None = Field(default=None, gt=0)
    horizon: int = Field(default=30, ge=1, le=500)
    top_k: int = Field(default=10, ge=1, le=20)
    match_amplitude: bool = False

    @model_validator(mode="after")
    def ordered_range(self):
        if self.start is not None and self.start >= self.end:
            raise ValueError("走势开始时间必须早于结束时间")
        if self.search_start is not None and self.search_end is not None and self.search_start >= self.search_end:
            raise ValueError("搜索开始时间必须早于结束时间")
        return self


class PatternMatch(BaseModel):
    start: int
    end: int
    similarity: float
    change_pct: float
    future_change_pct: float
    bars: list[ChartBar]
    future: list[ChartBar]


class PatternSearchResult(BaseModel):
    symbol: ChartSymbol
    timeframe: str
    query: list[ChartBar]
    matches: list[PatternMatch]
    search_start: int
    search_end: int
    available_start: int | None = None
    available_end: int | None = None
    examined_bars: int = 0
    examined_windows: int = 0
    skipped_gaps: int = 0
    partial: bool = False
    sources: list[str] = Field(default_factory=list)
    algorithm: str = "mass+ohlc-constrained-dtw-v2"


class PatternSearchProgress(BaseModel):
    phase: Literal["loading_query", "loading_history", "ranking"] = "loading_query"
    completed: int = 0
    total: int | None = None
    examined_bars: int = 0


class PatternSearchJob(BaseModel):
    id: str
    created_at: int
    status: Literal["queued", "running", "completed", "cancelled", "failed"] = "queued"
    request: PatternSearchRequest
    progress: PatternSearchProgress = Field(default_factory=PatternSearchProgress)
    result: PatternSearchResult | None = None
    error: str | None = None
