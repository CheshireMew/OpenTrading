from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import math

from app.domain.market.candles import current_candle_open_ms
from app.application.persistence_ports import TradeSignalRepositoryPort
from app.contracts.research import (
    ResearchArchiveCommand,
    TradeSignalPageResponse,
    TradeSignalResponse,
    TradeSignalStatsResponse,
)


class TradeSignalService:
    def __init__(self, repository: TradeSignalRepositoryPort) -> None:
        self._repository = repository

    def record_analysis(self, response, observed_at):
        """Keep the first actionable analysis per side and source candle."""
        analysis = response.ai_analysis
        if not isinstance(analysis, dict) or not observed_at or response.status != "fresh":
            return
        side = {"BUY": "long", "SELL": "short"}.get(analysis.get("signal"))
        price, target, stop = response.current_price, analysis.get("take_profit"), analysis.get("stop_loss")
        if not side or not all(isinstance(n, (int, float)) and math.isfinite(n) and n > 0 for n in (price, target, stop)):
            return
        if not (stop < price < target if side == "long" else target < price < stop):
            return
        timeframe = response.timeframe
        anchor = current_candle_open_ms(observed_at, timeframe)
        identity = f"ai/{response.symbol.upper()}/{timeframe}/{anchor}/{side}"
        # The forming candle includes pre-signal extremes. Evaluate only
        # complete minutes following the quote while retaining its true price.
        start = (observed_at + 59_999) // 60_000 * 60_000
        snapshot = response.model_dump(mode="json", exclude={"kline_data"})
        snapshot.update(observedAt=observed_at, evaluationTimeframe="1m")
        return self._repository.create_signal(dict(
            id=hashlib.sha256(identity.encode()).hexdigest(), symbol=response.symbol.upper(), timeframe=timeframe,
            source="ai", mode="ai", strategy="realtime_market_analysis", signal_status="ready", side=side,
            entry=price, target=target, stop=stop, risk_reward=abs((target-price)/(price-stop)),
            confidence=analysis.get("confidence"), reason=analysis.get("reasoning", ""), current_price=price,
            entry_time=start, market_snapshot=snapshot,
            expires_at=datetime.fromtimestamp(start/1000 + 7*86400, timezone.utc).replace(tzinfo=None),
        ))

    def list_signals(
        self,
        *,
        symbol: str | None,
        outcome_status: str | None,
        source: str | None,
        include_archived: bool,
        offset: int,
        limit: int,
    ) -> TradeSignalPageResponse:
        rows, total = self._repository.list_signals(
            symbol=symbol,
            outcome_status=outcome_status,
            source=source,
            include_archived=include_archived,
            offset=offset,
            limit=limit,
        )
        return TradeSignalPageResponse(items=rows, total=total, offset=offset, limit=limit)

    def get_stats(self) -> TradeSignalStatsResponse:
        return TradeSignalStatsResponse.model_validate(self._repository.get_stats())

    def archive(
        self,
        signal_id: str,
        command: ResearchArchiveCommand,
        *,
        archived: bool,
    ) -> TradeSignalResponse:
        return TradeSignalResponse.model_validate(
            self._repository.set_signal_archived(
                signal_id,
                command.expectedVersion,
                archived,
            )
        )
