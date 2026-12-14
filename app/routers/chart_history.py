"""Chart workspace history endpoints."""

from __future__ import annotations
import time
from typing import Literal
from fastapi import Depends, HTTPException, Path, Query, Request, Response
from app.contracts.chart_workspace import ChartSymbol, ChartBars, ChartMinuteHistory, ChartQuote, PineSeedData, FundingSettlements, PineCurrencyRates, PineExternalData
from app.infra.market_data.chart import MarketHttpError
from app.infra.market_data.exchange import MarketDataError
from app.contracts.chart_patterns import PatternSearchRequest, PatternSearchJob
from app.services.chart_pattern_search import PatternSearchCapacityError
from app.routers.chart_access import services, workspace_router


router = workspace_router()


@router.get("/symbols", response_model=list[ChartSymbol])
async def chart_symbols(
    symbol: str | None = Query(default=None, max_length=160), wait: bool = False, service=Depends(services)
):
    if symbol is not None:
        try:
            await service.market.resolve(symbol)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    return await service.market.symbols(wait_for_refresh=wait)


@router.get("/symbols/search", response_model=list[ChartSymbol])
async def search_chart_symbols(query: str = Query(min_length=1, max_length=128), service=Depends(services)):
    try:
        return await service.market.search_symbols(query)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get(
    "/symbol-icons/{asset}",
    response_class=Response,
    responses={200: {"content": {"image/png": {}, "image/jpeg": {}, "image/webp": {}, "image/gif": {}}}},
)
async def chart_symbol_icon(
    request: Request, asset: str = Path(pattern=r"^[A-Z0-9._-]{1,40}$"), service=Depends(services)
):
    icon = await service.market.icons.get(asset)
    if icon is None:
        return Response(status_code=404, headers={"Cache-Control": "public, max-age=60"})
    headers = {
        "Cache-Control": "public, max-age=86400, stale-if-error=604800",
        "ETag": icon.etag,
        "X-Content-Type-Options": "nosniff",
    }
    if request.headers.get("if-none-match") == icon.etag:
        return Response(status_code=304, headers=headers)
    return Response(icon.content, media_type=icon.media_type, headers=headers)


@router.get("/bars", response_model=ChartBars)
async def chart_bars(
    symbol: str,
    timeframe: str,
    limit: int = Query(1000, ge=1, le=1000),
    start: int | None = None,
    end: int | None = None,
    service=Depends(services),
):
    try:
        return await service.market.bars(symbol, timeframe, limit, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    except TimeoutError as exc:
        raise HTTPException(504, "行情查询超时，请重试") from exc
    except (MarketHttpError, MarketDataError) as exc:
        raise HTTPException(502, "历史行情暂时加载失败，请重试") from exc


@router.get("/minute-history", response_model=ChartMinuteHistory)
async def chart_minute_history(symbol: str, start: int, end: int, service=Depends(services)):
    try:
        return await service.market.history.minute_history(symbol, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(504, "分钟行情查询超时，请重试") from exc
    except (MarketHttpError, MarketDataError) as exc:
        raise HTTPException(502, "分钟行情暂时加载失败，请重试") from exc


@router.get("/quotes", response_model=list[ChartQuote])
async def chart_quotes(symbols: str, service=Depends(services)):
    return await service.market.quotes(list(dict.fromkeys(symbols.split(",")))[:100])


@router.get("/funding", response_model=FundingSettlements)
async def chart_funding(symbol: str, start: int = Query(ge=0), end: int = Query(ge=0), service=Depends(services)):
    if start > end:
        raise HTTPException(422, "资金费查询开始时间必须早于结束时间")
    try:
        return await service.market.funding(symbol, start, min(end, int(time.time() * 1000)))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "资金费记录暂时加载失败，请重试") from exc


@router.get("/currency-rates", response_model=PineCurrencyRates)
async def chart_currency_rates(
    from_currency: str = Query(alias="from", pattern=r"^[A-Z]{3,6}$"),
    to_currency: str = Query(alias="to", pattern=r"^[A-Z]{3,6}$"),
    start: int = Query(),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.currencies.load(from_currency, to_currency, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc
    except (MarketHttpError, MarketDataError, TimeoutError) as exc:
        raise HTTPException(502, "历史汇率加载失败，请重试") from exc


@router.get("/pine-seeds", response_model=PineSeedData)
async def chart_pine_seeds(
    source: str = Query(min_length=6, max_length=105),
    symbol: str = Query(min_length=1, max_length=42),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.seeds.load(source, symbol, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/pine-data", response_model=PineExternalData)
async def chart_pine_data(
    kind: Literal["financial", "economic", "dividends", "splits", "earnings"],
    symbol: str = Query(min_length=1, max_length=80),
    field: str = Query(min_length=1, max_length=80),
    period: str = Query(default="", max_length=3),
    start: int = Query(),
    end: int = Query(),
    service=Depends(services),
):
    try:
        return await service.market.pine_data.load(kind, symbol, field, period, start, end)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/pattern-searches", response_model=PatternSearchJob)
async def chart_pattern_search(body: PatternSearchRequest, service=Depends(services)):
    try:
        return await service.patterns.create(body)
    except PatternSearchCapacityError as exc:
        raise HTTPException(429, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/pattern-searches/{key}", response_model=PatternSearchJob)
async def chart_pattern_search_status(key: str, response: Response, service=Depends(services)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return service.patterns.get(key)
    except KeyError as exc:
        raise HTTPException(404, "走势搜索已过期，请重新搜索") from exc


@router.post("/pattern-searches/{key}/cancel", response_model=PatternSearchJob)
async def chart_pattern_search_cancel(key: str, service=Depends(services)):
    try:
        return service.patterns.cancel(key)
    except KeyError as exc:
        raise HTTPException(404, "走势搜索已过期，请重新搜索") from exc


@router.get("/replay/bars", response_model=ChartBars)
async def chart_replay_bars(
    response: Response,
    symbol: str,
    timeframe: str,
    end: int = Query(...),
    start: int | None = Query(None),
    limit: int = Query(1000, ge=1, le=1000),
    service=Depends(services),
):
    upper = min(end, int(time.time() * 1000))
    if start is not None and start >= upper:
        raise HTTPException(422, "回放开始时间必须早于结束时间")
    try:
        result = await service.market.replay_bars(symbol, timeframe, limit, start, upper)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(504, "行情查询超时，请重试") from exc
    except (MarketHttpError, MarketDataError) as exc:
        raise HTTPException(502, "回放历史行情暂时加载失败，请重试") from exc
    response.headers["Cache-Control"] = "public, max-age=" + (
        "86400" if result.bars and end == upper and upper < int(time.time() * 1000) - 86400000 else "30"
    )
    return result
