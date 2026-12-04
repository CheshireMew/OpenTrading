"""Native bounded Yahoo chart/search transport. No news or corporate-event feed."""

import threading
import time
from urllib.parse import quote
import httpx
from app.infra.market_data.exchange import MarketDataError
from app.infra.structured_data import JsonBudget, loads_json
from app.infra.executor import check_external_cancellation


class EquityChartClient:
    def __init__(self, transport=None):
        self._transport = transport
        self._client = None
        self._lock = threading.Lock()
        self.timeout = 15

    def _get(self, path, params):
        with self._lock:
            if self._client is None:
                self._client = httpx.Client(
                    timeout=self.timeout,
                    headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
                    limits=httpx.Limits(max_connections=4, max_keepalive_connections=3),
                    transport=self._transport,
                )
            client = self._client
        error = None
        deadline = time.monotonic() + 2 * self.timeout
        for host in ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]:
            check_external_cancellation()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                with client.stream(
                    "GET", "https://" + host + path, params=params, timeout=min(self.timeout, remaining)
                ) as response:
                    response.raise_for_status()
                    body = bytearray()
                    for chunk in response.iter_bytes():
                        check_external_cancellation()
                        if time.monotonic() >= deadline:
                            raise MarketDataError("行情来源查询超时，请稍后重试")
                        body.extend(chunk)
                        if len(body) > 4 * 1024**2:
                            raise MarketDataError("股票行情响应超出大小限制")
                check_external_cancellation()
                return loads_json(body, source=host + path, budget=JsonBudget(max_bytes=4 * 1024**2, max_nodes=500000))
            except (httpx.HTTPError, ValueError, MarketDataError) as exc:
                error = exc
        raise MarketDataError("股票行情来源暂不可用，请稍后重试") from error

    def chart(self, ticker, interval="1d", start=None, end=None):
        params = {"interval": interval, "includePrePost": "false"}
        if start is None:
            params["range"] = "5d"
        else:
            params.update(period1=str(start // 1000), period2=str(end // 1000 + 1))
        payload = self._get("/v8/finance/chart/" + quote(ticker, safe=""), params)
        chart = payload.get("chart", {}) if isinstance(payload, dict) else {}
        rows = chart.get("result")
        if chart.get("error") or not isinstance(rows, list) or len(rows) != 1:
            raise ValueError("股票代码不可用或该区间没有来源行情")
        if rows[0].get("meta", {}).get("symbol") != ticker:
            raise MarketDataError("股票行情返回了不同的品种")
        return rows[0]

    def search(self, query):
        payload = self._get(
            "/v1/finance/search",
            {"q": query, "quotesCount": "20", "newsCount": "0", "listsCount": "0", "enableFuzzyQuery": "false"},
        )
        if not isinstance(payload, dict) or not isinstance(payload.get("quotes"), list):
            raise MarketDataError("股票目录来源返回格式无效")
        return payload["quotes"]

    def close(self):
        with self._lock:
            if self._client is not None:
                self._client.close()
                self._client = None
