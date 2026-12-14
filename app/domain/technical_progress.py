"""Advance a single symbol while keeping rule-level timestamps independent of commit order."""

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class TechnicalProgress:
    events: tuple[Any, ...]
    cursor: dict
    latest: int | None
    evaluated: int
    enabled: bool


def advance_technical(symbols, symbol, result, *, through, cooldown_minutes, once, triggered_at, evaluated_at):
    if result.through <= through:
        return None
    last = symbols.get(symbol, {}).get("last_triggered")
    accepted = []
    for event in sorted(result.alerts, key=lambda item: item.time):
        if not through < event.time <= result.through:
            continue
        if last is not None and event.time - last < cooldown_minutes * 60_000:
            continue
        accepted.append(event)
        last = event.time
        if once:
            break

    cursor = dict(through=result.through, seed_start=result.spec.seed_start, last_triggered=last)
    if result.checkpoint is not None:
        cursor["checkpoint"] = result.checkpoint.model_dump(exclude_none=True)
    # A watchlist shares its displayed timestamps, never its per-symbol cooldown.
    latest = max((t for t in (triggered_at, last, *(entry.get("last_triggered") for entry in symbols.values()))
                  if t is not None), default=None)
    evaluated = max(result.through, evaluated_at) if evaluated_at is not None else result.through
    return TechnicalProgress(tuple(accepted), cursor, latest, evaluated, not (once and accepted))


def event_message(symbol, timeframe, event):
    return f"{symbol} · {timeframe} · {event.title or event.type}" + (f" · {event.message}" if event.message else "")
