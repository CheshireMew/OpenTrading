"""Bounded, shared host datasets for Pine financial, economic and company events."""

import asyncio
import hashlib
import json
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
import re
from urllib.error import HTTPError, URLError

from app.domain.market.pine_data import (
    ECONOMIC_FIELDS,
    financial_points,
    economic_points,
    corporate_points,
    earnings_points,
    validate_financial_request,
)
from app.infra.executor import run_external_io
from app.infra.market_data.pine_data import PineDataClient
from app.contracts.chart_workspace import PineExternalData
from app.domain.serialization import StructuredDataError
from config import settings


class ChartPineData:
    def __init__(self, client=None):
        self.client = client or PineDataClient(
            fred_key=settings.FRED_API_KEY,
            user_agent=settings.SEC_USER_AGENT or "OpenTrading research (+https://" + settings.PUBLIC_HOST + ")",
        )
        self.cache, self.requests = OrderedDict(), {}
        self.waiters = {}

    async def load(self, kind, symbol, field, period, start, end):
        if start > end:
            raise ValueError("数据开始时间必须早于结束时间")
        identity = (kind, symbol, field, period, start, end)
        cached = self.cache.get(identity)
        if cached and time.monotonic() - cached[0] < 3600:
            self.cache.move_to_end(identity)
            return cached[1]
        task = self.requests.get(identity)
        if task is None:
            if len(self.requests) >= 32:
                raise RuntimeError("外部数据正在刷新，请稍后重试")

            async def read():
                try:
                    async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                        data = await run_external_io(lambda: self._load(*identity))
                except StructuredDataError as exc:
                    raise RuntimeError("外部数据响应无效，不能用于回测") from exc
                except (HTTPError, URLError, TimeoutError) as exc:
                    raise RuntimeError("外部数据接口暂不可用，请稍后重试") from exc
                except (KeyError, TypeError, OverflowError) as exc:
                    raise RuntimeError("外部数据格式无效，不能用于回测") from exc
                self.cache[identity] = (time.monotonic(), data)
                while len(self.cache) > 32:
                    self.cache.popitem(last=False)
                return data

            task = asyncio.create_task(read())
            self.requests[identity] = task

            def finished(done):
                if self.requests.get(identity) is done:
                    self.requests.pop(identity, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(finished)
        self.waiters[identity] = self.waiters.get(identity, 0) + 1
        try:
            return await asyncio.shield(task)
        finally:
            remaining = self.waiters[identity] - 1
            if remaining:
                self.waiters[identity] = remaining
            else:
                self.waiters.pop(identity, None)
                if not task.done():
                    task.cancel()
                    if self.requests.get(identity) is task:
                        self.requests.pop(identity, None)

    def _load(self, kind, symbol, field, period, start, end):
        currency = ""
        if kind == "financial":
            validate_financial_request(field, period)
            match = re.fullmatch(r"(?:(?:NASDAQ|NYSE|AMEX|NYSEARCA):)?([A-Z][A-Z0-9.-]{0,14})", symbol)
            if not match:
                raise ValueError("SEC 财报仅支持已登记的美国上市公司代码，如 NASDAQ:AAPL")
            raw, url = self.client.company(match[1])
            points, unit = financial_points(raw, field, period)
            if unit not in {"shares", "pure", ""}:
                currency = unit.split("/")[0]
            provider = "SEC"
            source = symbol
            warnings = [
                "财报来自 SEC 原始申报，按披露日的次日 UTC 生效；与 TradingView 的财务期间对齐方式及 FactSet 调整口径不同。"
            ]
        elif kind == "economic":
            mapping = ECONOMIC_FIELDS.get((symbol, field))
            if mapping is None:
                raise ValueError(f"尚未映射经济指标 {symbol}/{field}")
            source, unit = mapping
            first = datetime.fromtimestamp(start / 1000, timezone.utc).date() - timedelta(days=730)
            last = min(datetime.fromtimestamp(end / 1000, timezone.utc).date(), datetime.now(timezone.utc).date())
            raw = self.client.economic(source, first, last)
            points = economic_points(raw)
            provider = "FRED"
            url = "https://fred.stlouisfed.org/series/" + source
            warnings = [
                "经济数据采用 FRED 当时已发布的历史版本；仅有发布日期，因此从次日 UTC 生效。来源与 TradingView 可能不同。"
            ]
        elif kind == "earnings":
            if field not in {"actual", "estimate", "earnings_actual", "earnings_estimate"}:
                raise ValueError("盈利公告仅提供 actual 与 estimate；来源不提供 standardized")
            match = re.fullmatch(r"(?:(?:NASDAQ|NYSE|AMEX|NYSEARCA):)?([A-Z][A-Z0-9.-]{0,14})", symbol)
            if not match:
                raise ValueError("盈利公告仅支持美国股票公司代码，如 NASDAQ:AAPL")
            source = match[1].replace(".", "-")
            first = datetime.fromtimestamp(start / 1000, timezone.utc).date()
            raw, url = self.client.earnings(source, first)
            points = earnings_points(raw, field)
            provider = "Yahoo Finance"
            currency = raw["currency"]
            unit = currency + "/share"
            warnings = [
                "盈利公告采用 Yahoo 的实际 EPS 和一致预期；来源不能核实精确发布时间，从公告日的次日本地零点生效，不等同于 FactSet 标准化 EPS。"
            ]
        else:
            match = re.fullmatch(r"(?:(?:NASDAQ|NYSE|AMEX|NYSEARCA):)?([A-Z][A-Z0-9.-]{0,14})", symbol)
            if not match:
                raise ValueError("公司行动仅支持美国股票／ETF 代码，如 NASDAQ:AAPL")
            ticker = match[1].replace(".", "-")
            if kind == "dividends" and field not in {"gross", "dividends_gross"}:
                raise ValueError("分红来源仅提供 gross，不能推算 net")
            if kind == "splits" and field not in {"numerator", "denominator", "splits_numerator", "splits_denominator"}:
                raise ValueError("拆股字段应为 numerator 或 denominator")
            raw, url = self.client.corporate(ticker, min(end, int(time.time() * 1000)))
            points, currency = corporate_points(raw, kind, field)
            provider = "Yahoo Finance"
            source = ticker
            unit = currency if kind == "dividends" else "ratio"
            warnings = ["公司行动沿用 Yahoo Finance 的历史分红／拆股口径；分红仅含税前金额，不推算税后净额。"]
        before = [row for row in points if row["time"] < start]
        selected = before[-1:] + [row for row in points if start <= row["time"] <= end]
        digest = hashlib.sha256(json.dumps(raw, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        return PineExternalData(
            kind=kind,
            symbol=symbol,
            field=field,
            period=period,
            points=selected,
            currency=currency,
            unit=unit,
            sources=[{"provider": provider, "symbol": source, "url": url, "snapshot_hash": digest}],
            warnings=warnings,
        )

    async def close(self):
        for task in self.requests.values():
            task.cancel()
        await asyncio.gather(*self.requests.values(), return_exceptions=True)
