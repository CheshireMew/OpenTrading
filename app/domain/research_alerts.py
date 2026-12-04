"""Price/metric conditions shared by evaluation and atomic persistence."""

from datetime import datetime, timedelta, timezone
from typing import Any


def alert_expired(configuration, evaluated_at):
    value = configuration.get("expiresAt")
    if not value:
        return False
    expiry = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    if evaluated_at.tzinfo is None:
        evaluated_at = evaluated_at.replace(tzinfo=timezone.utc)
    return evaluated_at >= expiry


def should_trigger(rule: dict[str, Any], value: float, evaluated_at: datetime) -> bool:
    if alert_expired(rule.get("configuration", {}), evaluated_at):
        return False
    operator, threshold = rule["operator"], float(rule["threshold"])
    secondary, prior = rule.get("secondary_threshold"), rule.get("last_value")
    above = prior is not None and (float(prior) < threshold <= value or float(prior) == threshold < value)
    below = prior is not None and (float(prior) > threshold >= value or float(prior) == threshold > value)
    conditions = {
        "gt": value > threshold,
        "gte": value >= threshold,
        "lt": value < threshold,
        "lte": value <= threshold,
        "crosses": above or below,
        "crosses_above": above,
        "crosses_below": below,
        "between": secondary is not None and threshold <= value <= float(secondary),
        "outside": secondary is not None and (value < threshold or value > float(secondary)),
    }
    if not conditions.get(operator, False):
        return False
    last = rule.get("last_triggered_at")
    return last is None or evaluated_at >= last + timedelta(minutes=max(int(rule.get("cooldown_minutes") or 0), 0))
