"""Local-only, read-only Binance credentials and account executions."""
from __future__ import annotations

import hashlib
import math
from pathlib import Path
from contextlib import contextmanager
from threading import Lock, RLock
from weakref import WeakValueDictionary
import time
from typing import Any

from app.exceptions import AppError
from app.infra.executor import check_external_cancellation, run_account_sync
from app.infra.market_data.binance_account import AccountReadError, account_get
from app.services.shared_requests import SharedRequests
from app.services.config_file import mask_secret, read_json_object, write_json_object
from config import settings

DAY = 86_400_000
MARKETS = {
    "spot": ("https://api.binance.com", "/api/v3/time", "/api/v3/myTrades", DAY),
    "usdm": ("https://fapi.binance.com", "/fapi/v1/time", "/fapi/v1/userTrades", 7 * DAY),
    "coinm": ("https://dapi.binance.com", "/dapi/v1/time", "/dapi/v1/userTrades", 7 * DAY),
}
PERMISSIONS = "/sapi/v1/account/apiRestrictions"
READ_FLAGS = {"enableReading", "enableFixReadOnly", "enableSymbolWhitelist"}
WRITE_FLAGS = {
    "enableWithdrawals", "enableInternalTransfer", "enableMargin", "enableFutures",
    "permitsUniversalTransfer", "enableVanillaOptions", "enableFixApiTrade",
    "enableSpotAndMarginTrading", "enablePortfolioMarginTrading",
}


class _UnknownSymbol(Exception):
    pass


def missing_ranges(start: int, end: int, coverage: list) -> list[tuple[int, int]]:
    cursor, result = start, []
    for left, right in sorted(coverage):
        if right < cursor:
            continue
        if left > end:
            break
        if left > cursor:
            result.append((cursor, min(end, left-1)))
        cursor = max(cursor, right+1)
    if cursor <= end:
        result.append((cursor, end))
    return result


def merge_ranges(ranges: list) -> list[list[int]]:
    result: list[list[int]] = []
    for left, right in sorted(ranges):
        if result and left <= result[-1][1]+1:
            result[-1][1] = max(result[-1][1], right)
        else:
            result.append([left, right])
    return result


