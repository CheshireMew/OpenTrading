"""One opted-in tab, loopback only. Nothing queued or persisted across disconnects."""

import asyncio
import json
import os
import secrets
import uuid
from urllib.parse import urlsplit

from websockets.asyncio.server import serve as websocket_server
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect
from pydantic import ValidationError

from .contracts import actions
from .core import Failure

PORT = 18761
SIZE = 16 * 1024 * 1024


def error(code, message):
    return {"ok": False, "error": {"code": code, "message": message}}


class Session:
    def __init__(self, origin):
        self.origin = origin
        self.token = secrets.token_urlsafe(32)
        self.pairing = secrets.token_urlsafe(32)
        self.browser = None
        self.session = None
        self.pending = {}
        self.busy = asyncio.Lock()

    async def handle(self, ws):
        try:
            route = ws.request.path
            origin = ws.request.headers.get("Origin")
            request = json.loads(await asyncio.wait_for(ws.recv(), 10))
            if not isinstance(request, dict):
                raise ValueError
            secret = str(request.get("token", ""))
            if (
                route == "/tab"
                and origin == self.origin
                and self.pairing
                and secrets.compare_digest(secret, self.pairing)
            ):
                await self.attach(ws)
                return
            if route == "/cli" and origin is None and secrets.compare_digest(secret, self.token):
                answer = await self.command(request)
            else:
                answer = error("forbidden", "来源或凭据不匹配")
            await ws.send(json.dumps(answer, ensure_ascii=False))
        except (ConnectionClosed, ValueError, TypeError, TimeoutError):
            await ws.close()

    async def attach(self, ws):
        if self.browser is not None:
            await ws.close()
            return
        self.browser = ws
        self.pairing = None
        self.session = uuid.uuid4().hex
        try:
            await ws.send(json.dumps({"ready": True, "session": self.session}))
            async for raw in ws:
                result = json.loads(raw)
                future = self.pending.get(result.get("id"))
                if future and not future.done():
                    future.set_result(result)
        finally:
            self.browser = None
            self.session = None
            for future in self.pending.values():
                if not future.done():
                    future.set_result(error("unknown_result", "连接已关闭，请重新连接后核对实际状态"))

    async def command(self, request):
        key = request.get("command")
        if key == "system.status":
            return {
                "ok": True,
                "data": {"connected": self.browser is not None, "origin": self.origin, "session": self.session},
            }
        if not isinstance(key, str) or key not in actions or actions[key].target != "browser":
            return error("invalid_input", "不支持的页面操作")
        try:
            args = actions[key].model.model_validate(request.get("args")).model_dump(exclude_none=True)
        except ValidationError:
            return error("invalid_input", "操作参数不符合命令定义")
        if not self.browser:
            return error("disconnected", "未连接图表，请启动新的 system bridge 并在目标浏览器确认连接")
        if self.busy.locked():
            return error("busy", "请等待上一条操作返回")
        async with self.busy:
            identity = uuid.uuid4().hex
            future = asyncio.get_running_loop().create_future()
            self.pending[identity] = future
            try:
                await self.browser.send(json.dumps({"id": identity, "command": key, "args": args}, ensure_ascii=False))
                return await asyncio.wait_for(future, 180)
            except (TimeoutError, ConnectionClosed):
                return error("unknown_result", "未收到图表确认，重读对象后再决定是否重试")
            finally:
                self.pending.pop(identity, None)


async def listen(origin):
    parsed = urlsplit(origin)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in {"", "/"}
        or parsed.scheme == "http"
        and parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
    ):
        raise ValueError("只允许本机 HTTP 或指定 HTTPS 站点的 origin")
    origin = origin.rstrip("/")
    session = Session(origin)
    async with websocket_server(
        session.handle, "127.0.0.1", PORT, origins=[None, origin], max_size=SIZE, compression=None
    ):
        data = {
            "url": origin + "/#ot-connect=" + session.pairing,
            "origin": origin,
            "port": PORT,
            "token": session.token,
        }
        print(json.dumps({"schemaVersion": 1, "command": "system.bridge", "ok": True, "data": data}), flush=True)
        await asyncio.Future()


def serve(origin):
    return asyncio.run(listen(origin))


def send(key, args):
    token = os.getenv("OT_BRIDGE_TOKEN")
    if not token:
        raise Failure("disconnected", "请启动 ot system bridge，将该次连接的 token 设为 OT_BRIDGE_TOKEN")
    try:
        with connect(f"ws://127.0.0.1:{PORT}/cli", proxy=None, open_timeout=3, close_timeout=2, max_size=SIZE) as ws:
            try:
                ws.send(json.dumps({"token": token, "command": key, "args": args}, ensure_ascii=False, allow_nan=False))
                response = json.loads(ws.recv(timeout=190))
            except (ConnectionClosed, OSError) as exc:
                raise Failure("unknown_result", "连接中断，重新读取图表确认结果") from exc
    except OSError as exc:
        raise Failure("disconnected", "本地图表连接未运行") from exc
    if not response.get("ok"):
        obj = response["error"]
        raise Failure(obj.pop("code"), obj.pop("message"), **obj)
    return response["data"]
