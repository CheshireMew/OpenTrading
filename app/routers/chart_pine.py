"""Chart workspace pine endpoints."""

from __future__ import annotations
from typing import Literal
from fastapi import Depends, HTTPException, Query, Request
from app.contracts.chart_workspace import PineRun, PineRunRequest, PineRecords, PineCapabilities, PineRunPage, PineRunDeleteRequest, PineRunDeleteResponse
from app.infra.executor import run_workspace
from app.routers.chart_access import services, workspace_router, document_call, document_error


router = workspace_router()


@router.get("/capabilities", response_model=PineCapabilities)
async def chart_capabilities():
    return PineCapabilities(
        supported=[
            "Pine v5/v6 常用指标与 strategy",
            "多图、绘图、原版 v7.2",
            "已接入品种的多周期请求",
            "命名 OCA cancel/reduce/none 订单组",
            "strategy.margin_liquidation_price",
            "barmerge.lookahead_on",
            "策略测试器 Bar Magnifier",
            "历史日汇率及账户币种换算",
            "全局／局部／函数 varip、集合、chart.point 及自定义类型 varip 字段",
            "SEC 财报及 FRED 经济数据请求和快照重跑",
            "税前分红与拆股历史",
            "Seeds 独立每日表达式、函数、元组、输入覆盖和快照",
            "美国本土美元股票的实际与预期每股收益",
            "完整源码外部库、固定版本、依赖及类型／方法／枚举／常量导出",
        ],
        limited=[
            "实时计算使用实际收到的行情更新",
            "历史 OHLC 成交模拟不是逐 tick 还原",
            "USDT/USDC 采用美元名义汇率，未模拟脱锚",
            "财报限已映射的美国上市公司原始申报；按披露日次日 UTC 生效，与 FactSet 口径不同",
            "经济数据限已映射指标，需配置 FRED_API_KEY；从发布日期次日 UTC 生效",
            "Seeds 没有历史上传时间，按源 EOD 日期收盘生效，缺失日期返回 na",
            "盈利公告从源日期的次日本地零点生效，历史覆盖不足时报错",
            "lookahead_on 未偏移表达式可能读取未来数据",
            "Bar Magnifier 使用最多 200000 根实际细周期 K 线；缺失、不一致或无更细周期时拒绝运行，暂不支持与 calc_on_order_fills 组合",
        ],
        unsupported=[
            "税后 net 分红、standardized 每股收益和盈利公告 lookahead_on",
            "未提供完整源码的外部 Pine 库；重载参数类型无法确定时拒绝运行",
        ],
    )


@router.get("/pine-runs", response_model=list[PineRun])
async def chart_pine_runs(service=Depends(services)):
    return await run_workspace(service.runs.list)


@router.get("/pine-runs/page", response_model=PineRunPage)
async def chart_pine_run_page(
    query: str = Query("", max_length=200),
    status: Literal["queued", "loading", "running", "completed", "failed", "cancelled", "interrupted"] | None = None,
    symbol: str | None = Query(None, max_length=160),
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    service=Depends(services),
):
    return await run_workspace(
        lambda: service.runs.page(query=query, status=status, symbol=symbol, offset=offset, limit=limit)
    )


@router.post("/pine-runs/delete", response_model=PineRunDeleteResponse)
async def chart_delete_pine_runs(body: PineRunDeleteRequest, service=Depends(services)):
    try:
        return PineRunDeleteResponse(deleted=await service.runs.remove(body.ids))
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc
    except OSError as exc:
        raise HTTPException(503, "回测文件暂未全部删除，请检查文件占用后重试") from exc


@router.post("/pine-runs", response_model=PineRun)
async def chart_create_pine_run(body: PineRunRequest, request: Request, service=Depends(services)):
    try:
        return await service.runs.create(
            body, str(request.base_url).rstrip("/") + "/api/v1/chart-workspace", recording="report"
        )
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc


@router.get("/pine-runs/{key}", response_model=PineRun)
async def chart_get_pine_run(key: str, service=Depends(services)):
    return await run_workspace(lambda: document_call(lambda: service.runs.get(key)))


@router.post("/pine-runs/{key}/cancel", response_model=PineRun)
async def chart_cancel_pine_run(key: str, service=Depends(services)):
    await run_workspace(lambda: document_call(lambda: service.runs.get(key)))
    return await service.runs.cancel(key)


@router.post("/pine-runs/{key}/rerun", response_model=PineRun)
async def chart_rerun_pine(key: str, request: Request, service=Depends(services)):
    previous = await run_workspace(lambda: document_call(lambda: service.runs.get(key)))
    try:
        return await service.runs.create(
            previous.request, str(request.base_url).rstrip("/") + "/api/v1/chart-workspace", frozen_from=key
        )
    except (KeyError, ValueError) as exc:
        raise document_error(exc) from exc


@router.get("/pine-runs/{key}/records", response_model=PineRecords)
async def chart_pine_records(
    key: str,
    kind: Literal["equity", "trades", "open_trades", "orders", "fills", "warnings", "bars"] = "trades",
    offset: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=10000),
    sampled: bool = False,
    service=Depends(services),
):
    return await run_workspace(
        lambda: document_call(lambda: service.runs.records(key, kind, offset, limit, sampled=sampled))
    )
