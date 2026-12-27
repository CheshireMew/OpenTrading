"""One interpretation of scheduler timestamps for readiness and the data panel."""
from datetime import timedelta

from app.infra.persistence.runtime_status_repository import BACKGROUND_COMPONENT, MARKET_INDICATORS_COMPONENT
from config import settings


def component_status(component, status, heartbeat, last_success, next_run, now):
    if component == MARKET_INDICATORS_COMPONENT and settings.uses_remote_data:
        return "empty"
    if status in {"stopped", "failed"}:
        return status
    grace = timedelta(seconds=settings.BACKGROUND_HEARTBEAT_STALE_SECONDS)
    if component == BACKGROUND_COMPONENT:
        if now - heartbeat > grace:
            return "stale"
        return status if status in {"ready", "starting"} else "failed"
    if component == MARKET_INDICATORS_COMPONENT:
        deadline = next_run or heartbeat + timedelta(hours=settings.MARKET_CRON_INTERVAL_HOURS)
        if now > deadline + grace:
            return "stale"
        if status in {"running", "ready", "starting"}:
            return status if last_success else "starting"
    return status if status in {"ready", "running", "starting"} else "failed"
