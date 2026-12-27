import asyncio
import pytest

from app.services.periodic_task import PeriodicTask


@pytest.mark.asyncio
async def test_monitor_health_detects_a_stalled_cycle_without_failing_liveness(monkeypatch):
    from types import SimpleNamespace
    from app.lifecycle import build_health_payload
    from app.services import periodic_task

    now = 0
    monkeypatch.setattr(periodic_task, "time", SimpleNamespace(monotonic=lambda: now, time=lambda: now))
    started = asyncio.Event()

    async def action():
        started.set()
        await asyncio.Event().wait()

    task = PeriodicTask("alert-test", action, lambda: 1.0)
    runtime = SimpleNamespace(infra=SimpleNamespace(runtime_status=None),
                              monitor_health=lambda: {"prices": task.health()})
    app = SimpleNamespace(state=SimpleNamespace(runtime_services=runtime))
    await task.start()
    try:
        await started.wait()
        assert task.health()["status"] == "starting"
        now = 31
        payload, status = build_health_payload(app)
        assert status == 503 and payload["components"]["monitors"]["prices"]["status"] == "overdue"
        assert build_health_payload(app, include_background=False)[1] == 200
    finally:
        await task.shutdown()
    assert task.health()["status"] == "stopped"


@pytest.mark.asyncio
async def test_periodic_start_is_idempotent_and_shutdown_cancels_inflight_work():
    entered, cancelled = asyncio.Event(), asyncio.Event()
    calls = 0

    async def action():
        nonlocal calls
        calls += 1
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    task = PeriodicTask("test", action, lambda: 10)
    await task.start()
    await task.start()
    await asyncio.wait_for(entered.wait(), 1)
    await task.shutdown()
    await task.shutdown()
    assert cancelled.is_set() and calls == 1


@pytest.mark.asyncio
async def test_failed_cycle_retries_and_task_can_restart_after_shutdown():
    done = asyncio.Event()
    calls = 0

    async def action():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ValueError("retry")
        done.set()

    task = PeriodicTask("test", action, lambda: 0.001)
    await task.start()
    await asyncio.wait_for(done.wait(), 1)
    await task.shutdown()
    before = calls
    done.clear()
    await task.start()
    await asyncio.wait_for(done.wait(), 1)
    await task.shutdown()
    assert calls > before
