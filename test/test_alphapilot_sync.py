from __future__ import annotations

import asyncio
import hashlib
import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from app import lifecycle
from app.infra.market_data import alphapilot
from app.main import create_app
from config import settings
from scripts import sync_alphapilot as sync


def _parquet(value):
    data = io.BytesIO()
    pq.write_table(pa.table({"close": [value]}), data)
    return data.getvalue()


def test_catalog_sync_handles_corrections_new_partitions_and_interruption(tmp_path, monkeypatch):
    monkeypatch.setattr(sync, "time", SimpleNamespace(sleep=lambda _: None))
    index = {"series": {"kline/1h/us": {"periods": ["2025-01"]}, "kline/1d/xyz": {"periods": []}},
             "tables": {"profile/us": {"periods": []}, "financials/us": {"periods": ["2024"]}}}
    first, second = _parquet(1), _parquet(2)
    bars = "kline/1h/us/2025-01.parquet"
    table = "profile/us.parquet"
    data = {bars: first, table: first, "financials/us/2024.parquet": first}
    transfers = []
    broken = set()

    def serve(request):
        path = request.url.path.lstrip("/")
        if path == "index.json":
            return httpx.Response(200, json=index)
        body = data[path]
        etag = '"' + hashlib.md5(body, usedforsecurity=False).hexdigest() + '"'
        if request.headers.get("if-none-match") == etag:
            return httpx.Response(304)
        transfers.append(path)
        return httpx.Response(200, headers={"ETag": etag}, content=body[:-1] if path in broken else body)

    with httpx.Client(base_url=sync.BASE_URL, transport=httpx.MockTransport(serve)) as client:
        result = sync.mirror(client, tmp_path, 0)
        assert result["total"] == result["downloaded"] == 3 and not result["errors"]
        transfers.clear()
        # An interrupted checkpoint must not result in another full download.
        (tmp_path / "sync.json").write_bytes(b"{")
        assert sync.mirror(client, tmp_path, 0)["downloaded"] == 0
        assert not transfers
        data[bars] = second
        broken.add(bars)
        index["series"]["kline/1h/us"]["periods"].append("2025-02")
        data["kline/1h/us/2025-02.parquet"] = second
        failed = sync.mirror(client, tmp_path, 0)
        assert list(failed["errors"]) == [bars]
        assert (tmp_path / bars).read_bytes() == first
        assert sync.catalog_files(json.loads((tmp_path / "index.json").read_bytes())) == sorted(set(data) - {"kline/1h/us/2025-02.parquet"})
        broken.clear()
        transfers.clear()
        (tmp_path / table).write_bytes(b"broken")
        result = sync.mirror(client, tmp_path, 0)
        assert sorted(transfers) == sorted([bars, table])
        assert not result["errors"] and result["downloaded"] == 2
        assert (tmp_path / bars).read_bytes() == second and (tmp_path / table).read_bytes() == first
        assert not list(tmp_path.rglob("*.part"))


@pytest.mark.asyncio
async def test_local_open_reuses_startup_sync_and_can_trigger_again(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_SITE", False)
    monkeypatch.setattr(settings, "ALPHAPILOT_SYNC_ON_OPEN", True)
    runtime = SimpleNamespace(start=AsyncMock(), shutdown=AsyncMock())
    monkeypatch.setattr(lifecycle, "build_app_runtime_services", lambda _: runtime)
    monkeypatch.setattr(lifecycle, "_init_db_async", AsyncMock())
    started = asyncio.Event()
    release = asyncio.Event()

    async def run(self):
        started.set()
        await release.wait()

    monkeypatch.setattr(alphapilot.AlphaPilotSync, "_run", run)
    app = create_app(role="api")
    async with lifecycle.lifespan(app):
        await asyncio.wait_for(started.wait(), timeout=1)
        first = app.state.alphapilot_sync.task
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            path = "/api/v1/data-health/alphapilot/sync"
            assert (await client.post(path)).json() == {"status": "running"}
            assert app.state.alphapilot_sync.task is first
            release.set()
            await first
            release.clear()
            assert (await client.post(path)).json() == {"status": "started"}
            assert (await client.post(path, headers={"Origin": "https://example.org"})).status_code == 403
    assert app.state.alphapilot_sync.task.cancelled()


def test_sync_disabled_on_public_site_and_other_installations(monkeypatch):
    owner = alphapilot.AlphaPilotSync()
    monkeypatch.setattr(settings, "ALPHAPILOT_SYNC_ON_OPEN", False)
    assert owner.start() == "disabled"
    monkeypatch.setattr(settings, "ALPHAPILOT_SYNC_ON_OPEN", True)
    monkeypatch.setattr(settings, "PUBLIC_SITE", True)
    assert owner.start() == "disabled"
    assert owner.task is None


@pytest.mark.asyncio
async def test_worker_stops_on_close(monkeypatch):
    monkeypatch.setattr(settings, "ALPHAPILOT_SYNC_ON_OPEN", True)
    monkeypatch.setattr(settings, "PUBLIC_SITE", False)
    process, job = Mock(), Mock()
    process.poll.return_value = None
    spawn = Mock(return_value=(process, job))
    monkeypatch.setattr(alphapilot, "start_worker", spawn)
    owner = alphapilot.AlphaPilotSync()
    assert owner.start() == "started"
    await asyncio.sleep(0)
    await owner.close()
    spawn.assert_called_once()
    job.close.assert_called_once()
    process.wait.assert_called_once()


def test_status_never_starts_a_sync(tmp_path, monkeypatch, capsys):
    from scripts import sync_alphapilot as script

    monkeypatch.setattr(script.settings, "RUNTIME_ROOT_DIR", tmp_path)
    monkeypatch.setattr(script, "lock", Mock(side_effect=AssertionError("write attempted")))
    monkeypatch.setattr(script.httpx, "Client", Mock(side_effect=AssertionError("network attempted")))
    root = tmp_path / "alphapilot"
    assert script.main(["--status"]) == 0
    assert json.loads(capsys.readouterr().out) == {"status": "missing"}
    assert not root.exists()
    root.mkdir()
    (root / "sync.json").write_text('{"checked":42,"finished":"today","errors":{"one":"failed"}}')
    assert script.main(["--status"]) == 0
    state = json.loads(capsys.readouterr().out)
    assert (state["status"], state["checked"], state["failed"]) == ("finished", 42, 1)
    with pytest.raises(SystemExit, match="2"):
        script.main(["--managed", "--status"])
