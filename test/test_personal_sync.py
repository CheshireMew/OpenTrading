import base64
import hashlib
from types import SimpleNamespace
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.domain.personal_sync import (
    PersonalSyncBlob,
    PersonalSyncCommit,
    PersonalSyncConflict,
    PersonalSyncLimit,
    PersonalSyncNotFound,
)
from app.infra.persistence.personal_sync_repository import PersonalSyncRepository
from app.routers.chart_workspace import router, services
from app.public_site import PublicRequestMiddleware, public_route

VAULT = "a" * 32
TOKEN = "b" * 43


def cipher(value=1, size=40):
    raw = bytes([value]) * size
    return hashlib.sha256(raw).hexdigest(), base64.urlsafe_b64encode(raw).decode().rstrip("=")


def test_snapshot_commit_requires_complete_chunks_is_atomic_durable_and_idempotent(tmp_path):
    repo = PersonalSyncRepository(tmp_path)
    assert repo.create(VAULT, TOKEN).revision == 0
    key, data = cipher()
    _, manifest = cipher(2)
    write = PersonalSyncCommit(expectedRevision=0, manifest=manifest, blobs=[key])
    with pytest.raises(ValueError, match="尚未全部"):
        repo.commit(VAULT, TOKEN, write)
    assert repo.state(VAULT, TOKEN).revision == 0
    repo.put_blob(VAULT, TOKEN, key, data)
    repo.put_blob(VAULT, TOKEN, key, data)
    saved = repo.commit(VAULT, TOKEN, write)
    assert saved.revision == 1 and saved.manifest == manifest and saved.bytesUsed == 80
    repo = PersonalSyncRepository(tmp_path)
    assert repo.state(VAULT, TOKEN) == saved and repo.get_blob(VAULT, TOKEN, key) == data
    assert repo.commit(VAULT, TOKEN, write) == saved
    _, other = cipher(3)
    with pytest.raises(PersonalSyncConflict):
        repo.commit(VAULT, TOKEN, write.model_copy(update={"manifest": other}))
    assert repo.state(VAULT, TOKEN) == saved


def test_chunk_identity_credentials_and_vault_boundaries_are_enforced(tmp_path):
    repo = PersonalSyncRepository(tmp_path)
    repo.create(VAULT, TOKEN)
    key, data = cipher()
    with pytest.raises(ValueError, match="校验"):
        repo.put_blob(VAULT, TOKEN, "0" * 64, data)
    repo.put_blob(VAULT, TOKEN, key, data)
    with pytest.raises(PersonalSyncNotFound):
        repo.create(VAULT, "wrong")
    with pytest.raises(PersonalSyncNotFound):
        repo.state(VAULT, "wrong")
    with pytest.raises(PersonalSyncNotFound):
        repo.get_blob(VAULT, "wrong", key)
    repo.create("c" * 32, "d" * 43)
    with pytest.raises(PersonalSyncNotFound):
        repo.get_blob("c" * 32, "d" * 43, key)
    with pytest.raises(ValueError):
        PersonalSyncBlob(data="bad")
    with pytest.raises(ValueError):
        PersonalSyncCommit(expectedRevision=0, manifest=data, blobs=[key, key])
    with repo.connect() as db:
        assert db.execute("SELECT token_hash FROM sync_vaults WHERE id=?", (VAULT,)).fetchone()[0] != TOKEN


def test_full_or_oversized_upload_never_replaces_the_committed_snapshot(tmp_path):
    repo = PersonalSyncRepository(tmp_path, max_vault_bytes=100, max_total_bytes=1000, max_vaults=1)
    repo.create(VAULT, TOKEN)
    key, data = cipher(size=48)
    _, manifest = cipher(2, size=28)
    repo.put_blob(VAULT, TOKEN, key, data)
    saved = repo.commit(VAULT, TOKEN, PersonalSyncCommit(expectedRevision=0, manifest=manifest, blobs=[key]))
    second, value = cipher(3, size=60)
    repo.put_blob(VAULT, TOKEN, second, value)
    with pytest.raises(PersonalSyncLimit):
        repo.commit(VAULT, TOKEN, PersonalSyncCommit(expectedRevision=1, manifest=manifest, blobs=[key, second]))
    assert repo.state(VAULT, TOKEN) == saved
    third, value = cipher(4, size=180)
    with pytest.raises(PersonalSyncLimit):
        repo.put_blob(VAULT, TOKEN, third, value)
    with pytest.raises(PersonalSyncLimit):
        repo.create("c" * 32, "d" * 43)
    with pytest.raises(PersonalSyncNotFound):
        repo.get_blob(VAULT, TOKEN, third)


