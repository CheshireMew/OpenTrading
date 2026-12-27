"""The parser, discovery and dispatch use the same command definitions."""

from dataclasses import dataclass
from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, create_model, model_validator

from app.contracts.research import MarketScreenerFilters
from app.domain.chart_alerts import TechnicalSpec


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, populate_by_name=True)


@dataclass(frozen=True)
class Action:
    title: str
    model: type[Input]
    result: str
    effect: str
    target: str
    positional: str | None


actions: dict[str, Action] = {}
Text = Annotated[str, Field(min_length=1, pattern=r"\S")]
Limit = Annotated[int, Field(ge=1, le=1000000)]
Length = Annotated[int, Field(ge=1, le=10000)]
Time = int | Text
Version = Annotated[int, Field(ge=1)]
Symbols = Annotated[list[Text], Field(min_length=1, max_length=1000)]
Id = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_.:-]{1,160}$")]


def add(key, title, result, positional=None, *, target="api", effect="read", **fields):
    if effect in {"write", "export", "submit", "sync"}:
        fields["dry_run"] = (bool, False)
    model = create_model(key.replace(".", "_"), __base__=Input, **fields)
    actions[key] = Action(title, model, result, effect, target, positional)


class Point(Input):
    time: Time
    price: float


class Cell(Input):
    symbol: Text
    tf: Text


class Filter(Input):
    tf: Text = "4h"
    kind: Literal["sma", "ema", "rsi", "highest", "lowest"] = "ema"
    length: Length = 200
    left: Literal["close", "indicator"] = "close"
    op: Literal["gt", "gte", "lt", "lte"] = "gt"
    value: float | None = None

    @model_validator(mode="after")
    def operands(self):
        if self.left == "indicator" and self.value is None:
            raise ValueError("比较指标数值时请指定 value")
        return self


class PineInput(Input):
    symbol: Text
    tf: Text
    start: Time = Field(alias="from")
    to: Time
    source: Text | None = None
    file: Text | None = None
    inputs: dict = {}
    props: dict = {}
    libraries: dict[str, str] = {}
    name: Text | None = None


class Alert(Input):
    name: Text
    symbols: Symbols | None = None
    watchlist: Id | None = None
    price: Annotated[float, Field(gt=0)] | None = None
    operator: Literal["gt", "gte", "lt", "lte", "crosses_above", "crosses_below", "crosses"] = "crosses_above"
    script_id: Text | None = Field(None, description="Browser Pine document ID. Pinned at creation.")
    tf: Text | None = Field(None, description="Timeframe for script_id")
    technical: TechnicalSpec | None = Field(
        None, description="TechnicalSpec v1: conditions, pine, strategy, footprint or tpo"
    )
    high_days: Annotated[int, Field(ge=1, le=500)] | None = None
    once: bool = False
    cooldown: Annotated[int, Field(ge=0, le=43200)] = 1

    @model_validator(mode="after")
    def rules(self):
        if bool(self.symbols) == bool(self.watchlist):
            raise ValueError("需要 symbols 或 watchlist，两者只选一项")
        if sum(v is not None for v in [self.price, self.technical, self.high_days, self.script_id]) != 1:
            raise ValueError("请选择 price、technical、high_days 或 script_id 之一")
        if bool(self.script_id) != bool(self.tf):
            raise ValueError("引用浏览器脚本时须同时给出 script_id 和 tf")
        return self