class BinanceAccountService:
    def __init__(self, config_path: Path | None = None, cache_dir: Path | None = None, *, transport=None):
        self.config_path = config_path or settings.RUNTIME_ROOT_DIR / "config/binance_account.json"
        self.cache_dir = cache_dir or settings.RUNTIME_ROOT_DIR / "private/binance_history"
        self._transport = transport
        self._lock = RLock()
        self._generation = 0
        self._sync_locks = WeakValueDictionary()
        self._reads = SharedRequests()
        self._offsets: dict[str, int] = {}

    def read_config(self) -> dict[str, Any]:
        with self._lock:
            raw = read_json_object(self.config_path)
            permission = raw.get("permission", {})
            configured = bool(raw.get("apiKey") and raw.get("apiSecret"))
            return {"configured": configured, "apiKeyPreview": mask_secret(raw.get("apiKey", "")),
                    "apiSecretSet": bool(raw.get("apiSecret")), "markets": raw.get("markets", ["spot", "usdm"]),
                    "historyDays": raw.get("historyDays", 30),
                    "readOnly": permission.get("readOnly") if configured else None,
                    "checkedAt": permission.get("checkedAt") if configured else None,
                    "ipRestricted": permission.get("ipRestricted") if configured else None}

    def save_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            generation = self._generation
            previous = read_json_object(self.config_path)
            key, secret = payload.get("apiKey"), payload.get("apiSecret")
            if (key is None) != (secret is None):
                raise AppError("更换密钥时请同时填写 API Key 和 Secret Key")
            candidate = {"apiKey": str(key if key is not None else previous.get("apiKey", "")).strip(),
                         "apiSecret": str(secret if secret is not None else previous.get("apiSecret", "")).strip(),
                         "markets": payload.get("markets", previous.get("markets", ["spot", "usdm"])),
                         "historyDays": payload.get("historyDays") if payload.get("historyDays") is not None else previous.get("historyDays", 30)}
            if candidate["historyDays"] not in (7, 30, 90):
                raise AppError("请选择7、30或90天的历史交易范围")
            if not candidate["markets"] or any(m not in MARKETS for m in candidate["markets"]):
                raise AppError("请至少选择一种币安交易市场")
            candidate["markets"] = list(dict.fromkeys(candidate["markets"]))
            if bool(candidate["apiKey"]) != bool(candidate["apiSecret"]):
                raise AppError("请同时填写 API Key 和 Secret Key")
            for value in (candidate["apiKey"], candidate["apiSecret"]):
                if len(value) > 512 or "\n" in value or "\r" in value:
                    raise AppError("密钥格式不正确")
        if candidate["apiKey"]:
            candidate["permission"] = self._verify(candidate)
        with self._lock:
            self._check_generation(generation)
            write_json_object(self.config_path, candidate)
            self._generation += 1
            return self.read_config()

    def _credentials(self) -> dict:
        raw = read_json_object(self.config_path)
        if not raw.get("apiKey") or not raw.get("apiSecret"):
            raise AppError("请先在配置中心填写币安只读 API 密钥", status_code=409)
        return raw

    def _verify(self, credentials: dict) -> dict:
        permission = self._get("spot", PERMISSIONS, {}, credentials)
        if not isinstance(permission, dict) or permission.get("enableReading") is not True:
            raise AppError("无法确认读取权限，请检查币安密钥设置", status_code=403)
        enabled = [name for name, value in permission.items()
                   if name not in READ_FLAGS | {"ipRestrict"} and
                   (value is True or name.startswith(("enable", "permit")) and value is not False)]
        if enabled:
            raise AppError("此密钥包含交易、提现或划转等权限，请仅开启读取权限后重试", status_code=403)
        if any(permission.get(name) is not False for name in WRITE_FLAGS):
            raise AppError("无法完整确认密钥为只读，请检查币安密钥权限后重试", status_code=403)
        return {"readOnly": True, "checkedAt": int(time.time()*1000),
                "ipRestricted": permission.get("ipRestrict") is True}

    def check_connection(self) -> dict:
        with self._lock:
            raw = self._credentials()
            generation = self._generation
        self._verify_snapshot(raw, generation)
        with self._lock:
            self._check_generation(generation)
            return self.read_config()

    def _check_generation(self, generation):
        check_external_cancellation()
        if generation != self._generation:
            raise AppError("币安账户设置已更改，请重新查询", status_code=409)

    def _verify_snapshot(self, raw, generation):
        try:
            permission = self._verify(raw)
        except AppError:
            with self._lock:
                self._check_generation(generation)
                write_json_object(self.config_path, {**raw, "permission": {"readOnly": False, "checkedAt": int(time.time()*1000)}})
                self._generation += 1
            raise
        with self._lock:
            self._check_generation(generation)
            write_json_object(self.config_path, {**raw, "permission": permission})

    def _wire(self, market: str, path: str, params: dict, credentials: dict | None) -> Any:
        check_external_cancellation()
        if credentials is not None and "_sync_version" in credentials:
            self._check_generation(credentials["_sync_version"])
        if self._transport is not None:
            return self._transport(market, path, params, credentials)
        base, time_path, trade_path, _ = MARKETS[market]
        if path not in (time_path, trade_path, PERMISSIONS if market == "spot" else ""):
            raise AppError("不支持的币安读取接口")
        try:
            return account_get(base+path, params, credentials, self._offsets.get(market, 0))
        except AccountReadError as error:
            code = error.code
            if code == -1121:
                raise _UnknownSymbol() from None
            if code in (-2014, -2015, -1022):
                raise AppError("币安密钥、签名或 IP 权限验证失败，请检查本地配置", status_code=403) from None
            if code == -1021:
                self._offsets.pop(market, None)
                raise AppError("币安服务器时间校验失败，请重试", status_code=502) from None
            raise AppError("币安读取请求失败，请稍后重试", status_code=502) from None

    def _get(self, market: str, path: str, params: dict, credentials: dict) -> Any:
        if market not in self._offsets:
            before = int(time.time()*1000)
            clock = self._wire(market, MARKETS[market][1], {}, None)
            self._offsets[market] = int(clock["serverTime"])-(before+int(time.time()*1000))//2
        return self._wire(market, path, params, credentials)

    def _window(self, market: str, symbol: str, start: int, end: int, credentials: dict) -> list[dict]:
        path = MARKETS[market][2]
        rows = self._get(market, path, {"symbol": symbol, "startTime": start, "endTime": end, "limit": 1000}, credentials)
        if not isinstance(rows, list):
            raise AppError("币安成交接口返回了无法识别的数据", status_code=502)
        if len(rows) < 1000:
            return rows
        if start < end:
            middle = (start+end)//2
            return self._window(market, symbol, start, middle, credentials) + self._window(market, symbol, middle+1, end, credentials)
        # fromId must not be combined with startTime/endTime.
        result, previous = [], -1
        next_id = min(int(r["id"]) for r in rows)
        while True:
            page = self._get(market, path, {"symbol": symbol, "fromId": next_id, "limit": 1000}, credentials)
            if not isinstance(page, list):
                raise AppError("币安成交接口返回了无法识别的数据", status_code=502)
            if not page:
                return result
            largest = max(int(r["id"]) for r in page)
            if largest <= previous:
                raise AppError("币安成交分页未前进，请稍后重试", status_code=502)
            result.extend(r for r in page if start <= int(r["time"]) <= end)
            if len(page) < 1000 or any(int(r["time"]) > end for r in page):
                return result
            previous, next_id = largest, largest+1

    @staticmethod
    def normalize(market: str, symbol: str, row: dict) -> dict:
        side = row.get("side") or ("BUY" if row.get("isBuyer", row.get("buyer")) else "SELL")
        price, quantity = float(row["price"]), float(row["qty"])
        pnl = None if market == "spot" else float(row.get("realizedPnl", 0))
        if side not in ("BUY", "SELL") or not all(math.isfinite(v) and v > 0 for v in (price, quantity)):
            raise AppError("币安成交记录的价格或数量无效", status_code=502)
        if pnl is not None and not math.isfinite(pnl):
            raise AppError("币安成交记录的盈亏无效", status_code=502)
        asset = (symbol.split("USD")[0] if market == "coinm" else "USDC" if symbol.endswith("USDC") else "USDT")
        return {"id": f"{market}:{symbol}:{row['id']}", "tradeId": str(row["id"]),
                "orderId": str(row.get("orderId", "")), "market": market, "symbol": symbol,
                "time": int(row["time"]), "price": price, "quantity": quantity, "side": side,
                "positionSide": row.get("positionSide", "BOTH"), "realizedPnl": pnl,
                "settlementAsset": row.get("marginAsset") or asset}

    async def history_async(self, symbol: str, days: int | None = None, refresh: bool = False) -> dict:
        generation = self._generation
        key = generation, symbol.upper(), days, refresh

        def load():
            self._check_generation(generation)
            result = self.history(symbol, days, refresh)
            self._check_generation(generation)
            return result

        return await self._reads.run(key, lambda: run_account_sync(load),
                                     limit=8, busy=lambda: AppError("账户同步任务已满，请稍后重试", status_code=429))

    @contextmanager
    def _history_owner(self, base):
        # USDT and USDC views write the same pair of cache files.
        with self._lock:
            generation = self._generation
            owner = self._sync_locks.setdefault(base, Lock())
        while not owner.acquire(timeout=0.1):
            self._check_generation(generation)
        try:
            with self._lock:
                self._check_generation(generation)
                credentials = self._credentials()
            yield credentials, generation
        finally:
            owner.release()

    def history(self, symbol: str, days: int | None = None, refresh: bool = False) -> dict:
        symbol = symbol.upper()
        base, quote = symbol[:-4].removesuffix("/"), symbol[-4:]
        if not (1 <= len(base) <= 24 and base.isalnum() and quote in ("USDT", "USDC")):
            raise AppError("历史交易仅支持币安 USDT/USDC 对应交易对及最近90天")
        symbol = base + quote
        with self._history_owner(base) as (credentials, generation):
            days = days if days is not None else credentials.get("historyDays", 30)
            if not 1 <= days <= 90:
                raise AppError("请选择最近90天内的历史交易范围")
            now = int(time.time()*1000)
            checked = credentials.get("permission", {})
            if refresh or checked.get("readOnly") is not True or now-int(checked.get("checkedAt") or 0) > 60_000:
                self._verify_snapshot(credentials, generation)
            credentials = {**credentials, "_sync_version": generation}
            start, end = now-days*DAY, now
            fingerprint = hashlib.sha256(credentials["apiKey"].encode()).hexdigest()[:24]
            root = self.cache_dir / fingerprint
            all_trades, warnings, sources = {}, [], []
            for market in credentials.get("markets", ["spot", "usdm"]):
                targets = [base+"USD_PERP"] if market == "coinm" else [base+"USDT", base+"USDC"]
                for target in targets:
                    self._check_generation(generation)
                    cache_path = root / f"{market}-{target}.json"
                    cache = read_json_object(cache_path)
                    coverage, rows = cache.get("coverage", []), {r["id"]: r for r in cache.get("trades", [])}
                    ranges = missing_ranges(start, end, coverage)
                    if refresh:
                        ranges.append((max(start, end-5*60_000), end))
                    limited = now-89*DAY if market != "spot" else 0
                    for left, right in merge_ranges(ranges):
                        if left < limited:
                            warnings.append("合约普通成交接口仅提供最近三个月，较早部分未同步")
                        left = max(left, limited)
                        while left <= right:
                            self._check_generation(generation)
                            stop = min(right, left+MARKETS[market][3]-1)
                            try:
                                raw = self._window(market, target, left, stop, credentials)
                                self._check_generation(generation)
                                for row in raw:
                                    trade = self.normalize(market, target, row)
                                    rows[trade["id"]] = trade
                            except _UnknownSymbol:
                                self._check_generation(generation)
                                coverage.append([left, right])
                                write_json_object(cache_path, {"trades": list(rows.values()), "coverage": merge_ranges(coverage), "updatedAt": now})
                                break
                            except AppError as error:
                                self._check_generation(generation)
                                warnings.append(f"{market} {target}：{error.detail}")
                                break
                            self._check_generation(generation)
                            coverage.append([left, stop])
                            write_json_object(cache_path, {"trades": list(rows.values()), "coverage": merge_ranges(coverage), "updatedAt": now})
                            left = stop+1
                    if rows:
                        sources.append(f"{market}:{target}")
                    for identity, row in rows.items():
                        if start <= row["time"] <= end:
                            all_trades[identity] = row
            self._check_generation(generation)
            return {"symbol": symbol, "start": start, "end": end, "updatedAt": now,
                    "trades": sorted(all_trades.values(), key=lambda r: (r["time"], r["id"])),
                    "sources": sorted(set(sources)), "complete": not warnings, "warnings": list(dict.fromkeys(warnings))}