def test_garbage_collection_keeps_current_and_inflight_chunks_and_remove_checks_revision(tmp_path, monkeypatch):
    import app.infra.persistence.personal_sync_repository as module

    clock = [1000.0]
    monkeypatch.setattr(module.time, "time", lambda: clock[0])
    repo = PersonalSyncRepository(tmp_path)
    repo.create(VAULT, TOKEN)
    old, data = cipher()
    repo.put_blob(VAULT, TOKEN, old, data)
    _, manifest = cipher(2)
    repo.commit(VAULT, TOKEN, PersonalSyncCommit(expectedRevision=0, manifest=manifest, blobs=[old]))
    clock[0] += 2 * 86400
    fresh, data = cipher(3)
    repo.put_blob(VAULT, TOKEN, fresh, data)
    _, next_manifest = cipher(4)
    repo.commit(VAULT, TOKEN, PersonalSyncCommit(expectedRevision=1, manifest=next_manifest, blobs=[fresh]))
    assert repo.get_blob(VAULT, TOKEN, old)
    clock[0] += 86401
    orphan, data = cipher(5)
    repo.put_blob(VAULT, TOKEN, orphan, data)
    with pytest.raises(PersonalSyncNotFound):
        repo.get_blob(VAULT, TOKEN, old)
    assert repo.get_blob(VAULT, TOKEN, fresh)
    with pytest.raises(PersonalSyncConflict):
        repo.remove(VAULT, TOKEN, 1)
    repo.remove(VAULT, TOKEN, 2)
    with pytest.raises(PersonalSyncNotFound):
        repo.state(VAULT, TOKEN)
    with repo.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM sync_blobs").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM sync_references").fetchone()[0] == 0


def test_sync_http_roundtrip_scopes_data_and_keeps_private_routes_private(tmp_path):
    repo = PersonalSyncRepository(tmp_path)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(sync=repo)
    path = "/chart-workspace/sync/vaults/" + VAULT
    headers = {"Authorization": "Bearer " + TOKEN}
    with TestClient(app) as client:
        assert client.post(path).status_code == 401
        assert client.get("/chart-workspace/sync/limits").json()["maxVaultBytes"] == 256 * 1024 * 1024
        assert client.post(path, headers=headers).status_code == 200
        key, data = cipher()
        assert client.put(path + "/blobs/" + key, headers=headers, json={"data": data}).status_code == 204
        result = client.get(path + "/blobs/" + key, headers=headers)
        assert result.json()["data"] == data and result.headers["Cache-Control"] == "no-store"
        _, manifest = cipher(2)
        result = client.put(path, headers=headers, json={"expectedRevision": 0, "manifest": manifest, "blobs": [key]})
        assert result.status_code == 200 and result.json()["revision"] == 1
        assert client.get(path, headers={"Authorization": "Bearer " + "c" * 43}).status_code == 404
        assert client.get(path, headers=headers).headers["Cache-Control"] == "no-store"
        assert client.delete(path, headers=headers, params={"expectedRevision": 0}).status_code == 409
        assert client.delete(path, headers=headers, params={"expectedRevision": 1}).status_code == 204
    for route in router.routes:
        if route.name.startswith("chart_sync_"):
            assert public_route(route)
        if route.name in {"chart_documents", "chart_document", "chart_save_document"}:
            assert not public_route(route)


@pytest.mark.asyncio
async def test_public_sync_body_budget_is_limited_to_its_write_paths():
    async def probe(method, path, length):
        called = []
        messages = []

        async def endpoint(scope, receive, send):
            called.append(len((await receive())["body"]))
            await send({"type": "http.response.start", "status": 204, "headers": []})

        async def receive():
            return {"type": "http.request", "body": b"x" * length, "more_body": False}

        async def send(value):
            messages.append(value)

        await PublicRequestMiddleware(endpoint)(
            {"type": "http", "method": method, "path": path, "headers": []}, receive, send
        )
        return called, messages[0]["status"]

    path = "/api/v1/chart-workspace/sync/vaults/" + VAULT
    assert await probe("PUT", path, 100000) == ([100000], 204)
    assert await probe("PUT", path + "/blobs/" + "f" * 64, 100000) == ([100000], 204)
    assert await probe("POST", path, 100000) == ([], 413)
    assert await probe("PUT", path, 8 * 1024 * 1024 + 1) == ([], 413)
    assert await probe("PUT", "/api/v1/unrelated", 100000) == ([], 413)