def register():
    span = dict(symbol=Text, tf=(Text, "1h"), start=(Time | None, Field(None, alias="from")), to=(Time | None, None))
    bars = dict(**span, limit=(Limit | None, None), closed=(bool, False), cache_only=(bool, False))
    add("market.search", "搜索品种，返回完整品种 ID", "items: ChartSymbol[]", "query", query=Text)
    add("market.quote", "批量最新报价，逗号分隔", "items: ChartQuote[]", "symbols", symbols=Symbols)
    add(
        "market.bars",
        "按 UTC 开盘时间查询 [from,to) 行情",
        "symbol, timeframe, bars: ChartBar[], sources, count",
        "symbol",
        **bars,
    )
    add(
        "market.export",
        "流式导出 K 线，新建文件，不覆盖",
        "path, format, rows, bytes, sha256",
        "symbol",
        **bars,
        path=(Text | None, None),
        format=(Literal["parquet", "csv", "jsonl"], "parquet"),
        effect="export",
    )
    add(
        "market.funding",
        "永续资金费结算记录",
        "FundingSettlements",
        "symbol",
        symbol=Text,
        start=(Time, Field(alias="from")),
        to=(Time | None, None),
    )
    add(
        "market.oi",
        "永续持仓量与衍生品指标",
        "ChartDerivatives",
        "symbol",
        symbol=Text,
        hours=(Literal[1, 4, 24, 168], 24),
        at=(Time | None, None),
    )
    for name, title in [
        ("market.coverage", "检查本地覆盖"),
        ("market.sync", "仅补齐缺口，可重复执行恢复"),
        ("data.verify", "校验本地 K 线与连续性"),
        ("data.repair", "补齐并复查缺口"),
    ]:
        add(
            name,
            title,
            "symbol, storage, tf, from, to, missing, missingRows, rows, estimateBytes, freeBytes, complete, invalid",
            "symbol",
            **span,
            target="cache",
            effect="sync" if name.endswith(("sync", "repair")) else "read",
        )
    for key in ["coverage", "sync"]:
        actions["data." + key] = actions["market." + key]
    add("data.catalog", "检索本机行情、研究序列、指标、快照和 AlphaPilot 数据集",
        "items, issues", "query", target="local", query=(Text | None, None))
    add("data.read", "按目录中的 feed 只读查询本机数据", "feed, rows, count, truncated, issues",
        "feed", target="local", feed=Text, symbol=(Text | None, None), tf=(Text | None, None),
        start=(Time | None, Field(None, alias="from")), to=(Time | None, None),
        limit=(Length, 1000), snapshot=(Text | None, None), contract=(Text | None, None))
    dates = dict(start=(date | None, Field(None, alias="from")), to=(date | None, None))
    public = dict(target="public", result="dataset, symbol, source, retrievedAt, metadata, rows, count")
    add(
        "market.dvol", "Deribit BTC/ETH 波动率指数，按 UTC 开盘时间查询 [from,to)", **public,
        positional="symbol", symbol=Text, tf=(Literal["1m", "1h", "1d"], "1d"),
        start=(Time | None, Field(None, alias="from")), to=(Time | None, None),
    )
    add(
        "market.options", "Deribit 当前期权链（BTC/ETH）或指定完整期权合约的报价", **public,
        positional="symbol", symbol=Text,
    )
    add(
        "market.cot", "CFTC 金融期货分类持仓，传 BTC、ETH 或合约市场代码，按持仓日期 [from,to)", **public,
        positional="symbol", symbol=Text, **dates,
    )
    add(
        "market.finra", "FINRA 美股卖空成交量、空头持仓或场外周报，按统计日期 [from,to)", **public,
        positional="symbol", symbol=Text, dataset=(Literal["volume", "interest", "ats", "otc"], "volume"), **dates,
    )
    add(
        "market.factors", "美国 Fama-French 三因子、五因子或动量，按统计期起始日 [from,to)", **public,
        positional="model", model=Literal["ff3", "ff5", "mom"], tf=(Literal["1d", "1M"], "1d"), **dates,
    )
    add(
        "market.macro",
        "复用 FRED 宏观序列",
        "macro.history response",
        "series",
        target="local",
        series=Text,
        period=(Text, "5y"),
        cache_only=(bool, False),
    )
    add(
        "market.history",
        "按现有跨资产目录查询历史日线",
        "prices.history response",
        "instrument",
        target="local",
        instrument=Text,
        period=(Text, "5y"),
        cache_only=(bool, False),
    )
    add("system.health", "检查本地数据与运行状态", "DataHealth response", target="local")
    add("system.jobs", "现有行情任务状态", "items: Job[] with latest result", target="local")
    add(
        "system.bridge",
        "前台运行，仅连接一个用户选择的图表页面",
        "url, origin, port, token",
        target="local",
        effect="listen",
        origin=(Text, "http://127.0.0.1:4173"),
    )
    add("system.status", "检查本地图表连接（需要 OT_BRIDGE_TOKEN）", "connected, origin, session", target="browser")
    add("system.capabilities", "可用命令及效果", "commands, usage", target="local")
    add(
        "system.schema",
        "查看输入格式、输出、错误和恢复方式",
        "command, input, result, effect, errors, recovery",
        "command",
        target="local",
        command=Text,
    )
    add(
        "screen.run",
        "即时组合筛选，可要求额外指标条件全部或任一满足",
        "items, symbols, counts, issues, snapshotAsOf, possiblyTruncated",
        filters=(MarketScreenerFilters, Field(default_factory=lambda: MarketScreenerFilters(limit=500))),
        conditions=(list[Filter], []),
        mode=(Literal["all", "any"], "all"),
    )
    add(
        "screen.saved",
        "运行已保存的筛选器或读取历史快照",
        "MarketScreenerRunResponse",
        "id",
        id=Id,
        as_of=(Text | None, None),
        target="local",
        effect="submit",
    )
    src = dict(file=(Text | None, None), source=(Text | None, None), inputs=(dict, {}), libraries=(dict[str, str], {}))
    add("pine.check", "用项目 Pine 引擎检查本地代码", "metadata, warnings, engine", "file", target="local", **src)
    add(
        "indicator.compute",
        "用图表 Pine 引擎计算已收盘指标或自定义 plot",
        "symbol, timeframe, plots, metadata, warnings, engine",
        "symbol",
        **span,
        **src,
        limit=(Length, 500),
        kind=(Literal["ema", "sma", "rsi", "highest", "lowest"], "ema"),
        length=(Length, 20),
        cache_only=(bool, False),
    )
    add("indicator.list", "查询可用的本地指标与图表原生指标", "indicators, chart", target="local")
    add(
        "pine.run",
        "提交本地 Pine 策略，可等待完成",
        "PineRun",
        "file",
        **{**span, "start": (Time, Field(alias="from")), "to": Time},
        **src,
        props=(dict, {}),
        name=(Text | None, None),
        wait=(bool, False),
        effect="submit",
        target="local-api",
    )
    add(
        "pine.batch",
        "逐项运行和比较本地 Pine 任务",
        "items: PineRun[], errors, comparison",
        runs=(list[PineInput], Field(min_length=1, max_length=100)),
        wait=(bool, True),
        effect="submit",
        target="local-api",
    )
    add(
        "pine.jobs",
        "列出本地 Pine 任务",
        "PineRunPage",
        target="local-api",
        offset=(int, Field(0, ge=0)),
        limit=(int, Field(20, ge=1, le=100)),
        query=(str, ""),
    )
    add("pine.status", "查询任务进度与结果", "PineRun", "id", target="local-api", id=Id, wait=(bool, False))
    add("pine.cancel", "取消未完成的任务", "PineRun", "id", target="local-api", id=Id, effect="submit")
    add(
        "pine.records",
        "分页查询运行明细",
        "PineRecords",
        "id",
        target="local-api",
        id=Id,
        kind=(Literal["equity", "trades", "open_trades", "orders", "fills", "warnings"], "trades"),
        offset=(int, Field(0, ge=0)),
        limit=(Length, 200),
    )

    def view(key, title, result, pos=None, **args):
        add(key, title, result, pos, target="browser", **args)

    def edit(key, title, result="revision, changes, verified", pos=None, **args):
        view(key, title, result, pos, effect="write", **args)

    cell = dict(cell=(Id | None, None))
    rev = dict(revision=(Text | None, Field(None, description="Use chart.read revision. Required for apply.")))
    view(
        "chart.read",
        "当前布局、图表、指标参数、画线及数据状态",
        "revision, layout, active, cells, layouts, views, status, tools, availableIndicators, canUndo, canRedo",
    )
    view(
        "chart.data",
        "当前图的 K 线和指标值",
        "cell, symbol, tf, bars, indicators, forming, status, nextBefore",
        **cell,
        limit=(Length, 100),
        before=(Time | None, None),
    )
    draw = dict(
        **cell,
        **rev,
        tool=Literal[
            "hline", "hray", "vline", "trendline", "rectangle", "box", "text", "triangle", "arrow", "polyline", "path"
        ],
        anchors=(list[Point], Field(min_length=1, max_length=64)),
        text=(str | None, None),
        style=(dict, {}),
    )
    edit("chart.draw", "添加 Vela 画线，如 hline、trendline、rectangle、text", **draw)
    edit("chart.update", "按 ID 修改画线", id=Id, **draw)
    edit("chart.remove", "移除指定画线", id=Id, **cell, **rev)
    edit("chart.goto", "定位到指定时刻或范围", at=Time, to=(Time | None, None), **cell, **rev)
    edit(
        "chart.layout",
        "复制为独立布局或调整当前分屏",
        name=(Text | None, None),
        cells=(list[Cell], Field(default_factory=list, max_length=16)),
        grid=(Text | None, None),
        **rev,
    )
    edit("chart.switch", "打开已保存的布局", id=Id, **rev)
    for op in ("undo", "redo"):
        edit("chart." + op, "撤销或重做本次连接中的图表操作", **rev)
    edit(
        "indicator.add",
        "添加原生指标或已保存的 Pine 指标",
        kind=(Text, Field(description="chart.read availableIndicators or pine:<script-id>")),
        inputs=(dict, {}),
        **cell,
        **rev,
    )
    edit("indicator.update", "调整指标参数", id=Text, inputs=dict, **cell, **rev)
    edit("indicator.remove", "移除指定指标", id=Text, **cell, **rev)
    view("watchlist.list", "查看图表自选", "items, selected")
    view("pine.list", "查看浏览器脚本目录", "items")
    view("pine.read", "读取指定浏览器脚本", "id, name, version, data", "id", id=Text)
    doc = dict(id=(Id | None, None), version=(Version | None, None), name=Text)
    edit(
        "watchlist.put",
        "新建或按版本合并、替换、移除自选成员",
        "id, name, version, data, verified",
        **doc,
        symbols=Symbols,
        mode=(Literal["replace", "add", "remove"], "replace"),
    )
    edit(
        "pine.save",
        "保存为浏览器脚本，不覆盖编辑器草稿",
        "id, name, version, verified",
        **doc,
        file=(Text | None, None),
        source=(Text | None, None),
    )
    for kind in ["watchlist", "pine"]:
        edit(
            kind + ".restore",
            "按版本恢复已保存的内容",
            "id, name, version, verified",
            id=Id,
            version=Version,
            previous=Version,
        )
        edit(kind + ".delete", "删除指定的个人文档", "id, deleted, verified", id=Id, version=Version)
    view("alert.list", "查看价格与技术警报，含状态和版本", "items")
    view("alert.check", "按品种预检报价和技术条件", "items, warnings", rules=(list[Alert], Field(min_length=1)))
    edit(
        "alert.create",
        "批量创建价格或技术规则，先逐个预检",
        "items, warnings, verified",
        rules=(list[Alert], Field(min_length=1)),
    )
    edit("alert.update", "更新指定警报并重新核验", "items, warnings, verified", id=Id, version=Version, rule=Alert)
    for op in ["pause", "resume", "delete"]:
        edit("alert." + op, "按 ID 和版本批量维护警报", "items, verified", targets=(list[Target], Field(min_length=1)))


