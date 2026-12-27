from datetime import date, timedelta
import re
from urllib.error import HTTPError

from app.exceptions import AppError
from app.infra.market_data.fred_client import FredObservationClient
from app.infra.market_data.http import HttpPolicy, UrllibJsonTransport
from app.infra.structured_data import StructuredDataError
from config import fred


def read_config() -> dict:
    return {"configured": bool(fred.read_fred_key()), "managedByEnvironment": fred.managed_by_environment()}


def _verify(key: str) -> None:
    if not re.fullmatch(r"[a-z0-9]{32}", key):
        raise AppError("FRED API Key 应为 32 位小写字母或数字")
    end = date.today()
    client = FredObservationClient(key, UrllibJsonTransport(HttpPolicy(timeout_seconds=12, attempts=1, log_errors=False)))
    try:
        data, _ = client.fetch_latest("DFII10", end - timedelta(days=30), end)
    except HTTPError as exc:
        if exc.code in {400, 401, 403}:
            raise AppError(f"FRED 拒绝了验证请求（HTTP {exc.code}），请检查密钥和访问权限") from None
        raise AppError(f"FRED 暂时无法验证密钥（HTTP {exc.code}）", status_code=502) from None
    except (OSError, ValueError, StructuredDataError):
        raise AppError("无法从 FRED 获取验证数据，请稍后重试", status_code=502) from None
    if not any(row.get("value") not in {None, "", "."} for row in data["observations"]):
        raise AppError("FRED 未返回可用的实际利率数据", status_code=502)


def check_config() -> dict:
    key = fred.read_fred_key()
    if not key:
        raise AppError("请先设置 FRED API Key")
    _verify(key)
    return read_config()


def save_config(value: str) -> dict:
    if fred.managed_by_environment():
        raise AppError("FRED_API_KEY 由进程环境变量管理，请在启动环境中修改", status_code=409)
    key = value.strip()
    if value:
        _verify(key)
    try:
        fred.write_fred_key(key)
    except (OSError, UnicodeError):
        raise AppError("无法写入本机 .env，请检查文件权限和编码", status_code=500) from None
    return read_config()
