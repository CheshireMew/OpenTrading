"""Validate the frozen computation and its handoff cursor before monitoring."""

from app.domain.web_push import technical_spec, rule_symbols, handoff_state
from app.services.chart_custom_intervals import supports_timeframe


async def validate_push_rules(body, market, *, max_symbols=128):
    targets = {rule.id: rule_symbols(rule) for rule in body.rules}
    if (
        len({symbol for symbols in targets.values() for symbol in symbols}) > max_symbols
        or sum(len(targets[rule.id]) for rule in body.rules if rule.kind == "technical") > max_symbols
    ):
        raise ValueError("后台监测容量已满，请减少规则或品种后重试")
    resolved = {}
    for rule in body.rules:
        if rule.kind == "technical":
            handoff_state(rule)
        for symbol in targets[rule.id]:
            if symbol not in resolved:
                resolved[symbol] = await market.resolve(symbol)
            info = resolved[symbol]
            if rule.kind == "technical" and not supports_timeframe(info, technical_spec(rule).timeframe):
                raise ValueError(f"{info.name} 不支持保存的技术警报周期")
    return {
        symbol: {"ticker": info.symbol, "exchange": info.exchange, "currency": info.currency}
        for symbol, info in resolved.items()
        if hasattr(info, "symbol")
    }
