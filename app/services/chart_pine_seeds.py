import asyncio
from collections import OrderedDict
import hashlib
import json
import re
import time
from urllib.error import HTTPError, URLError

from app.contracts.chart_workspace import PineSeedData
from app.domain.market.pine_seeds import seed_metadata, seed_bars
from app.domain.serialization import StructuredDataError
from app.infra.executor import run_external_io
from app.infra.market_data.pine_seeds import PineSeedClient
from config import settings


class ChartPineSeeds:
    def __init__(self, client=None):
        self.client = client or PineSeedClient(
            settings.PINE_SEEDS_REPOSITORIES, "" if settings.PUBLIC_SITE else settings.PINE_SEEDS_GITHUB_TOKEN
        )
        self.cache, self.requests = OrderedDict(), {}

    async def load(self, source, symbol, end):
        if not re.fullmatch(r"seed_[a-z0-9_]{1,100}", source):
            raise ValueError("Seeds source 应为 seed_ 开头的仓库名")
        if not re.fullmatch(r"[A-Z0-9._]{1,42}", symbol):
            raise ValueError("Seeds symbol 仅接受大写字母、数字、点和下划线")
        identity = (source, symbol, min(end, int(time.time() * 1000)) // 86400000 * 86400000)
        cached = self.cache.get(identity)
        if cached and time.monotonic() - cached[0] < 3600:
            return cached[1]
        task = self.requests.get(identity)
        if task is None:

            async def read():
                try:
                    data = await run_external_io(lambda: self._load(*identity))
                except StructuredDataError as exc:
                    raise RuntimeError("Seeds 数据响应无效") from exc
                except (HTTPError, URLError, TimeoutError) as exc:
                    raise RuntimeError("Seeds 数据接口暂不可用，请稍后重试") from exc
                except (KeyError, TypeError, UnicodeError) as exc:
                    raise RuntimeError("Seeds 源文件格式无效") from exc
                self.cache[identity] = (time.monotonic(), data)
                while len(self.cache) > 8 or sum(len(item[1].bars) for item in self.cache.values()) > 32768:
                    self.cache.popitem(last=False)
                return data

            task = asyncio.create_task(read())
            self.requests[identity] = task

            def finished(done):
                self.requests.pop(identity, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(finished)
        return await asyncio.shield(task)

    def _load(self, source, symbol, end):
        info, csv, info_url, csv_url = self.client.fetch(source, symbol)
        metadata = seed_metadata(info, symbol)
        metadata.update(tickerid=source.upper() + ":" + symbol, prefix=source.upper())
        return PineSeedData(
            source=source,
            symbol=symbol,
            metadata=metadata,
            bars=seed_bars(csv, end),
            sources=[
                {
                    "provider": "Pine Seeds",
                    "symbol": source,
                    "url": info_url,
                    "snapshot_hash": hashlib.sha256(json.dumps(info, sort_keys=True).encode()).hexdigest(),
                },
                {
                    "provider": "Pine Seeds",
                    "symbol": symbol,
                    "url": csv_url,
                    "snapshot_hash": hashlib.sha256(csv).hexdigest(),
                },
            ],
            warnings=[
                "Seeds 按源文件的 EOD 日期收盘生效；文件没有历史发布日期，后续修订可能改变新运行，原快照重跑保留本次版本。"
            ],
        )

    async def close(self):
        await asyncio.gather(*self.requests.values(), return_exceptions=True)
