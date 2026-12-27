"""Prepare the verified, bounded input series for a new Pine run."""
import asyncio

from app.domain.market.chart_intervals import has_trading_sessions
from app.infra.async_cleanup import wait_for_completion
from app.services.chart_bar_service import close_boundary
from app.services.chart_custom_intervals import supports_timeframe
from app.services.chart_history_validation import validate_chart_history_page
from app.services.pine_input import PineInputSpool, check_range
from config import settings


async def prepare_run_history(market, folder, request, script, api, report):
    info = await market.resolve(request.symbol)
    if not supports_timeframe(info, request.timeframe) or info.close_only:
        raise ValueError("该品种或周期不提供完整 OHLC，不能用于成交模拟")
    spool, cursor = PineInputSpool(folder), request.start
    session_market = has_trading_sessions(info)
    sparse = info.market in {"alpha", "web3"}
    check_range(request, continuous=not session_market and not sparse)
    while cursor <= request.end:
        loader = market.replay_bars if session_market or sparse else market.bars
        data = await loader(request.symbol, request.timeframe, limit=1000, start=cursor, end=request.end)
        coverage = data.replay_coverage
        info = data.symbol
        batch = validate_chart_history_page(data, cursor, request.end, spool.last)
        if not batch:
            if coverage and coverage.next_start is not None and cursor < coverage.next_start < request.end:
                cursor = coverage.next_start
                continue
            break
        writing = asyncio.create_task(asyncio.to_thread(spool.append, batch))
        await wait_for_completion(writing)
        cursor = batch[-1].closeTime
        await report(
            progress={
                "phase": "loading",
                "mode": "indeterminate",
                "completed": spool.count,
                "unit": "candles",
            },
        )
    if spool.count < 2:
        raise ValueError("运行区间不足两根已收盘 K 线")
    if (
        not session_market
        and not sparse
        and spool.first.time >= close_boundary(request.start, request.timeframe)
    ):
        raise ValueError("开始区间数据不完整，请补齐行情或调整区间")
    if (
        not session_market
        and not sparse
        and spool.last.closeTime < request.end
        and close_boundary(spool.last.closeTime, request.timeframe) <= request.end
    ):
        raise ValueError("结束区间数据不完整，未生成收益结果")
    return {
        "source": script.data["source"],
        "request": request.model_dump(),
        "symbol": info.model_dump(),
        "bars_file": "bars.ndjson",
        "input_budget": {"bars": settings.PINE_RUN_MAX_BARS, "bytes": settings.PINE_RUN_MAX_INPUT_BYTES},
        "api": api,
        "libraries": request.libraries,
    }
