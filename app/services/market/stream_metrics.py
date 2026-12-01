"""Bounded interval summaries: no per-tick log traffic or price payloads."""
import json
import time

from utils.logger import logger


class StreamMetrics:
    def __init__(self, stage: str, **identity):
        self.stage, self.identity = stage, identity
        self.next_log = 0.0
        self.count = self.total = self.maximum = self.dropped = 0

    def observe(self, elapsed_ms: float, *, dropped: int = 0):
        self.count += 1
        self.total += max(0, elapsed_ms)
        self.maximum = max(self.maximum, elapsed_ms)
        self.dropped += dropped
        if time.monotonic() >= self.next_log:
            self.flush()
            self.next_log = time.monotonic() + 30

    def flush(self):
        if not self.count:
            return
        logger.info("market_stream_sample %s", json.dumps({
            "stage": self.stage, **self.identity, "count": self.count,
            "mean_ms": round(self.total / self.count, 2), "max_ms": round(self.maximum, 2),
            "dropped": self.dropped,
        }, separators=(",", ":")))
        self.count = self.total = self.maximum = self.dropped = 0
