"""Mirror AlphaPilot's public Parquet catalog in the local OpenTrading runtime."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack
from datetime import datetime, timezone
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time

import httpx
import pyarrow.parquet as pq

from app.infra.research_files import atomic_json, lock
from config import settings


BASE_URL = "https://data.alphapilot.tech/"
WORKERS = 6


def catalog_files(index: dict) -> list[str]:
    paths = set()
    for group in ("series", "tables"):
        for name, info in index[group].items():
            if not all(re.fullmatch(r"[A-Za-z0-9_-]+", part) for part in name.split("/")):
                raise ValueError(f"无效目录 {name}")
            periods = info["periods"]
            if not isinstance(periods, list):
                raise ValueError(f"无效分区 {name}")
            # Empty series have no price files. Tables can be unpartitioned.
            if not periods and group == "tables":
                paths.add(f"{name}.parquet")
            for period in periods:
                if not re.fullmatch(r"[0-9]{4}(-[0-9]{2})?", period):
                    raise ValueError(f"无效分区 {name}/{period}")
                paths.add(f"{name}/{period}.parquet")
    if not paths:
        raise ValueError("AlphaPilot 数据清单为空")
    return sorted(paths)


def _retry(operation):
    for attempt in range(4):
        try:
            return operation()
        except (httpx.HTTPError, ValueError, OSError) as exc:
            if attempt == 3:
                raise
            delay = 2 ** attempt
            if isinstance(exc, httpx.HTTPStatusError):
                if exc.response.status_code == 429:
                    delay = max(delay, 10)
                elif exc.response.status_code < 500 and exc.response.status_code != 408:
                    raise
            time.sleep(delay)


def _local_copy(target: Path, previous: dict) -> dict:
    if not target.is_file():
        return {}
    stat = target.stat()
    if (previous.get("etag") and stat.st_size == previous.get("size")
            and stat.st_mtime_ns == previous.get("mtime_ns")):
        return previous
    # A shutdown can land between replacing a file and checkpointing sync.json.
    # Ask the server to confirm the on-disk content before transferring it again.
    with target.open("rb") as stream:
        digest = hashlib.file_digest(stream, lambda: hashlib.md5(usedforsecurity=False))
    return {"etag": f'"{digest.hexdigest()}"', "size": stat.st_size, "mtime_ns": stat.st_mtime_ns}


def _fetch(client, target: Path, name: str, previous: dict, min_free: int):
    local = _local_copy(target, previous)
    headers = {"If-None-Match": local["etag"]} if local else {}
    with client.stream("GET", name, headers=headers) as response:
        if response.status_code == 304 and headers:
            return local, 0
        response.raise_for_status()
        size = int(response.headers["Content-Length"])
        etag = response.headers.get("ETag", "")
        if response.status_code != 200 or size <= 0:
            raise ValueError(f"无效响应 {response.status_code}, {size} bytes")
        target.parent.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(target.parent).free < min_free + size:
            raise RuntimeError("剩余空间不足，已停止写入")
        partial = target.with_suffix(".parquet.part")
        digest = hashlib.md5(usedforsecurity=False)
        with partial.open("wb") as stream:
            for chunk in response.iter_bytes(256 * 1024):
                stream.write(chunk)
                digest.update(chunk)
            if stream.tell() != size:
                raise ValueError("文件长度不匹配")
        if re.fullmatch(r'"[0-9a-f]{32}"', etag) and digest.hexdigest() != etag[1:-1]:
            raise ValueError("文件校验值不匹配")
        pq.read_metadata(partial)
        os.replace(partial, target)
        return {"etag": etag, "size": size, "mtime_ns": target.stat().st_mtime_ns}, size


def mirror(client, root: Path, min_free: int) -> dict:
    def catalog():
        response = client.get("index.json")
        response.raise_for_status()
        index = response.json()
        return index, catalog_files(index)

    index, paths = _retry(catalog)
    manifest = root / "sync.json"
    try:
        previous = json.loads(manifest.read_bytes())["files"]
    except (FileNotFoundError, json.JSONDecodeError, KeyError):
        previous = {}
    files = {name: previous[name] for name in paths if name in previous}
    errors = {}
    summary = {"started": datetime.now(timezone.utc).isoformat(), "total": len(paths),
               "checked": 0, "downloaded": 0, "bytes": 0, "errors": errors}
    print(f"AlphaPilot 开始核对 {len(paths)} 个文件，保存至 {root}", flush=True)

    def update(name):
        return _retry(lambda: _fetch(client, root / name, name, previous.get(name, {}), min_free))

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        jobs = {pool.submit(update, name): name for name in paths}
        for count, job in enumerate(as_completed(jobs), 1):
            name = jobs[job]
            try:
                files[name], transferred = job.result()
                if transferred:
                    summary["downloaded"] += 1
                    summary["bytes"] += transferred
            except Exception as exc:
                errors[name] = str(exc)
                print(f"同步失败 {name}: {exc}", flush=True)
            summary["checked"] = count
            if count % 20 == 0 and summary["downloaded"]:
                atomic_json(manifest, {**summary, "files": files})
            if count % 100 == 0:
                print(f"已核对 {count}/{len(paths)}，下载 {summary['bytes'] / 1e6:.1f} MB", flush=True)
    if not errors:
        atomic_json(root / "index.json", index)
    summary["finished"] = datetime.now(timezone.utc).isoformat()
    atomic_json(manifest, {**summary, "files": files})
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--managed", action="store_true", help=argparse.SUPPRESS)
    mode.add_argument("--status", action="store_true", help="仅读取上次同步记录，不联网或创建文件")
    args = parser.parse_args(argv)
    if args.managed and sys.stdin.buffer.read(1) != b"1":
        return 1
    root = settings.RUNTIME_ROOT_DIR / "alphapilot"
    if args.status:
        try:
            record = json.loads((root / "sync.json").read_bytes())
            summary = {key: record.get(key) for key in ("started", "finished", "total", "checked", "downloaded", "bytes")}
            summary["failed"] = len(record.get("errors", {}))
            summary["status"] = "finished" if summary["finished"] else "unfinished"
        except FileNotFoundError:
            summary = {"status": "missing"}
        except (OSError, ValueError, TypeError, AttributeError):
            print(json.dumps({"status": "unreadable"}))
            return 1
        print(json.dumps(summary))
        return 0
    with ExitStack() as stack:
        try:
            stack.enter_context(lock(root))
        except (PermissionError, BlockingIOError):
            print("无法获取同步锁，请检查是否已在同步或目录不可写。", flush=True)
            return 1
        client = stack.enter_context(httpx.Client(
            base_url=BASE_URL, headers={"Accept-Encoding": "identity"}, timeout=httpx.Timeout(40, connect=10),
        ))
        result = mirror(client, root, settings.MARKET_DATA_MIN_FREE_BYTES)
        print(f"AlphaPilot 核对 {result['checked']} 个文件，更新 {result['downloaded']} 个，"
              f"下载 {result['bytes'] / 1e6:.1f} MB，失败 {len(result['errors'])} 个。", flush=True)
        return int(bool(result["errors"]))


if __name__ == "__main__":
    raise SystemExit(main())
