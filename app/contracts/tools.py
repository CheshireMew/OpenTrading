from __future__ import annotations

from datetime import date
from math import isfinite
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from app.contracts.json_types import JsonObject


DCA_STRATEGY_KEYS = (
    "standard",
    "ema_deviation",
    "rsi_dynamic",
    "ahr999",
    "fear_greed",
    "value_averaging",
)

DCA_MAX_DAYS = 3650


DcaStrategyKey = Literal[
    "standard",
    "ema_deviation",
    "rsi_dynamic",
    "ahr999",
    "fear_greed",
    "value_averaging",
]


def validate_dca_options(timezone: str, params: dict, strategy: str) -> None:
    try:
        ZoneInfo(timezone)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("无效时区") from exc
    if strategy not in DCA_STRATEGY_KEYS:
        raise ValueError("不支持的定投策略")
    allowed = {"fee_rate"}
    if strategy not in {"standard", "value_averaging"}:
        allowed.add("multiplier")
    if params.keys() - allowed:
        raise ValueError("定投策略参数不受支持")
    for key, value in params.items():
        if type(value) not in (int, float) or (isinstance(value, float) and not isfinite(value)):
            raise ValueError("策略参数必须为有限数值")
        if key == "fee_rate" and not 0 <= value < 1:
            raise ValueError("手续费率必须大于等于 0 且小于 1")
        if key == "multiplier" and not 0 < value <= 100:
            raise ValueError("定投强度必须大于 0 且不超过 100")


class SimulateDcaCommand(BaseModel):
    symbol: str = "BTC/USDT"
    amount: float = Field(100.0, gt=0, le=1_000_000)
    start_date: date | None = None
    investment_time: str = "23:00"
    timezone: str = "Asia/Shanghai"
    days: int | None = Field(None, gt=0, le=DCA_MAX_DAYS)
    strategy: DcaStrategyKey = "standard"
    strategy_params: JsonObject = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_options(self):
        validate_dca_options(self.timezone, self.strategy_params, self.strategy)
        return self


class ComparePairsCommand(BaseModel):
    symbol_a: str = "BTC"
    symbol_b: str = "ETH"
    days: int = Field(7, gt=0, le=3650)
    timeframe: str = "1h"
