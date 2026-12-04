"""Frozen destinations and message rendering for chart alert delivery."""

import json
import re
from datetime import datetime, timezone
from email.headerregistry import Address
from email.errors import HeaderParseError
from typing import Literal
from urllib.parse import urlsplit
from pydantic import BaseModel, ConfigDict, Field, field_validator

PLACEHOLDER = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
DELIVERY_VARIABLES = {
    "symbol",
    "ticker",
    "exchange",
    "currency",
    "close",
    "time",
    "timenow",
    "message",
    "alert_name",
    "event_id",
    "interval",
    "strategy.order.alert_message",
    "strategy.order.price",
    "strategy.order.contracts",
    "strategy.order.action",
}


def email_address(value):
    value = value.strip()
    try:
        value.encode("ascii")
        parsed = Address(addr_spec=value)
        if not parsed.username or not parsed.domain:
            raise ValueError()
    except (ValueError, UnicodeError, HeaderParseError):
        raise ValueError("请填写有效的邮箱地址") from None
    if any(char.isspace() for char in value) or "\r" in value or "\n" in value:
        raise ValueError("请填写有效的邮箱地址")
    return value


class AlertWebhook(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=4096)
    headers: dict[str, str] = Field(default_factory=dict, max_length=10)
    secret: str = Field(default="", max_length=1000, repr=False)
    message: str = Field(default="", max_length=20000)

    @field_validator("message")
    @classmethod
    def known_variables(cls, value):
        unknown = set(PLACEHOLDER.findall(value)) - DELIVERY_VARIABLES
        if unknown:
            raise ValueError("消息包含未支持的变量：" + ", ".join(sorted(unknown)))
        return value

    @field_validator("url")
    @classmethod
    def destination(cls, value):
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.fragment
            or any(c.isspace() for c in value)
        ):
            raise ValueError("Webhook 地址必须是完整的 HTTP 或 HTTPS 地址")
        if parsed.port is not None and not 1 <= parsed.port <= 65535:
            raise ValueError("Webhook 端口无效")
        return value

    @field_validator("headers")
    @classmethod
    def request_headers(cls, value):
        for key, text in value.items():
            if (
                not re.fullmatch(r"[A-Za-z0-9!#$%&\x27*+.^_`|~-]{1,100}", key)
                or len(text) > 4000
                or any(char in text for char in "\r\n")
                or key.lower() in {"host", "content-length", "connection", "transfer-encoding"}
            ):
                raise ValueError("Webhook 请求头无效")
        return value


class AlertRemoteDelivery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str | None = Field(default=None, max_length=320)
    webhook: AlertWebhook | None = None

    @field_validator("email")
    @classmethod
    def valid_email(cls, value):
        return email_address(value) if value is not None else None


class AlertDeliveryState(BaseModel):
    id: str
    eventId: str
    ruleId: str
    channel: Literal["email", "webhook"]
    status: Literal["pending", "sent", "failed", "cancelled"]
    attempts: int
    error: str = ""
    updatedAt: int
    createdAt: int
    retryAt: int | None = None
    title: str = ""


class AlertDeliveryPage(BaseModel):
    items: list[AlertDeliveryState]
    nextCursor: str | None = None


class EmailVerificationRequest(BaseModel):
    email: str = Field(max_length=320)

    @field_validator("email")
    @classmethod
    def valid_email(cls, value):
        return email_address(value)


class EmailVerificationConfirm(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    code: str = Field(pattern=r"^\d{6}$")


class EmailVerificationState(BaseModel):
    id: str
    email: str
    expiresAt: int
    retryAfter: int = 60


def delivery_context(event, metadata=None):
    meta = metadata or {}
    source = event.get("sourceEvent") or {}

    def moment(value):
        return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat().replace("+00:00", "Z")

    return {
        "symbol": event["symbol"],
        "ticker": meta.get("ticker", event["symbol"].split(":")[-1]),
        "exchange": meta.get("exchange", event["symbol"].split(":")[0]),
        "currency": meta.get("currency", ""),
        "close": event.get("price"),
        "time": moment(source.get("bar_time", event["time"])),
        "timenow": moment(event.get("createdAt") or event["time"]),
        "message": source.get("message") or event["body"],
        "alert_name": event["title"],
        "event_id": event["id"],
        "interval": event.get("timeframe") or "",
        "strategy.order.alert_message": source.get("message", ""),
        "strategy.order.price": source.get("price"),
        "strategy.order.contracts": source.get("quantity"),
        "strategy.order.action": (
            "buy" if source.get("direction") == 1 else "sell" if source.get("direction") == -1 else ""
        ),
    }


def webhook_message(settings, event, metadata=None):
    context = delivery_context(event, metadata)
    if not settings.message:
        payload = {
            key: event[key]
            for key in (
                "id",
                "ruleId",
                "ruleVersion",
                "title",
                "body",
                "symbol",
                "time",
                "price",
                "kind",
                "timeframe",
                "technicalType",
                "sourceEvent",
            )
            if key in event
        }
        payload["ticker"] = context["ticker"]
        payload["exchange"] = context["exchange"]
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "application/json"
    template = settings.message
    unknown = {key for key in PLACEHOLDER.findall(template) if key not in context}
    if unknown:
        raise ValueError("消息包含未支持的变量：" + ", ".join(sorted(unknown)))

    def render(as_json):
        result = []
        quoted = False
        escaped = False
        cursor = 0
        for match in PLACEHOLDER.finditer(template):
            segment = template[cursor : match.start()]
            for char in segment:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    quoted = not quoted
            result.append(segment)
            value = context[match[1]]
            if as_json:
                result.append(
                    json.dumps("" if value is None else str(value), ensure_ascii=False)[1:-1]
                    if quoted
                    else json.dumps(value, ensure_ascii=False)
                )
            else:
                result.append("" if value is None else str(value))
            cursor = match.end()
        return "".join(result) + template[cursor:]

    try:
        candidate = render(True)
        json.loads(candidate)
        return candidate, "application/json"
    except json.JSONDecodeError:
        return render(False), "text/plain"
