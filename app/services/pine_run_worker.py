"""Run a Pine snapshot or report and consume its output before closing pipes."""
import asyncio
import json
import subprocess

from app.infra.executor import run_workspace
from app.infra.node_runtime import resolve_node
from app.infra.persistence.pine_record_repository import PineRecordStore
from app.infra.worker_process import WorkerProcess
from app.services.chart_workspace_engine import engine_worker
from config import settings
from config.settings import BASE_DIR as ROOT


async def run_pine_worker(key, payload, folder, root, *, report_only, start_worker, on_running, processes):
    owner = WorkerProcess()
    report_task = None
    try:
        payload["runId"] = key
        if report_only:
            worker = ROOT / "frontend/scripts/pine-workspace-worker.mjs"
        else:
            worker = await asyncio.to_thread(engine_worker, root, payload["engine_snapshot"])
            await asyncio.to_thread(
                lambda: (folder / "input.json").write_text(
                    json.dumps(payload, ensure_ascii=False), encoding="utf-8"
                )
            )
        await on_running()
        node = resolve_node()

        def spawn():
            with (folder / "worker.log").open("wb") as log:
                command = [node, f'--max-old-space-size={max(128, settings.PINE_RUN_MEMORY_MB * 3 // 4)}', str(worker), str(folder)]
                if report_only:
                    return start_worker(
                        [*command, "--report"],
                        input_payload=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                        memory_limit_bytes=settings.PINE_RUN_MEMORY_MB * 1024**2,
                        stdout=subprocess.PIPE,
                        stderr=log,
                        cwd=ROOT,
                    )
                return start_worker(command, stdout=log, stderr=log, cwd=ROOT, memory_limit_bytes=settings.PINE_RUN_MEMORY_MB * 1024**2)

        process = await owner.start(run_workspace(spawn))
        processes[key] = process
        if report_only:
            report_task = owner.start_reader(PineRecordStore(folder).consume_report, process.stdout)
        while process.poll() is None:
            if report_task is not None and report_task.done():
                report_task.result()
            await asyncio.sleep(0.25)
        error = folder / "error.json"
        if process.returncode or error.exists():
            raise ValueError(
                json.loads(error.read_text(encoding="utf-8"))["error"]
                if error.exists()
                else f"Pine 进程异常退出 ({process.returncode})"
            )

        def finalize():
            result = json.loads((folder / "result.json").read_text(encoding="utf-8"))
            PineRecordStore(folder).page("equity", 0, 1)
            return result["summary"], result["provenance"]

        return (
            await asyncio.shield(report_task) if report_only else await asyncio.to_thread(finalize)
        )
    finally:
        processes.pop(key, None)
        await owner.close()
