from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

from app.contracts.tools import ComparePairsCommand, DcaStrategyKey, SimulateDcaCommand


class DCAHistoryPointResponse(BaseModel):
    execution_time: str | None = None
    date: str
    price: float
    invested: float
    value: float
    coins: float
    roi: float | None
    gross_invested: float | None = None
    total_withdrawn: float | None = None
    avg_cost: float


class DCAResponse(BaseModel):
    symbol: str
    asset_class: str | None = None
    price_basis: str | None = None
    execution_price_basis: Literal["hour_open", "daily_close"] = "hour_open"
    pricing_symbol: str | None = None
    pricing_name: str | None = None
    pricing_currency: str | None = None
    data_quality: Literal["exchange", "synthetic_and_exchange_proxy", "index_proxy"]
    start_date: str
    end_date: str
    target_time: str
    total_days: int
    total_invested: float
    final_value: float
    total_coins: float
    roi: float | None
    gross_invested: float | None = None
    total_withdrawn: float | None = None
    average_cost: float
    profit_loss: float
    current_price: float
    history: list[DCAHistoryPointResponse]
    profit_pct: float | None = None


class ToolCandlestickPointResponse(BaseModel):
    time: int
    open: float
    high: float
    low: float
    close: float


class PairCompareStatisticsResponse(BaseModel):
    aligned_points: int
    symbol_a_return_pct: float | None = None
    symbol_b_return_pct: float | None = None
    excess_return_pct: float | None = None
    return_correlation: float | None = None
    ratio_change_pct: float | None = None


class PairCompareToolResponse(BaseModel):
    symbol_a: str
    symbol_b: str
    data_a: list[ToolCandlestickPointResponse]
    data_b: list[ToolCandlestickPointResponse]
    ratio_ohlc: list[ToolCandlestickPointResponse]
    ratio_symbol: str
    ratio_price_basis: Literal["exchange_pair", "inverse_exchange_pair", "sampled_open_close"] = "sampled_open_close"
    ratio_source_symbol: str | None = None
    ratio_source_exchange: str | None = None
    ratio_sample_timeframe: str | None = None
    timeframe: str | None = None
    relative_strength: float | None = None
    statistics: PairCompareStatisticsResponse


class ToolsPageContractResponse(BaseModel):
    dca_defaults: SimulateDcaCommand
    dca_strategies: list[DcaStrategyKey]
    dca_multiplier_default: float
    dca_max_days: int
    compare_defaults: ComparePairsCommand
