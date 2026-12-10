"""Uvicorn development server in a console isolated by dev_launcher."""
from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import signal
import sys

import uvicorn
from uvicorn._subprocess import get_subprocess
from uvicorn.supervisors import ChangeReload


class ConsoleReload(ChangeReload):
    def prime_mtimes(self):
        if hasattr(self, 'mtimes'):
            self.mtimes = {path:path.stat().st_mtime for path in self.iter_py_files()}

    def startup(self):
        super().startup()
        self.prime_mtimes()

    def restart(self):
        if os.name != 'nt':
            return super().restart()
        # CTRL_C_EVENT cannot target the worker's PID as a process group.
        # This console contains only the API reloader and its descendants.
        if hasattr(self, 'mtimes'):
            self.mtimes.clear()
        self.is_restarting = True
        os.kill(0, signal.CTRL_C_EVENT)
        sys.stdout.write(' ')
        sys.stdout.flush()
        self.process.join()
        if not self.should_exit.is_set():
            self.process = get_subprocess(config=self.config, target=self.target, sockets=self.sockets)
            self.process.start()
            self.prime_mtimes()


def require_isolated_console(launcher_pid):
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.GetConsoleProcessList.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD]
    members = (wintypes.DWORD * 64)()
    count = api.GetConsoleProcessList(members, len(members))
    if not count or count > len(members) or launcher_pid in members[:count]:
        raise RuntimeError('API 热重载必须由启动器在独立控制台中启动。')


def main():
    parser = argparse.ArgumentParser(description='OpenTrading API development process')
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--launcher-pid', type=int, required=True)
    parser.add_argument('--reload', action='store_true', help='编辑后自动重载 API；默认不启动文件监听')
    args = parser.parse_args()
    if os.name == 'nt':
        require_isolated_console(args.launcher_pid)
    sys.path.insert(0, str(Path.cwd()))
    config = uvicorn.Config('app.main:app', host='127.0.0.1', port=args.port,
                            reload=args.reload, reload_delay=1.0,
                            reload_dirs=['app', 'config', 'utils'] if args.reload else None)
    server = uvicorn.Server(config)
    sock = config.bind_socket()
    try:
        if args.reload:
            ConsoleReload(config, target=server.run, sockets=[sock]).run()
        else:
            server.run(sockets=[sock])
    finally:
        sock.close()


if __name__ == '__main__':
    main()
