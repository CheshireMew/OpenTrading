"""The same OHLC/session requirements for strategy runs and technical alerts."""
import math
from app.domain.market.chart_intervals import has_trading_sessions


def validate_chart_history_page(data, start, end, previous=None, *, require_ohlc=True):
    session_market = has_trading_sessions(data.symbol)
    sparse = data.symbol.market in {'alpha', 'web3'}
    coverage = data.replay_coverage
    if session_market and (coverage is None or not coverage.complete) or coverage and not coverage.complete:
        raise ValueError('运行区间有行情缺口或交易日历尚未核实，未执行计算')
    if require_ohlc and (data.symbol.close_only or any(bar.closeOnly for bar in data.bars)):
        raise ValueError('区间包含仅收盘价数据，不能用于成交模拟')
    bars = [bar for bar in data.bars if bar.closed and bar.closeTime <= end]
    for bar in bars:
        if not all(math.isfinite(value) for value in (bar.time, bar.closeTime, bar.open, bar.high, bar.low, bar.close, bar.volume)) or bar.closeTime <= bar.time or bar.low <= 0 or not (bar.low <= min(bar.open, bar.close) <= max(bar.open, bar.close) <= bar.high) or bar.volume < 0:
            raise ValueError('行情 OHLCV 数据无效，未执行计算')
        if bar.time < start or previous and (bar.time <= previous.time or bar.time < previous.closeTime):
            raise ValueError('行情分页没有前进，运行已停止')
        if previous and previous.closeTime != bar.time and not sparse:
            checked = max(start, previous.closeTime)
            for interval in coverage.non_trading_ranges if coverage else ():
                if interval.start > checked:
                    break
                checked = max(checked, interval.end)
                if checked >= bar.time:
                    break
            if checked < bar.time:
                raise ValueError('运行区间有行情缺口，请补齐数据后重试')
        previous = bar
    return bars
