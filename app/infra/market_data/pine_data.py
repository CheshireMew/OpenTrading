"""Read-only SEC facts and FRED vintages; no TradingView private endpoints."""

from app.infra.market_data.http import HttpPolicy, HttpxJsonTransport
from app.infra.market_data.fred_client import FredObservationClient
from app.infra.structured_data import JsonBudget, loads_json
from collections import OrderedDict
import json
import threading
import time
import math
from urllib.parse import quote


_sec_lock = threading.Lock()
_sec_next = 0.0


class NoCompanyFilings(ValueError):
    """There is no company entry for this code in the SEC directory."""


def _wait_for_sec():
    """Share the EDGAR request budget across Pine and the stock screener."""
    global _sec_next
    with _sec_lock:
        delay = _sec_next - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        _sec_next = time.monotonic() + 0.2


class PineDataClient:
    def __init__(self, *, fred_key="", user_agent="", transport=None):
        self.transport = transport or HttpxJsonTransport()
        self.sec = transport or HttpxJsonTransport(
            HttpPolicy(timeout_seconds=12, attempts=1), allow_compression=True
        )
        self.fred = FredObservationClient(fred_key, self.transport)
        self.headers = {"User-Agent": user_agent} if user_agent else {}
        self._tickers = None
        self._tickers_at = 0.0
        self._facts = OrderedDict()
        self._lock = threading.Lock()

    def company(self, ticker):
        # Several financial fields for one strategy share the same large filing
        # response. Bound both company count and serialized bytes.
        with self._lock:
            return self._company(ticker)

    def _company(self, ticker):
        if self._tickers is None or time.monotonic() - self._tickers_at >= 86400:
            _wait_for_sec()
            payload = self.sec.get_json("https://www.sec.gov/files/company_tickers.json", {}, self.headers)
            if not isinstance(payload, dict):
                raise RuntimeError("SEC 股票代码表格式无效")
            self._tickers = {str(row["ticker"]).upper(): int(row["cik_str"]) for row in payload.values()}
            self._tickers_at = time.monotonic()
        cik = self._tickers.get(ticker) or self._tickers.get(ticker.replace(".", "-"))
        if cik is None:
            raise NoCompanyFilings(f"SEC 没有 {ticker} 的上市公司财报")
        url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json"
        cached = self._facts.get(cik)
        if cached and time.monotonic() - cached[0] < 3600:
            self._facts.move_to_end(cik)
            return cached[1], url
        # CompanyFacts contains decades of disclosures. A normal issuer already
        # exceeds the generic 200k-node JSON budget; keep a bounded issuer-sized
        # budget without changing the limits of unrelated market endpoints.
        budget = JsonBudget(max_bytes=16 * 1024**2, max_nodes=1_500_000)
        _wait_for_sec()
        payload = loads_json(
            self.sec.get_bytes(url, {}, self.headers, max_response_bytes=budget.max_bytes),
            source=url,
            budget=budget,
        )
        if not isinstance(payload, dict) or not isinstance(payload.get("facts"), dict):
            raise RuntimeError("SEC 财报格式无效")
        if payload.get("cik") is not None and int(payload["cik"]) != cik:
            raise RuntimeError("SEC 财报公司代码不匹配")
        size = len(json.dumps(payload, separators=(",", ":")).encode())
        if size <= 8 * 1024**2:
            self._facts[cik] = (time.monotonic(), payload, size)
            self._facts.move_to_end(cik)
            while len(self._facts) > 2 or sum(item[2] for item in self._facts.values()) > 8 * 1024**2:
                self._facts.popitem(last=False)
        return payload, url

    def economic(self, series, start, end):
        if not self.fred.api_key:
            raise RuntimeError("Pine 经济数据需要在本机配置 FRED_API_KEY，以读取当时已发布的历史版本")
        return self.fred.fetch_all_vintages(series, start, end)

    def corporate(self, ticker, end):
        # Monthly prices keep the response small; Yahoo still returns each
        # corporate action at its actual ex-date/session timestamp.
        url = "https://query1.finance.yahoo.com/v8/finance/chart/" + quote(ticker, safe="")
        payload = self.transport.get_json(
            url,
            {"interval": "1mo", "period1": "0", "period2": str(end // 1000 + 1), "events": "div,splits"},
            {"User-Agent": "Mozilla/5.0"},
        )
        results = payload.get("chart", {}).get("result") if isinstance(payload, dict) else None
        if not results or len(results) != 1:
            raise ValueError(f"没有 {ticker} 的公司行动数据")
        meta = results[0].get("meta", {})
        if meta.get("symbol") != ticker or meta.get("instrumentType") not in {"EQUITY", "ETF"}:
            raise ValueError(f"返回的公司行动数据不属于股票／ETF {ticker}")
        return payload, url

    def earnings(self, ticker, start):
        key = ("earnings", ticker, start)
        with self._lock:
            cached = self._facts.get(key)
            if cached and time.monotonic() - cached[0] < 3600:
                return cached[1], cached[3]
            payload, url = self._earnings(ticker, start)
            size = len(json.dumps(payload, separators=(",", ":")).encode())
            self._facts[key] = (time.monotonic(), payload, size, url)
            self._facts.move_to_end(key)
            while len(self._facts) > 2 or sum(item[2] for item in self._facts.values()) > 8 * 1024**2:
                self._facts.popitem(last=False)
            return payload, url

    def _earnings(self, ticker, start):
        from app.infra.market_data.sdk_process import sdk_request

        return tuple(sdk_request("earnings", {"ticker": ticker, "start": start.isoformat()}))

    def _earnings_direct(self, ticker, start):
        import yfinance as yf

        def read(call):
            try:
                return call()
            except Exception as exc:
                raise RuntimeError("Yahoo 盈利公告接口暂不可用，请稍后重试") from exc

        metadata = read(lambda: yf.Ticker(ticker).get_info())
        if not metadata or metadata.get("symbol") != ticker:
            raise RuntimeError("盈利公告品种元数据暂不可用")
        if metadata.get("quoteType") != "EQUITY":
            raise ValueError("盈利公告只支持股票公司")
        if (
            metadata.get("financialCurrency") != "USD"
            or metadata.get("currency") != "USD"
            or metadata.get("country") != "United States"
        ):
            raise ValueError("盈利公告来源仅核实了美国本土、以美元报告和报价的公司；不猜测 ADR 换算或其它报告币种")
        observations = {}
        offset = 0
        for _ in range(20):
            # yfinance caches only by limit, so each offset uses a fresh ticker.
            frame = read(lambda: yf.Ticker(ticker).get_earnings_dates(limit=100, offset=offset))
            if frame is None or frame.empty:
                raise RuntimeError("盈利公告来源缺少覆盖查询开始前的历史，不能用较短区间代替")
            previous = len(observations)
            for stamp, row in frame.iterrows():
                if stamp.tzinfo is None:
                    raise RuntimeError("盈利公告缺少源时区")
                try:
                    actual = float(row["Reported EPS"])
                    estimate = float(row["EPS Estimate"])
                except (ValueError, TypeError) as exc:
                    raise RuntimeError("盈利公告 EPS 格式无效") from exc
                if not math.isfinite(actual):
                    continue
                values = {
                    "date": stamp.isoformat(),
                    "timezone": str(stamp.tzinfo),
                    "actual": actual,
                    "estimate": estimate if math.isfinite(estimate) else None,
                }
                old = observations.get(stamp.isoformat())
                if old and old != values:
                    raise RuntimeError("盈利公告分页包含互相冲突的数值")
                observations[stamp.isoformat()] = values
            if len(observations) == previous:
                raise RuntimeError("盈利公告分页没有取得更早的已报告数据")
            if min(value[:10] for value in observations) < start.isoformat():
                return {
                    "currency": "USD",
                    "observations": sorted(observations.values(), key=lambda row: row["date"]),
                }, "https://finance.yahoo.com/calendar/earnings?symbol=" + quote(ticker, safe="")
            if len(frame) < 100:
                raise RuntimeError("盈利公告历史不足，不能覆盖查询开始前的数据")
            offset += len(frame)
        raise RuntimeError("盈利公告超过 2000 条历史记录，请缩小查询日期范围")
