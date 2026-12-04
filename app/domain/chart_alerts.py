"""Persisted, source-frozen chart conditions for the existing alert records."""

from typing import Any, Literal
import json
import math
from pydantic import BaseModel, ConfigDict, Field, model_validator
from app.domain.chart_tpo import TechnicalTpo, TpoCheckpoint


class TechnicalPriceChart(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    type: Literal["renko", "range", "linebreak", "kagi", "pnf"]
    method: Literal["traditional", "atr", "percentage"] = "atr"
    source: Literal["close", "ohlc"] = "close"
    boxSize: float = Field(default=1, gt=0)
    atrLength: int = Field(default=14, ge=1, le=10000)
    percentage: float = Field(default=1, gt=0, le=100)
    rangeTicks: int = Field(default=10, ge=1, le=100000000)
    reversal: int = Field(default=3, ge=1, le=10000)
    lines: int = Field(default=3, ge=1, le=10000)
    phantom: bool = False

    @model_validator(mode="after")
    def normalize(self):
        if self.type == "range":
            self.method, self.source = "traditional", "ohlc"
        if self.type == "linebreak":
            self.method, self.source = "traditional", "close"
        return self


class TechnicalHeikinAshi(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["heikinashi"]


class TechnicalCondition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    left: Literal[
        "close",
        "rsi",
        "sma",
        "ema",
        "volume",
        "footprint_delta",
        "footprint_buy_volume",
        "footprint_sell_volume",
        "footprint_total_volume",
        "footprint_buy_imbalance",
        "footprint_sell_imbalance",
        "footprint_stacked_buy",
        "footprint_stacked_sell",
    ]
    period: int | None = Field(default=None, ge=1, le=100000)
    basis: Literal["open", "high", "low", "close", "hl2", "hlc3", "ohlc4"] = "close"
    operator: Literal[
        "gt",
        "gte",
        "lt",
        "lte",
        "crosses",
        "crosses_above",
        "crosses_below",
        "between",
        "outside",
        "enters",
        "exits",
        "moves_up",
        "moves_down",
        "moves_up_percent",
        "moves_down_percent",
    ]
    lookback: int | None = Field(default=None, ge=1, le=100000)
    right: Literal["number", "close", "rsi", "sma", "ema", "trendline"] = "number"
    right_period: int | None = Field(default=None, ge=1, le=100000)
    value: float | None = None
    second: float | None = None
    time1: int | None = None
    time2: int | None = None
    price1: float | None = None
    price2: float | None = None
    bar_key1: str | None = Field(default=None, min_length=1, max_length=300)
    bar_key2: str | None = Field(default=None, min_length=1, max_length=300)
    bar_offset1: float | None = Field(default=None, allow_inf_nan=False)
    bar_offset2: float | None = Field(default=None, allow_inf_nan=False)

    @model_validator(mode="after")
    def validate_condition(self):
        if (
            self.left in {"rsi", "sma", "ema"}
            and self.period is None
            or self.right in {"rsi", "sma", "ema"}
            and self.right_period is None
        ):
            raise ValueError("请填写指标周期")
        if self.right == "number" and (self.value is None or not math.isfinite(self.value)):
            raise ValueError("请填写有效的条件阈值")
        if self.operator in {"between", "outside", "enters", "exits"} and (
            self.right != "number" or self.second is None or not math.isfinite(self.second) or self.second <= self.value
        ):
            raise ValueError("区间条件需要两个递增的阈值")
        if self.operator.startswith("moves_") and self.value is not None and self.value < 0:
            raise ValueError("变化幅度不能小于零")
        keyed = self.bar_key1 is not None and self.bar_key2 is not None
        same_point = self.time1 == self.time2 and (
            not keyed or self.bar_key1 == self.bar_key2 and (self.bar_offset1 or 0) == (self.bar_offset2 or 0)
        )
        if self.right == "trendline" and (
            self.time1 is None
            or self.time2 is None
            or same_point
            or self.price1 is None
            or self.price2 is None
            or not math.isfinite(self.price1)
            or not math.isfinite(self.price2)
            or min(self.price1, self.price2) <= 0
        ):
            raise ValueError("趋势线需要两个不同时间及有效价格")
        return self


class TechnicalSeed(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: int
    through: int
    checkpoint: TpoCheckpoint | None = None

    @model_validator(mode="after")
    def ordered(self):
        if self.through <= self.start:
            raise ValueError("警报行情结束时间必须晚于开始时间")
        if self.checkpoint is not None and self.checkpoint.through != self.through:
            raise ValueError("TPO 检查进度与行情不一致")
        return self


class TechnicalFootprint(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    calculation: Literal["aggregated", "ticks"] = "aggregated"
    ticksPerRow: int = Field(ge=1, le=1000000000)
    valueAreaPct: float = Field(default=70, ge=1, le=100)
    imbalancePct: float = Field(default=300, ge=1, le=100000)
    stackedLevels: int = Field(default=3, ge=2, le=100)
    maxTicks: int = Field(default=200000, ge=1, le=3000000)


class TechnicalSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: Literal[1] = 1
    kind: Literal["conditions", "pine", "strategy", "footprint", "tpo"]
    timeframe: str = Field(pattern=r"^[1-9]\d*[smhdwM]$")
    chart: TechnicalPriceChart | TechnicalHeikinAshi | None = None
    footprint: TechnicalFootprint | None = None
    tpo: TechnicalTpo | None = None
    combine: Literal["all", "any"] = "all"
    conditions: list[TechnicalCondition] = Field(default_factory=list, max_length=8)
    source: str = Field(default="", max_length=2_000_000)
    libraries: dict[str, str] = Field(default_factory=dict)
    inputs: dict[str, Any] = Field(default_factory=dict)
    props: dict[str, Any] = Field(default_factory=dict)
    title: str = Field(default="", max_length=300)
    strategy_events: Literal["fills", "alerts", "both"] = "both"
    initial_bars: int = Field(default=1000, ge=2, le=100000)
    seed_start: int | None = None
    initial_through: int | None = None
    engine: str = Field(default="", max_length=100)
    symbols: list[str] = Field(default_factory=list, max_length=1000)
    seeds: dict[str, TechnicalSeed] = Field(default_factory=dict)
    watchlist_name: str = Field(default="", max_length=300)

    @model_validator(mode="after")
    def validate_source(self):
        if len(set(self.symbols)) != len(self.symbols) or any(
            not symbol or len(symbol) > 160 for symbol in self.symbols
        ):
            raise ValueError("技术警报品种列表无效")
        if any(symbol not in self.symbols for symbol in self.seeds):
            raise ValueError("警报历史必须属于所选品种")
        if self.kind in {"conditions", "footprint"} and not self.conditions:
            raise ValueError("请至少添加一个技术条件")
        if self.kind in {"pine", "strategy"} and not self.source.strip():
            raise ValueError("请选择包含条件的 Pine 脚本")
        if self.kind == "footprint" and (self.footprint is None or self.chart is not None):
            raise ValueError("足迹警报需要保存的计算设置，并使用标准 OHLC 行情")
        if self.kind != "footprint" and self.footprint is not None:
            raise ValueError("足迹设置只能用于足迹警报")
        if self.kind == "tpo" and (self.tpo is None or self.chart is not None or self.conditions or self.source):
            raise ValueError("TPO 警报需要固定的分布参数和标准 OHLC 行情")
        if self.kind != "tpo" and (
            self.tpo is not None or any(seed.checkpoint is not None for seed in self.seeds.values())
        ):
            raise ValueError("TPO 设置和检查进度只能用于 TPO 警报")
        if any(seed.checkpoint is not None and seed.checkpoint.symbol != symbol for symbol, seed in self.seeds.items()):
            raise ValueError("TPO 检查进度必须属于所选品种")
        for condition in self.conditions:
            is_footprint = condition.left.startswith("footprint_")
            if (
                self.kind == "footprint"
                and (not is_footprint or condition.right != "number")
                or self.kind != "footprint"
                and (
                    is_footprint
                    or condition.operator
                    in {"enters", "exits", "moves_up", "moves_down", "moves_up_percent", "moves_down_percent"}
                )
            ):
                raise ValueError("警报条件与类型不一致")
            if condition.bar_key1 is not None or condition.bar_key2 is not None:
                if (
                    not isinstance(self.chart, TechnicalPriceChart)
                    or condition.bar_key1 is None
                    or condition.bar_key2 is None
                ):
                    raise ValueError("图形锚点必须同时属于保存的非时间图表")
        return self


def read_technical_spec(configuration) -> TechnicalSpec | None:
    value = configuration.get("technical")
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("技术警报配置必须使用完整 JSON")
    return TechnicalSpec.model_validate(json.loads(value))
