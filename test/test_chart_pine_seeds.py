import pytest
import httpx
from fastapi import FastAPI
from types import SimpleNamespace
from app.routers.chart_workspace import router, services
from app.public_site import public_route
from config import settings
from app.domain.serialization import StructuredDataError
from app.domain.market.pine_seeds import seed_bars, seed_metadata
from app.services.chart_pine_seeds import ChartPineSeeds


def test_seeds_validates_metadata_dates_and_ohlcv_without_filling_missing_days():
    info = {"symbol": ["SCORE"], "description": ["Score"], "pricescale": 10, "currency": ""}
    assert seed_metadata(info, "SCORE")["mintick"] == 0.1
    bars = seed_bars(b"20260101T,1,2,0,1,0\n20260103T,3,3,3,3,0\n", 1767657600000)
    assert len(bars) == 2 and bars[1]["time"] - bars[0]["time"] == 2 * 86400000
    with pytest.raises(RuntimeError, match="不能重复"):
        seed_bars(b"20260101T,1,1,1,1,0\n20260101T,1,1,1,1,0", 1767657600000)
    with pytest.raises(RuntimeError, match="OHLCV"):
        seed_bars(b"20260101T,1,0,0,1,0", 1767657600000)
    with pytest.raises(RuntimeError, match="pricescale"):
        seed_metadata({**info, "pricescale": 2}, "SCORE")


@pytest.mark.asyncio
async def test_seeds_keeps_source_hashes_and_omits_unclosed_dates():
    class Client:
        calls = 0

        def fetch(self, *args):
            self.calls += 1
            return (
                {"symbol": ["SCORE"], "description": ["Score"], "pricescale": 1},
                b"20260101T,1,1,1,1,0\n20260102T,2,2,2,2,0",
                "https://fixture/info",
                "https://fixture/csv",
            )

    client = Client()
    service = ChartPineSeeds(client)
    result = await service.load("seed_test_metrics", "SCORE", 1767312000000)
    assert len(result.bars) == 1 and result.bars[0].close == 1
    assert result.metadata["currency"] == "" and len(result.sources[1].snapshot_hash) == 64
    assert await service.load("seed_test_metrics", "SCORE", 1767312000000) == result and client.calls == 1

    def malformed(*args):
        raise StructuredDataError("invalid.json", "fixture", "malformed")

    client.fetch = malformed
    with pytest.raises(RuntimeError, match="响应无效"):
        await service.load("seed_test_metrics", "OTHER", 1767312000000)
    await service.close()


@pytest.mark.asyncio
async def test_seeds_public_route_uses_the_same_validated_snapshot_contract():
    class Client:
        def fetch(self, *args):
            return (
                {"symbol": ["SCORE"], "description": ["Score"], "pricescale": 1},
                b"20260101T,1,1,1,1,0",
                "https://fixture/info",
                "https://fixture/csv",
            )

    seeds = ChartPineSeeds(Client())
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(market=SimpleNamespace(seeds=seeds))
    route = next(route for route in router.routes if getattr(route, "name", "") == "chart_pine_seeds")
    assert public_route(route)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get(
            "/chart-workspace/pine-seeds",
            params={"source": "seed_test_metrics", "symbol": "SCORE", "end": 1767312000000},
        )
        assert response.status_code == 200 and response.json()["bars"][0]["close"] == 1
        response = await client.get(
            "/chart-workspace/pine-seeds", params={"source": "../private", "symbol": "SCORE", "end": 1767312000000}
        )
        assert response.status_code == 422
    await seeds.close()


def test_public_site_never_uses_private_github_credentials(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    monkeypatch.setattr(settings, "PINE_SEEDS_GITHUB_TOKEN", "fixture-private-token")
    assert not ChartPineSeeds().client.headers
