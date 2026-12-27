from __future__ import annotations

import asyncio
import json
import logging
import shutil
import time
import uuid

from app.contracts.chart_workspace import (
    PineProgress,
    PineRun,
    PineRunRequest,
    PineRunPage,
    WorkspaceWrite,
    WorkspaceDocument,
)
from app.infra.persistence.chart_workspace_repository import WorkspaceConflict
from app.infra.worker_process import start_worker
from app.infra.executor import run_workspace
from app.infra.async_cleanup import wait_for_completion
from app.services.chart_workspace_engine import freeze_engine
from config import settings
from app.infra.persistence.pine_record_repository import PineRecordStore
from app.services.pine_run_history import prepare_run_history
from app.services.pine_run_worker import run_pine_worker


class PineCapacityError(ValueError):
    pass


class ChartPineRuns:
    def __init__(self, store, market, *, concurrency=None, queue_limit=None, timeout=None, queue_timeout=None):
        self.store, self.market = store, market
        self.store.migrate_run_progress()
        self.tasks = {}
        self.rerun_sources: dict[str, str] = {}
        self.processes = {}
        self.closed = False
        self.concurrency = concurrency if concurrency is not None else settings.PINE_RUN_CONCURRENCY
        self.queue_limit = queue_limit if queue_limit is not None else settings.PINE_RUN_QUEUE_LIMIT
        self.timeout = timeout if timeout is not None else settings.PINE_RUN_TIMEOUT_SECONDS
        self.queue_timeout = queue_timeout if queue_timeout is not None else settings.PINE_RUN_QUEUE_TIMEOUT_SECONDS
        if self.concurrency < 1 or self.queue_limit < 0 or self.timeout <= 0 or self.queue_timeout <= 0:
            raise ValueError("Pine 运行容量及超时配置无效")
        self.slots = asyncio.Semaphore(self.concurrency)
        self.submissions = asyncio.Lock()
        for doc in store.list("runs"):
            if doc.data.get("recording") == "report":
                self._discard_report_input(doc.id)
            if doc.data["status"] in {"queued", "loading", "running"}:
                self.update(doc.id, status="interrupted", error="应用在上次运行中退出，可使用已保存的快照重新运行")

    def _discard_report_input(self, key):
        root = self.store.root / "runs"
        folder = root / key
        try:
            if folder.parent != root or folder.is_symlink() or folder.resolve().parent != root.resolve():
                raise ValueError("回测目录无效")
            (folder / "bars.ndjson").unlink(missing_ok=True)
        except (OSError, ValueError):
            logging.getLogger(__name__).warning("无法清理普通回测临时输入，启动时将重试 run=%s", key)

    def folder(self, key):
        # IDs are minted here, and API lookups first require an existing record.
        self.store.get("runs", key)
        return self.store.root / "runs" / key

    def update(self, key, **values):
        return self.store.patch_run(key, values)

    async def _update(self, key, **values):
        return await run_workspace(lambda: self.update(key, **values))

    def list(self):
        return [PineRun.model_validate(d.data) for d in self.store.list("runs")]

    def page(self, **filters):
        rows, total = self.store.run_page(**filters)
        return PineRunPage(
            items=[PineRun.model_validate(row.data) for row in rows],
            total=total,
            offset=filters.get("offset", 0),
            limit=filters.get("limit", 20),
        )

    async def remove(self, keys):
        async with self.submissions:
            protected = {src for run, src in self.rerun_sources.items()
                         if run in self.tasks and not self.tasks[run].done()}

            def delete():
                selected = []
                root = (self.store.root / "runs").resolve()
                for key in dict.fromkeys(keys):
                    try:
                        run = self.get(key)
                    except KeyError:
                        continue  # A retried deletion is idempotent.
                    if key in protected:
                        raise WorkspaceConflict("仍有重跑任务使用此快照，请在重跑完成或取消后删除")
                    if (
                        run.status in {"queued", "loading", "running"}
                        or key in self.tasks
                        and not self.tasks[key].done()
                    ):
                        raise WorkspaceConflict("请先停止运行，等待任务结束后再删除")
                    folder = self.store.root / "runs" / key
                    if folder.is_symlink() or folder.resolve().parent != root:
                        raise ValueError("回测记录目录无效，未删除任何数据")
                    selected.append((key, folder))
                # Validate the entire batch before removing anything. Keep the
                # records until file deletion succeeds, so filesystem failures
                # remain visible and the same operation can be retried.
                for _, folder in selected:
                    if folder.exists():
                        shutil.rmtree(folder)
                self.store.remove_runs([key for key, _ in selected])
                return len(selected)

            return await run_workspace(delete)

    def get(self, key):
        data = self.store.get("runs", key).data
        progress = self.folder(key) / "progress.json"
        if data["status"] == "running" and progress.exists():
            try:
                frame = json.loads(progress.read_text())
                # Frozen historical engines may lack this progress protocol. Their
                # results remain usable; unowned telemetry is never a measurement.
                if frame.get("runId") == key:
                    data["progress"] = PineProgress.model_validate(frame["progress"]).model_dump()
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                # Telemetry cannot invalidate the durable lifecycle/result.
                data["progress"] = {"phase": "computing", "mode": "indeterminate"}
        return PineRun.model_validate(data)

    async def create(self, request: PineRunRequest, api: str, *, frozen_from=None, recording="research"):
        if request.timeframe in {"1T", "10T", "100T", "1000T"}:
            raise ValueError("逐笔周期不支持深度回测，请选择时间周期")
        async with self.submissions:
            if self.closed:
                raise PineCapacityError("Pine 运行服务已关闭")
            if sum(not task.done() for task in self.tasks.values()) >= self.concurrency + self.queue_limit:
                raise PineCapacityError("Pine 运行队列已满，请等待现有任务结束后重试")
            if request.start >= request.end:
                raise ValueError("结束时间必须晚于开始时间")
            if recording not in {"report", "research"}:
                raise ValueError("未知回测保存方式")
            if frozen_from and self.get(frozen_from).recording == "report":
                raise ValueError("本次仅保存回测报告，请按所需参数重新运行")
            # Browser-owned scripts are supplied for this explicit computation;
            # never create or update a server-side personal script document.
            script = (
                WorkspaceDocument(
                    id=request.script_id,
                    name=request.script_name or request.script_id,
                    version=request.script_version,
                    data={"source": request.script_source, "language": "pine"},
                    updated_at=int(time.time() * 1000),
                )
                if request.script_source is not None
                else await run_workspace(lambda: self.store.get("scripts", request.script_id, request.script_version))
            )
            if request.script_source is None and not request.libraries:
                documents = await run_workspace(lambda: self.store.list("scripts"))
                libraries = dict(script.data.get("libraries") or {})
                for document in documents:
                    identity = document.data.get("library_id")
                    if not identity:
                        continue
                    source = document.data.get("source", "")
                    if identity in libraries and libraries[identity] != source:
                        raise ValueError(f"Pine 库 {identity} 有多份不同源码")
                    libraries[identity] = source
                request = PineRunRequest.model_validate({**request.model_dump(), "libraries": libraries})
            key = uuid.uuid4().hex
            run = PineRun(
                id=key, status="queued", created_at=int(time.time() * 1000), request=request, recording=recording
            )

            def persist():
                folder = self.store.root / "runs" / key
                try:
                    folder.mkdir(parents=True, exist_ok=False)
                except OSError as exc:
                    raise ValueError("无法创建回测目录，请检查可用空间和写入权限") from exc
                try:
                    self.store.put("runs", key, WorkspaceWrite(name=script.name, data=run.model_dump()))
                except Exception:
                    # Only this submission owns the newly-created, empty folder.
                    folder.rmdir()
                    raise

            writing = asyncio.create_task(run_workspace(persist))
            try:
                await wait_for_completion(writing)
            except asyncio.CancelledError:
                if not writing.cancelled() and writing.exception() is None:
                    await wait_for_completion(asyncio.create_task(
                        self._update(key, status="interrupted", error="提交请求已中断，请重新提交")
                    ))
                raise

            def finished(_):
                self.rerun_sources.pop(key, None)
                self.tasks.pop(key, None)

            runner = self.execute(key, script, api, frozen_from)
            try:
                task = asyncio.create_task(runner)
            except Exception as exc:
                runner.close()
                await self._update(key, status="failed", error="无法启动回测任务，请重新提交")
                raise PineCapacityError("无法启动回测任务，请重新提交") from exc
            if frozen_from:
                self.rerun_sources[key] = frozen_from
            self.tasks[key] = task
            task.add_done_callback(finished)
            return run

    async def execute(self, key, script, api, frozen_from):
        acquired = False
        try:
            try:
                async with asyncio.timeout(self.queue_timeout):
                    await self.slots.acquire()
                acquired = True
            except TimeoutError:
                await self._update(key, status="failed", error="等待运行资源超时，请稍后重新运行")
                return
            async with asyncio.timeout(self.timeout):
                await self._execute(key, script, api, frozen_from)
        except TimeoutError:
            await self._update(key, status="failed", error=f"运行超过 {self.timeout:g} 秒，已终止对应进程")
        except asyncio.CancelledError:
            await self._update(key, status="interrupted", error="应用退出，运行已中断")
            raise
        finally:
            if acquired:
                self.slots.release()

    @staticmethod
    def _copy_snapshot(original, folder, api):
        def read(name):
            source = original / name
            if source.stat().st_size > settings.PINE_RUN_MAX_INPUT_BYTES:
                raise ValueError("旧回测输入超过当前内存预算，请缩短日期区间或使用更长周期新建运行")
            return json.loads(source.read_text(encoding="utf-8"))

        if not (original / "input.json").exists():
            raise ValueError("上次未完成数据快照，请新建运行")
        payload = read("input.json")
        if not payload.get("engine_snapshot"):
            raise ValueError("此旧记录未保存引擎文件快照，请新建运行；旧结果仍可查看")
        if (original / "series.json").exists():
            if payload.get("bars_file"):
                if (original / "series.json").stat().st_size > settings.PINE_RUN_MAX_INPUT_BYTES:
                    raise ValueError("旧回测关联行情超过当前输入预算，请缩短区间新建运行")
                shutil.copyfile(original / "series.json", folder / "series.json")
                payload["series_file"] = "series.json"
            else:
                payload["series"] = read("series.json")
        if (original / "libraries.json").exists():
            payload["libraries"] = read("libraries.json")
        payload.update(frozen=True, api=api)
        if payload.get("bars_file"):
            shutil.copyfile(original / "bars.ndjson", folder / "bars.ndjson")
        return payload

    async def _execute(self, key, script, api, frozen_from):
        folder = self.store.root / "runs" / key
        report_only = False
        try:
            run = await run_workspace(lambda: self.get(key))
            request, report_only = run.request, run.recording == "report"
            await self._update(key, status="loading", progress={"phase": "loading", "mode": "indeterminate"})
            if frozen_from:
                original = await run_workspace(lambda: self.folder(frozen_from))
                # The worker thread must finish using the original before the
                # cancellation path releases the rerun's reference to it.
                copying = asyncio.create_task(asyncio.to_thread(self._copy_snapshot, original, folder, api))
                await wait_for_completion(copying)
                payload = copying.result()
            else:
                payload = await prepare_run_history(
                    self.market, folder, request, script, api, lambda **values: self._update(key, **values)
                )
                if not report_only:
                    payload["engine_snapshot"] = await asyncio.to_thread(freeze_engine, self.store.root)
            async def on_running():
                await self._update(key, status="running", progress={"phase": "computing", "mode": "indeterminate"})

            summary, provenance = await run_pine_worker(
                key, payload, folder, self.store.root, report_only=report_only,
                start_worker=start_worker, on_running=on_running, processes=self.processes,
            )
            await self._update(key, status="completed", progress=None, summary=summary, provenance=provenance)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self._update(key, status="failed", error=str(exc))
        finally:
            if report_only:
                await wait_for_completion(asyncio.create_task(asyncio.to_thread(self._discard_report_input, key)))

    async def cancel(self, key):
        # A newly persisted row can be visible before the runner is registered.
        async with self.submissions:
            run = await run_workspace(lambda: self.get(key))
            if run.status not in {"queued", "loading", "running"}:
                return run
            await self._update(key, status="cancelled")
            task = self.tasks.get(key)
            if task:
                task.cancel()
        if task:
            await asyncio.gather(task, return_exceptions=True)
        return await run_workspace(lambda: self.get(key))

    def records(self, key, kind, offset, limit, *, sampled=False):
        if kind == "bars" and self.get(key).recording == "report":
            raise ValueError("普通报告不保留输入行情")
        store = PineRecordStore(self.folder(key))
        return store.sampled_equity(limit) if kind == "equity" and sampled else store.page(kind, offset, limit)

    async def close(self):
        async with self.submissions:
            self.closed = True
        tasks = list(self.tasks.items())
        for key, task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*(task for _, task in tasks), return_exceptions=True)
        for key, _ in tasks:
            await self._update(key, status="interrupted", error="应用退出，使用快照可以重新运行")
