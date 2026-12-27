"""Tie Windows worker lifetime to its owner, including an abruptly killed owner."""
from __future__ import annotations

import asyncio
import ctypes
from ctypes import wintypes
import os
import subprocess


class WindowsWorkerJob:
    def __init__(self, memory_limit_bytes=None):
        class BasicLimits(ctypes.Structure):
            _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                        ("flags", wintypes.DWORD), ("min_working_set", ctypes.c_size_t),
                        ("max_working_set", ctypes.c_size_t), ("active_processes", wintypes.DWORD),
                        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                        ("scheduling", wintypes.DWORD)]

        class IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [("basic", BasicLimits), ("io", IoCounters),
                        ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
                        ("peak_process_memory", ctypes.c_size_t), ("peak_job_memory", ctypes.c_size_t)]

        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.api.CreateJobObjectW.restype = wintypes.HANDLE
        self.api.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.api.SetInformationJobObject.restype = wintypes.BOOL
        self.api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.api.AssignProcessToJobObject.restype = wintypes.BOOL
        self.api.CloseHandle.argtypes = [wintypes.HANDLE]
        self.api.CloseHandle.restype = wintypes.BOOL
        # Non-inheritable: only the background owner holds this handle.
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if memory_limit_bytes:
            limits.basic.flags |= 0x100  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
            limits.process_memory = memory_limit_bytes
        if not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise error

    def assign(self, process):
        if not self.api.AssignProcessToJobObject(self.handle, int(process._handle)):
            raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


def start_worker(command, *, input_payload: bytes = b"", memory_limit_bytes=None, communicate_input=False, **kwargs):
    job = WindowsWorkerJob(memory_limit_bytes) if os.name == "nt" else None
    process = None
    try:
        process = subprocess.Popen([*command, "--managed"], stdin=subprocess.PIPE,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                                   **kwargs)
        if job:
            job.assign(process)
        if communicate_input:
            # Caller sends the ownership byte and payload via communicate().
            return process, job
        # The worker cannot enter strategy/data work before assignment. If the
        # owner dies before assignment, closing this pipe gives the worker EOF.
        process.stdin.write(b"1")
        if input_payload:
            process.stdin.write(input_payload)
        process.stdin.close()
        return process, job
    except BaseException:
        if process:
            if process.poll() is None:
                process.terminate()
            process.wait()
            if process.stdin and not process.stdin.closed:
                process.stdin.close()
        if job:
            job.close()
        raise


class WorkerProcess:
    """Own the OS handles until both creation and cleanup have finished."""

    def __init__(self):
        self.process = self.job = None
        self._closing = None
        self._reader = None

    async def start(self, spawn):
        from app.infra.async_cleanup import wait_for_completion

        async def acquire():
            self.process, self.job = await spawn

        # The executor may still be creating a process after its observer
        # cancels. Keep the assignment inside the protected task.
        await wait_for_completion(asyncio.create_task(acquire()))
        return self.process

    def start_reader(self, read, *args):
        """Keep ownership of the thread using the pipes when its caller cancels."""
        if self._reader is not None or self.process is None or self._closing is not None:
            raise RuntimeError("Worker pipes are not available")
        self._reader = asyncio.create_task(asyncio.to_thread(read, *args))
        return self._reader

    async def close(self):
        from app.infra.async_cleanup import wait_for_completion

        if self._closing is None or self._closing.done() and self.process is not None:
            self._closing = asyncio.create_task(self._stop())
        await wait_for_completion(self._closing)

    async def _stop(self):
        process = self.process
        try:
            if process is not None:
                if process.poll() is None:
                    process.terminate()
                try:
                    await asyncio.to_thread(process.wait, timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    await asyncio.to_thread(process.wait)
        finally:
            if self.job is not None:
                self.job.close()
                self.job = None
        if process is not None:
            if self._reader is not None:
                await asyncio.gather(self._reader, return_exceptions=True)
                self._reader = None
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None:
                    stream.close()
            self.process = None
