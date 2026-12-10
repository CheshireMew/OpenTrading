"""Write bounded history pages without retaining full input in the API process."""

import json
from config import settings
from app.domain.market.candles import candle_count_between


def check_range(request, *, continuous=True):
    if (
        continuous
        and candle_count_between(request.start, request.end - 1, request.timeframe) > settings.PINE_RUN_MAX_BARS
    ):
        raise ValueError(f"回测输入超过 {settings.PINE_RUN_MAX_BARS:,} 根，请缩短日期区间或使用更长周期")


class PineInputSpool:
    def __init__(self, folder):
        self.path = folder / "bars.ndjson"
        self.count = self.size = 0
        self.first = self.last = None

    def append(self, bars):
        if self.count + len(bars) > settings.PINE_RUN_MAX_BARS:
            raise ValueError(f"回测输入超过 {settings.PINE_RUN_MAX_BARS:,} 根，请缩短日期区间或使用更长周期")
        encoded = "".join(
            json.dumps(bar.model_dump(), ensure_ascii=False, separators=(",", ":")) + "\n" for bar in bars
        ).encode("utf-8")
        if self.size + len(encoded) > settings.PINE_RUN_MAX_INPUT_BYTES:
            raise ValueError("回测输入超过内存预算，请缩短日期区间或使用更长周期")
        with self.path.open("ab" if self.count else "wb") as stream:
            stream.write(encoded)
        self.size += len(encoded)
        self.count += len(bars)
        if bars:
            self.first = self.first or bars[0]
            self.last = bars[-1]
