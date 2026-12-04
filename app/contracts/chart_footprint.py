"""Price-level footprints retain actual exchange quantities and coverage."""

from pydantic import BaseModel, ConfigDict, Field, model_validator
from app.contracts.chart_ticks import TradeId
from app.contracts.chart_workspace import ChartSymbol


class FootprintWindow(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    key: str | None = Field(None, max_length=120)
    time: int = Field(ge=0)
    closeTime: int = Field(ge=0)
    firstTradeId: TradeId | None = Field(None, pattern=r"^(0|[1-9]\d{0,18})$")
    lastTradeId: TradeId | None = Field(None, pattern=r"^(0|[1-9]\d{0,18})$")
    after: TradeId | None = Field(None, pattern=r"^(0|[1-9]\d{0,18})$")

    @model_validator(mode="after")
    def bounds(self):
        if (self.firstTradeId is None) != (self.lastTradeId is None):
            raise ValueError("逐笔范围需要同时指定首末成交 ID")
        if self.closeTime < self.time or self.closeTime == self.time and self.firstTradeId is None:
            raise ValueError("足迹时间范围无效")
        if self.closeTime - self.time > 86400000:
            raise ValueError("主动成交足迹只支持不超过一天的柱")
        if self.firstTradeId is not None and int(self.firstTradeId) > int(self.lastTradeId):
            raise ValueError("足迹成交 ID 范围无效")
        return self


class FootprintRequest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    symbol: str = Field(min_length=1, max_length=160)
    windows: list[FootprintWindow] = Field(min_length=1, max_length=120)
    ticks_per_row: int = Field(default=1, ge=1, le=1000000000)
    max_ticks: int = Field(default=200000, ge=1, le=3000000)
    cutoff: int | None = Field(None, ge=0)
    include_session: bool = False

    @model_validator(mode="after")
    def ordered(self):
        previous = None
        for window in self.windows:
            if previous is not None:
                if (window.firstTradeId is None) != (previous.firstTradeId is None):
                    raise ValueError("足迹范围不能混用时间与成交 ID")
                if window.firstTradeId is not None:
                    if int(window.firstTradeId) <= int(previous.lastTradeId):
                        raise ValueError("足迹成交范围重叠或没有前进")
                elif window.time < previous.closeTime:
                    raise ValueError("足迹时间范围重叠或没有前进")
            previous = window
        return self


class FootprintLevel(BaseModel):
    price: float = Field(ge=0, allow_inf_nan=False)
    buyVolume: float = Field(ge=0, allow_inf_nan=False)
    sellVolume: float = Field(ge=0, allow_inf_nan=False)
    tradeCount: int = Field(ge=0)


class NativeFootprint(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    key: str | None = None
    time: int
    closeTime: int
    rowSize: float = Field(gt=0, allow_inf_nan=False)
    rows: list[FootprintLevel]
    firstTradeId: TradeId | None = None
    lastTradeId: TradeId | None = None
    after: TradeId | None = None
    tradeCount: int = Field(default=0, ge=0, le=3000000)
    buyVolume: float = Field(default=0, ge=0, allow_inf_nan=False)
    sellVolume: float = Field(default=0, ge=0, allow_inf_nan=False)
    minDelta: float = Field(default=0, allow_inf_nan=False)
    maxDelta: float = Field(default=0, allow_inf_nan=False)
    complete: bool

    @model_validator(mode="after")
    def conservation(self):
        tolerance = max(1e-8, (self.buyVolume + self.sellVolume) * 1e-9)
        if (
            sum(row.tradeCount for row in self.rows) != self.tradeCount
            or abs(sum(row.buyVolume for row in self.rows) - self.buyVolume) > tolerance
            or abs(sum(row.sellVolume for row in self.rows) - self.sellVolume) > tolerance
        ):
            raise ValueError("足迹逐价成交量与总量不一致")
        if self.tradeCount and (
            self.firstTradeId is None
            or self.lastTradeId is None
            or int(self.lastTradeId) - int(self.firstTradeId) + 1 != self.tradeCount
        ):
            raise ValueError("足迹成交 ID 不连续")
        delta = self.buyVolume - self.sellVolume
        if (
            self.minDelta > tolerance
            or self.maxDelta < -tolerance
            or delta < self.minDelta - tolerance
            or delta > self.maxDelta + tolerance
        ):
            raise ValueError("足迹累计差值范围无效")
        return self


class ChartFootprints(BaseModel):
    symbol: ChartSymbol
    source: str = "binance:aggressor"
    observed_at: int
    footprints: list[NativeFootprint]
    sessions: list["FootprintSession"] = Field(default_factory=list)


class FootprintSession(BaseModel):
    sessionStart: int
    beforeKey: str | None = None
    beforeTime: int
    throughTradeId: TradeId | None = None
    buyVolume: float
    sellVolume: float
    complete: bool
