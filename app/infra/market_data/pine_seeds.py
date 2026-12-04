"""Pine Seeds files, read from their declared GitHub repository and revision."""

import re
from urllib.error import HTTPError
from urllib.parse import quote
from app.infra.market_data.http import HttpxJsonTransport


class PineSeedClient:
    def __init__(self, repositories=None, token="", transport=None):
        self.repositories = repositories or {}
        self.headers = {"Authorization": "Bearer " + token} if token else {}
        self.transport = transport or HttpxJsonTransport()

    def fetch(self, source, symbol):
        spec = self.repositories.get(source, "tradingview-pine-seeds/" + source)
        repository, _, revision = spec.partition("@")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            raise RuntimeError("PINE_SEEDS_REPOSITORIES 仓库配置无效")
        for branch in [revision] if revision else ["master", "main"]:
            root = "https://raw.githubusercontent.com/" + repository + "/" + quote(branch, safe="") + "/"
            info_url = root + "symbol_info/" + source + ".json"
            csv_url = root + "data/" + symbol + ".csv"
            try:
                info = self.transport.get_json(info_url, {}, self.headers)
                if not isinstance(info, dict) or not isinstance(info.get("symbol"), list):
                    raise RuntimeError("Seeds 品种说明文件格式无效")
                if symbol not in info.get("symbol", []):
                    raise ValueError(f"Seeds 源 {source} 没有品种 {symbol}")
                data = self.transport.get_bytes(csv_url, {}, self.headers)
                return info, data, info_url, csv_url
            except HTTPError as exc:
                if exc.code == 404:
                    if not revision and branch == "master":
                        continue
                    raise ValueError(
                        f"Seeds 源 {source}/{symbol} 不存在或不可读取；私有仓库需配置只读 GitHub 凭据"
                    ) from exc
                raise
        raise ValueError(f"Seeds 源 {source} 不存在")
