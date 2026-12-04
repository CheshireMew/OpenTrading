"""Public chart-alert requests and preview responses."""
from pydantic import BaseModel, Field
from app.contracts.chart_workspace import ChartSymbol
from app.domain.chart_tpo import TechnicalTpo as TechnicalTpo, TpoCheckpoint
from app.domain.chart_alerts import (
    TechnicalPriceChart as TechnicalPriceChart,
    TechnicalHeikinAshi as TechnicalHeikinAshi,
    TechnicalCondition as TechnicalCondition,
    TechnicalSeed as TechnicalSeed,
    TechnicalFootprint as TechnicalFootprint,
    TechnicalSpec as TechnicalSpec,
    read_technical_spec as read_technical_spec,
)


class TechnicalPreviewRequest(BaseModel):
    symbol: str = Field(min_length=1,max_length=160)
    spec: TechnicalSpec


class TechnicalAlertEvent(BaseModel):
    id: str
    time: int
    bar_time: int
    type: str
    title: str
    message: str
    price: float | None = None
    quantity: float | None = None
    direction: int | None = None


class TechnicalPreview(BaseModel):
    spec: TechnicalSpec
    symbol: ChartSymbol
    through: int
    barCount: int
    sourceBarCount: int | None = None
    alerts: list[TechnicalAlertEvent] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    checkpoint: TpoCheckpoint | None = None