class Target(Input):
    id: Id
    version: Version


register()


def output_schema(key):
    """Schema of data on success, excluding previews. Reuse API models where available."""
    from app.contracts import chart_workspace as charts
    from app.contracts.chart_derivatives import ChartDerivatives
    from app.contracts.data_health import DataHealthResponse
    from app.contracts.research import MarketScreenerRunResponse
    from typing import Any

    action = actions[key]
    model = {
        "FundingSettlements": charts.FundingSettlements,
        "ChartDerivatives": ChartDerivatives,
        "PineRun": charts.PineRun,
        "PineRunPage": charts.PineRunPage,
        "PineRecords": charts.PineRecords,
        "MarketScreenerRunResponse": MarketScreenerRunResponse,
        "DataHealth response": DataHealthResponse,
    }.get(action.result)
    if model:
        return model.model_json_schema(mode="serialization")

    # The browser's inner drawing and indicator types depend on the selected
    # Vela study. Expose the stable outer fields without inventing inner values.
    fields = {
        "data.catalog": dict(items=list[dict], issues=list[str]),
        "data.read": dict(feed=str, rows=list[dict], count=int, truncated=bool, issues=list[str]),
        "market.search": dict(items=list[charts.ChartSymbol]),
        "market.quote": dict(items=list[charts.ChartQuote]),
        "market.bars": dict(
            symbol=charts.ChartSymbol, timeframe=str, bars=list[charts.ChartBar], sources=list[str], count=int
        ),
        "market.export": dict(path=str, format=str, rows=int, bytes=int, sha256=str),
        "chart.data": dict(
            cell=str,
            symbol=str,
            tf=str,
            bars=list[dict],
            indicators=list[dict],
            forming=dict | None,
            status=Any,
            nextBefore=int | None,
        ),
        "screen.run": dict(
            items=list[dict],
            symbols=list[str],
            issues=list[dict],
            counts=dict,
            snapshotAsOf=str,
            possiblyTruncated=bool,
        ),
        "pine.batch": dict(items=list[dict], comparison=list[dict], errors=list[dict]),
        "pine.check": dict(metadata=dict, warnings=list, engine=str),
        "indicator.compute": dict(
            symbol=str, timeframe=str, last=dict, bars=int, plots=dict, metadata=dict, warnings=list
        ),
        "indicator.list": dict(indicators=list[str], custom=str, chart=str),
        "system.bridge": dict(url=str, origin=str, token=str, port=int),
        "system.status": dict(connected=bool, origin=str, session=str | None),
        "system.capabilities": dict(commands=list[dict], usage=str),
        "system.schema": dict(command=str, input=dict, output=dict, result=str, effect=str, errors=dict, recovery=str),
        "pine.read": dict(id=str, name=str, version=int, data=dict),
    }.get(key)
    if key == "chart.read" or action.result == "revision, changes, verified":
        fields = dict(revision=str, layout=dict, active=str, cells=list[dict], canUndo=bool, canRedo=bool)
        if key == "chart.read":
            fields.update(views=list[dict], tools=dict, layouts=list[dict], availableIndicators=list[str], status=Any)
        else:
            fields.update(changes=dict, verified=bool)
    elif action.target == "public":
        fields = dict(dataset=str, symbol=str, source=str, retrievedAt=int, metadata=dict, rows=list[dict], count=int)
    elif action.target == "cache":
        fields = dict(
            symbol=str,
            storage=str,
            tf=str,
            to=int,
            rows=int,
            missing=list[list[int]],
            missingRows=int,
            sources=dict[str, int],
            matches=dict[str, int],
            conflicts=dict[str, int],
            conflictExamples=list[dict],
            issues=list[str],
            estimateBytes=int,
            freeBytes=int,
            invalid=list[int],
            complete=bool,
        )
        fields["from"] = int
    elif key.startswith("alert.") or key in {"watchlist.list", "pine.list", "system.jobs"}:
        fields = dict(items=list[dict])
        if action.effect == "write":
            fields.update(verified=bool, warnings=list[str])
    elif key.endswith(".delete"):
        fields = dict(id=str, deleted=bool, verified=bool)
    elif key.endswith((".put", ".restore", ".save")):
        fields = dict(id=str, name=str, version=int, verified=bool)
        if key.startswith("watchlist."):
            fields.update(data=dict)
    if fields is None:
        return {"type": "object", "description": action.result}
    return create_model(key.replace(".", "_") + "_data", **fields).model_json_schema(mode="serialization")
