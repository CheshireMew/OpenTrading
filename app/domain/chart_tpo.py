"""Frozen TPO calculations and resumable, per-instrument extended levels."""

from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from pydantic import BaseModel, ConfigDict, Field, model_validator

TpoLevel = Literal["Poc", "Vah", "Val", "PoorHigh", "PoorLow", "SinglePrints"]
TpoExtension = Literal["none", "untilTouch", "forever"]


class TpoSession(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: int = Field(ge=0, le=1439)
    end: int = Field(ge=0, le=1440)


class TechnicalTpo(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    origin: Literal["chart", "periodic", "session"] = "chart"
    level: TpoLevel = "Poc"
    timezone: str = Field(default="Etc/UTC", min_length=1, max_length=100)
    periodCount: int = Field(default=1, ge=1, le=365)
    periodUnit: Literal["d", "w", "M"] = "d"
    blockSize: Literal["5m", "10m", "15m", "30m", "1h", "2h", "4h"] = "30m"
    ticksPerRow: int = Field(ge=1, le=1_000_000_000)
    valueAreaPct: float = Field(default=70, ge=1, le=100)
    ibBlocks: int = Field(default=2, ge=1, le=1000)
    session: Literal["all", "each", "regular", "pre", "post", "custom"] = "all"
    sessions: list[TpoSession] = Field(
        default_factory=lambda: [TpoSession(start=570, end=960)], min_length=1, max_length=5
    )
    extendPoc: TpoExtension = "untilTouch"
    extendVah: TpoExtension = "none"
    extendVal: TpoExtension = "none"
    extendPoorHigh: TpoExtension = "none"
    extendPoorLow: TpoExtension = "none"
    extendSinglePrints: TpoExtension = "none"
    splits: list[int] = Field(default_factory=list, max_length=2000)
    merges: list[int] = Field(default_factory=list, max_length=2000)

    @model_validator(mode="after")
    def validate_settings(self):
        try:
            ZoneInfo(self.timezone)
        except (ValueError, ZoneInfoNotFoundError) as exc:
            raise ValueError("TPO 时区无效") from exc
        if self.session != "all" and (self.periodCount != 1 or self.periodUnit != "d"):
            raise ValueError("TPO 交易时段需要一天的分布周期")
        if getattr(self, "extend" + self.level) == "none":
            raise ValueError("请先启用所选 TPO 价位的延伸")
        for name in ("splits", "merges"):
            values = getattr(self, name)
            if any(time < 0 or time > 9_007_199_254_740_991 for time in values):
                raise ValueError("TPO 拆分、合并时间无效")
            setattr(self, name, sorted(set(values)))
        return self


class TpoOpenLevel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    id: str = Field(min_length=1, max_length=300)
    price: float
    upper: float | None = None
    start: int = Field(ge=0)

    @model_validator(mode="after")
    def ordered(self):
        if self.upper is not None and self.upper < self.price:
            raise ValueError("TPO 延伸区间无效")
        return self


class TpoCheckpoint(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    version: Literal[1] = 1
    symbol: str = Field(min_length=1, max_length=160)
    signature: str = Field(min_length=1, max_length=100000)
    through: int = Field(ge=0)
    profileThrough: int = Field(ge=0)
    pendingFrom: int = Field(ge=0)
    levels: list[TpoOpenLevel] = Field(default_factory=list, max_length=50000)

    @model_validator(mode="after")
    def ordered(self):
        if max(self.profileThrough, self.pendingFrom) > self.through or any(
            level.start > self.through for level in self.levels
        ):
            raise ValueError("TPO 检查进度无效")
        if len({level.id for level in self.levels}) != len(self.levels):
            raise ValueError("TPO 延伸价位重复")
        return self
