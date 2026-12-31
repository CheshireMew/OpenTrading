"""Public read models for the shared forward paper comparison."""
from typing import Literal
from pydantic import BaseModel

Sleeve = Literal["donchian", "momentum", "neutral", "aroon_v2", "supertrend", "ema20_5m", "structure_1h", "buy_hold"]


class ComparisonAccount(BaseModel):
    id: Sleeve
    name: str
    equity: float
    return_pct: float
    max_drawdown_pct: float
    fees: float
    realized_pnl: float
    closed_trades: int
    quantity: float
    position: Literal["long", "short", "flat"]
    entry_price: float | None
    stop: float | None
    pending: Literal["entry", "exit"] | None
    annualized_return_pct: float | None = None
    timeframe: Literal["4h", "5m", "1h"] = "4h"
    initial_equity: float = 100000.0
    observed_at: int | None = None


class ComparisonStatus(BaseModel):
    status: Literal["not_started", "running", "stopped"]
    symbol: str
    timeframe: Literal["4h", "1m"] = "4h"
    initial_equity: float
    commission_pct: float
    recipe_version: str
    started_at: int | None
    updated_at: int | None
    stopped_at: int | None
    price: float | None
    last_error: str | None
    can_start: bool
    can_stop: bool
    refresh_interval_seconds: float | None = None
    accounts: list[ComparisonAccount]


class ComparisonCurvePoint(BaseModel):
    time: int
    donchian: float | None
    momentum: float | None
    buy_hold: float | None
    aroon_v2: float | None
    supertrend: float | None
    neutral: float | None = None
    ema20_5m: float | None = None
    structure_1h: float | None = None


class ComparisonCurve(BaseModel):
    points: list[ComparisonCurvePoint]


class ComparisonFill(BaseModel):
    sequence: int
    sleeve: Sleeve
    time: int
    side: Literal["buy", "sell"]
    kind: Literal["entry", "exit"]
    price: float
    quantity: float
    fee: float
    reason: Literal["entry", "signal", "stop", "tracking_stopped", "zone_failure", "opposite_pattern"]
    realized_pnl: float | None
    equity: float
    supplement_exchange: str | None = None


class ComparisonFills(BaseModel):
    items: list[ComparisonFill]
    next_offset: int | None


class ComparisonStartCommand(BaseModel):
    initial_equity: Literal[100000] = 100000


class ComparisonStopCommand(BaseModel):
    close_positions: Literal[True] = True


class ComparisonHistory(BaseModel):
    symbol: str
    timeframe: Literal["1m", "4h"]
    initial_equity: float
    commission_pct: float
    recipe_version: str
    start: int
    end: int
    bars: int
    data_hash: str
    accounts: list[ComparisonAccount]
    points: list[ComparisonCurvePoint]
    fills: list[ComparisonFill]
    supplement_bars: dict[str, int] | None = None
    supplement_fills: list[ComparisonFill] = []
