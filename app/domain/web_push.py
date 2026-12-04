from __future__ import annotations

from typing import Literal
import json
import math
import time
from app.domain.chart_alerts import read_technical_spec
from app.domain.chart_tpo import TpoCheckpoint
from app.domain.alert_delivery import AlertRemoteDelivery, AlertDeliveryState
from urllib.parse import urlsplit
from pydantic import BaseModel, Field, field_validator


class PushKeys(BaseModel):
    p256dh: str = Field(min_length=80, max_length=100, pattern=r"^[A-Za-z0-9_=-]+$")
    auth: str = Field(min_length=20, max_length=32, pattern=r"^[A-Za-z0-9_=-]+$")


class PushSubscription(BaseModel):
    endpoint: str = Field(max_length=4096)
    keys: PushKeys

    @field_validator("endpoint")
    @classmethod
    def browser_push_service(cls, value: str):
        url = urlsplit(value)
        host = (url.hostname or "").lower()
        domains = ("fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com")
        if (
            url.scheme != "https"
            or url.username
            or url.password
            or url.port not in (None, 443)
            or not any(host == domain or host.endswith("." + domain) for domain in domains)
        ):
            raise ValueError("Unsupported browser push endpoint")
        return value


class PushPriceRule(BaseModel):
    kind: Literal["price"] = "price"
    id: str = Field(min_length=1, max_length=100)
    version: int = Field(ge=1)
    symbol: str = Field(min_length=1, max_length=160)
    name: str = Field(min_length=1, max_length=200)
    operator: Literal["gt", "gte", "lt", "lte", "crosses", "crosses_above", "crosses_below"]
    threshold: float = Field(gt=0, allow_inf_nan=False)
    once: bool = True
    cooldownMinutes: int = Field(default=1, ge=0, le=525600)
    initialPrice: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    expiresAt: int | None = None
    push: bool = True
    remote: AlertRemoteDelivery | None = None
    local: bool = False


class PushTechnicalRule(BaseModel):
    kind: Literal["technical"]
    id: str = Field(min_length=1, max_length=100)
    version: int = Field(ge=1)
    symbol: str = Field(min_length=1, max_length=160)
    name: str = Field(min_length=1, max_length=200)
    technical: str = Field(min_length=2, max_length=8_000_000)
    technicalState: str = Field(default="{}", max_length=8_000_000)
    once: bool = True
    cooldownMinutes: int = Field(default=1, ge=0, le=525600)
    expiresAt: int | None = None
    push: bool = True
    remote: AlertRemoteDelivery | None = None
    local: bool = False


class PushDeviceWrite(BaseModel):
    expectedRevision: int = Field(ge=0)
    subscription: PushSubscription | None = None
    rules: list[PushPriceRule | PushTechnicalRule] = Field(max_length=100)
    acknowledged: list[str] = Field(default_factory=list, max_length=200)


class PushOptions(BaseModel):
    publicKey: str
    maxRules: int = 100
    maxPayloadBytes: int = 8 * 1024 * 1024
    technical: bool = True
    emailConfigured: bool = False
    emailVerification: bool = False
    webhooks: bool = True


class PushRuleState(BaseModel):
    id: str
    version: int
    enabled: bool
    lastValue: float | None = None
    lastTriggeredAt: int | None = None
    kind: Literal["price", "technical"] = "price"
    technicalState: str | None = None
    technicalErrors: str | None = None


class PushEvent(BaseModel):
    id: str
    ruleId: str
    ruleVersion: int
    title: str
    body: str
    symbol: str
    time: int
    price: float | None = None
    once: bool
    kind: Literal["price", "technical"] = "price"
    timeframe: str | None = None
    technicalType: str | None = None
    sourceEvent: dict[str, str | float | int | None] | None = None
    createdAt: int | None = None


class PushDeviceState(BaseModel):
    revision: int
    enabled: bool
    rules: list[PushRuleState]
    events: list[PushEvent]
    verifiedEmails: list[str] = Field(default_factory=list)
    deliveries: list[AlertDeliveryState] = Field(default_factory=list)
    pushActive: bool = True


def technical_spec(rule):
    return read_technical_spec({"technical": rule.technical})


def rule_symbols(rule):
    if rule.kind == "price":
        return [rule.symbol]
    spec = technical_spec(rule)
    return spec.symbols or [rule.symbol]


def handoff_state(rule):
    spec = technical_spec(rule)
    symbols = rule_symbols(rule)
    if not spec.engine:
        raise ValueError("技术警报需要先保存并核验计算引擎")
    if spec.symbols and rule.symbol not in spec.symbols:
        raise ValueError("技术警报的主品种必须属于保存的范围")
    state = json.loads(rule.technicalState)
    if not isinstance(state, dict) or state.get("version", rule.version) != rule.version:
        raise ValueError("技术警报进度版本不符")
    entries = state.get("symbols", {})
    if not isinstance(entries, dict) or any(symbol not in symbols for symbol in entries):
        raise ValueError("技术警报进度包含范围外的品种")
    normalized = {}
    for symbol in symbols:
        saved = entries.get(symbol, {})
        if not isinstance(saved, dict):
            raise ValueError("技术警报进度格式无效")
        seed = spec.seeds.get(symbol)
        start = saved.get("seed_start", seed.start if seed else spec.seed_start)
        through = saved.get("through", seed.through if seed else spec.initial_through)
        last = saved.get("last_triggered")
        if (
            not all(
                isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
                for value in (start, through)
            )
            or through <= start
            or through > time.time() * 1000 + 5000
        ):
            raise ValueError("技术警报需要已核验的历史起点和检查进度")
        if last is not None and (not isinstance(last, (int, float)) or not math.isfinite(last) or last > through):
            raise ValueError("技术警报触发时间与进度不符")
        checkpoint = saved.get(
            "checkpoint",
            seed.checkpoint.model_dump(exclude_none=True) if seed and seed.checkpoint is not None else None,
        )
        value = {"seed_start": start, "through": through, "last_triggered": last}
        if checkpoint is not None:
            parsed = TpoCheckpoint.model_validate(checkpoint)
            if spec.kind != "tpo" or parsed.symbol != symbol or parsed.through != through:
                raise ValueError("TPO 进度与监测品种或时间不符")
            value["checkpoint"] = parsed.model_dump(exclude_none=True)
        elif spec.kind == "tpo":
            raise ValueError("TPO 后台监测需要已保存的检查进度")
        normalized[symbol] = value
    return {"version": rule.version, "symbols": normalized}
