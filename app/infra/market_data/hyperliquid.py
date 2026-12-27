"""Public Hyperliquid market data. No account, trading or storage endpoints."""
from __future__ import annotations

import httpx

from app.infra.market_data.exchange import MarketDataError


class HyperliquidClient:
    def __init__(self, transport=None):
        self._client = httpx.AsyncClient(transport=transport, timeout=10)

    async def info(self, kind, **params):
        try:
            response = await self._client.post(
                "https://api.hyperliquid.xyz/info", json={"type": kind, **params}
            )
            response.raise_for_status()
            return response.json()
        except httpx.TimeoutException as exc:
            raise TimeoutError("Hyperliquid 行情查询超时") from exc
        except httpx.HTTPError as exc:
            raise MarketDataError("Hyperliquid 行情暂时不可用，请稍后重试") from exc
        except ValueError as exc:
            raise MarketDataError("Hyperliquid 行情返回内容无效") from exc

    async def aclose(self):
        await self._client.aclose()
