"""Read AKShare's public Sina futures source with fresh-connection retries."""
from __future__ import annotations

from datetime import datetime
import re

from app.infra.market_data.http import HttpPolicy, HttpxJsonTransport
from app.infra.structured_data import JsonBudget, loads_json


class SinaFuturesHistoryClient:
    def __init__(self, transport=None):
        self.transport = transport or HttpxJsonTransport(HttpPolicy(
            timeout_seconds=5, attempts=2, retry_delay_seconds=.25,
            max_response_bytes=4 * 1024 * 1024,
        ), allow_compression=True)

    def history(self, symbol):
        now = datetime.now()
        day = f"{now.year}_{now.month}_{now.day}"
        url = (f"https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_S{day}=/"
               "GlobalFuturesService.getGlobalFuturesDailyKLine")
        body = self.transport.get_bytes(url, {"symbol": symbol, "_": day, "source": "web"},
            {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"})
        text = body.decode("utf-8-sig").lstrip()
        # Sina prefixes its JSONP with a JavaScript block comment. Strip only
        # comments; never execute the response as JavaScript.
        while text.startswith("/*"):
            end = text.find("*/", 2)
            if end < 0:
                raise ValueError("新浪海外期货响应格式无效")
            text = text[end + 2:].lstrip()
        match = re.fullmatch(rf"\s*var\s+_S{re.escape(day)}\s*=\s*\((\[.*\])\)\s*;?\s*",
                             text, flags=re.DOTALL)
        if match is None:
            raise ValueError("新浪海外期货响应格式无效")
        rows = loads_json(match[1], source="Sina foreign futures",
            budget=JsonBudget(max_bytes=4 * 1024 * 1024, max_nodes=300_000))
        if not isinstance(rows, list) or not rows or any(not isinstance(row, dict) for row in rows):
            raise ValueError(f"新浪海外期货没有返回 {symbol} 的历史行情")
        if any(not {"date", "open", "high", "low", "close"}.issubset(row) for row in rows):
            raise ValueError("新浪海外期货响应缺少日线价格字段")
        return rows
