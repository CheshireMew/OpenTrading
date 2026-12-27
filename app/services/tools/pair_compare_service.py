from __future__ import annotations

from datetime import datetime, timedelta, timezone
from math import isfinite, sqrt

from app.domain.market.candles import current_candle_open_ms
from app.domain.market.constants import timeframe_to_milliseconds
from app.infra.executor import check_external_cancellation
from app.services.market.symbol_catalog import get_market_symbol_source, resolve_market_asset
from app.services.market.market_data_service import MarketDataService
from app.services.market.index_data_service import IndexDataService
from utils.logger import logger

MAX_COMPARE_POINTS = 150_000
WINDOW_ERROR = f"单条对比序列不能超过 {MAX_COMPARE_POINTS} 根 K 线，请缩短天数或选择更大周期"


class PairCompareService:
    def __init__(
        self,
        market_data_service: MarketDataService | None = None,
        index_data_service: IndexDataService | None = None,
    ) -> None:
        if market_data_service is None or index_data_service is None:
            raise ValueError("PairCompareService 需要显式注入 market_data_service 和 index_data_service")
        self.market_data_service = market_data_service
        self.index_data_service = index_data_service

    def compare_pairs(self, symbol_a: str, symbol_b: str, days: int = 7, timeframe: str = "1h") -> dict:
        try:
            resolved_a = self._resolve_symbol(symbol_a)
            resolved_b = self._resolve_symbol(symbol_b)
            resolved_timeframe = "1d" if resolved_a["asset_class"] == "index" or resolved_b["asset_class"] == "index" else timeframe
            logger.info(f"开始对比: {resolved_a['symbol']} vs {resolved_b['symbol']}, {days}天, 显示周期{resolved_timeframe}")

            base_timeframe = resolved_timeframe
            start_date, end_date = self._closed_history_window(days, base_timeframe)
            klines_a = self._fetch_history(resolved_a, start_date, end_date, base_timeframe)
            klines_b = self._fetch_history(resolved_b, start_date, end_date, base_timeframe)
            if not klines_a or not klines_b:
                return {"error": "获取数据失败"}

            aligned = self._align_timestamps(klines_a, klines_b)
            if not aligned["timestamps"]:
                return {"error": "数据时间戳无法对齐"}

            native = self._native_ratio(resolved_a, resolved_b, start_date, end_date, resolved_timeframe)
            if native is not None:
                ratio_ohlc, ratio_source = native
            else:
                sample_timeframe = "1d" if resolved_a["asset_class"] == "index" or resolved_b["asset_class"] == "index" else self._ratio_sample_timeframe(start_date, end_date, resolved_timeframe)
                samples_a, samples_b = klines_a, klines_b
                if sample_timeframe != resolved_timeframe:
                    samples_a = self._fetch_history(resolved_a, start_date, end_date, sample_timeframe)
                    samples_b = self._fetch_history(resolved_b, start_date, end_date, sample_timeframe)
                ratio_ohlc = self._calculate_ratio_ohlc(samples_a, samples_b, resolved_timeframe)
                ratio_source = {"ratio_price_basis": "sampled_open_close", "ratio_sample_timeframe": sample_timeframe}
            check_external_cancellation()
            available = {row["time"] for row in ratio_ohlc}
            rows_a = [row for row in aligned["data_a"] if int(row[0] / 1000) in available]
            rows_b = [row for row in aligned["data_b"] if int(row[0] / 1000) in available]
            available = {int(row[0] / 1000) for row in rows_a}
            ratio_ohlc = [row for row in ratio_ohlc if row["time"] in available]
            if not ratio_ohlc:
                return {"error": "比价 K 线与资产行情没有可对齐的时间段"}
            statistics = self._calculate_statistics(rows_a, rows_b)
            if len(ratio_ohlc) > 1:
                statistics["ratio_change_pct"] = round((ratio_ohlc[-1]["close"] / ratio_ohlc[0]["close"] - 1) * 100, 4)

            return {
                "symbol_a": resolved_a["symbol"],
                "symbol_b": resolved_b["symbol"],
                "data_a": self._format_for_chart(rows_a),
                "data_b": self._format_for_chart(rows_b),
                "ratio_ohlc": ratio_ohlc,
                "ratio_symbol": f"{resolved_a['symbol']}/{resolved_b['symbol']}",
                **ratio_source,
                "timeframe": resolved_timeframe,
                "relative_strength": statistics["excess_return_pct"],
                "statistics": statistics,
            }
        except ValueError as exc:
            logger.warning(f"资产对比参数无效: {exc}")
            return {"error": str(exc)}
        except Exception as exc:
            logger.exception(f"资产对比失败: {exc}")
            return {"error": "对比所需行情暂时不完整，请稍后重试"}

    def _native_ratio(self, left, right, start_date, end_date, timeframe):
        if left["asset_class"] != "crypto" or right["asset_class"] != "crypto":
            return None
        source_a, source_b = get_market_symbol_source(left["symbol"]), get_market_symbol_source(right["symbol"])
        if not source_a or not source_b or source_a.exchange_id != source_b.exchange_id or source_a.exchange_id not in {"binance", "okx"}:
            return None
        base_a, quote_a = source_a.symbol.split("/")
        base_b, quote_b = source_b.symbol.split("/")
        if quote_a != quote_b:
            return None
        try:
            gateway = self.market_data_service.symbol_routing.gateway_for_symbol(left["symbol"])
            for pair, inverse in ((f"{base_a}/{base_b}", False), (f"{base_b}/{base_a}", True)):
                if not gateway.has_spot_pair(pair):
                    continue
                venue = source_a.exchange_id
                market_id = f"{venue}:spot:{pair.replace('/', '-' if venue == 'okx' else '')}"
                rows = self._fetch_history({"asset_class": "crypto", "symbol": market_id}, start_date, end_date, timeframe)
                if not rows:
                    continue
                candles = self._format_for_chart(rows)
                if inverse:
                    for row in candles:
                        if not all(isfinite(row[key]) and row[key] > 0 for key in ("open", "high", "low", "close")):
                            raise ValueError("反向交易对价格无效")
                        row["open"], row["high"], row["low"], row["close"] = 1 / row["open"], 1 / row["low"], 1 / row["high"], 1 / row["close"]
                return candles, {"ratio_price_basis": "inverse_exchange_pair" if inverse else "exchange_pair",
                    "ratio_source_symbol": pair, "ratio_source_exchange": venue}
        except Exception as exc:
            logger.warning("原生比价交易对暂不可用，改用同步价格采样: %s", type(exc).__name__)
        return None

    @staticmethod
    def _ratio_sample_timeframe(start_date, end_date, timeframe):
        # Keep long API requests bounded; the page's <=90-day range uses 1m.
        span = (end_date - start_date).total_seconds() * 1000
        for candidate in ("1m", "5m", "15m", "1h", "4h", "1d"):
            interval = timeframe_to_milliseconds(candidate)
            if interval > timeframe_to_milliseconds(timeframe):
                break
            if span <= MAX_COMPARE_POINTS * interval:
                return candidate
        raise ValueError(WINDOW_ERROR)

    @staticmethod
    def validate_window(days: int, timeframe: str) -> None:
        if days * 86_400_000 > MAX_COMPARE_POINTS * timeframe_to_milliseconds(timeframe):
            raise ValueError(WINDOW_ERROR)

    @staticmethod
    def _closed_history_window(
        days: int,
        base_timeframe: str,
        *,
        now: datetime | None = None,
    ) -> tuple[datetime, datetime]:
        """Return an aligned range whose right edge excludes the open candle."""
        interval_ms = timeframe_to_milliseconds(base_timeframe)
        if interval_ms <= 0:
            raise ValueError("对比基础周期配置无效")
        PairCompareService.validate_window(days, base_timeframe)
        current = now or datetime.now(timezone.utc)
        current_ms = int(current.timestamp() * 1000)
        end_ms = current_candle_open_ms(current_ms, base_timeframe)
        end_date = datetime.fromtimestamp(end_ms / 1000, timezone.utc)
        start_ms = current_candle_open_ms(int((end_date - timedelta(days=days)).timestamp() * 1000), base_timeframe)
        if end_ms - start_ms > MAX_COMPARE_POINTS * interval_ms:
            raise ValueError(WINDOW_ERROR)
        return datetime.fromtimestamp(start_ms / 1000, timezone.utc), end_date

    def _resolve_symbol(self, symbol: str) -> dict[str, str]:
        resolved = resolve_market_asset(symbol)
        if not resolved:
            raise ValueError(f"无效标的 {symbol}")
        if resolved["asset_class"] == "cash":
            raise ValueError(f"标的不支持对比 {symbol}")
        return resolved

    def _fetch_history(
        self,
        resolved: dict[str, str],
        start_date: datetime,
        end_date: datetime,
        base_timeframe: str,
    ) -> list[list[float]]:
        check_external_cancellation()
        if resolved["asset_class"] == "index":
            result = self.index_data_service.get_history(
                symbol=resolved["symbol"],
                timeframe="1d",
                start_date=start_date.strftime("%Y-%m-%d"),
                end_date=(end_date - timedelta(milliseconds=1)).strftime("%Y-%m-%d"),
            )
            if not result.coverage.complete:
                raise ValueError("指数交易日历史行情不完整")
            return [
                [point.timestamp, point.open, point.high, point.low, point.close, point.volume]
                for point in result.data
            ]
        return self.market_data_service.load_ohlcv_range(
            resolved["symbol"],
            base_timeframe,
            start_date,
            end_date - timedelta(milliseconds=1),
        ).require_complete(symbol=resolved["symbol"], timeframe=base_timeframe)

    def _aggregate_klines(self, klines: list[list[float]], target_timeframe: str) -> list[list[float]]:
        interval_ms = timeframe_to_milliseconds(target_timeframe)
        if interval_ms <= 0:
            return klines
        aggregated: list[list[float]] = []
        current_bucket: list[float] | None = None
        for i, (ts, open_price, high, low, close, volume) in enumerate(klines):
            if i % 1024 == 0:
                check_external_cancellation()
            bucket_start = current_candle_open_ms(int(ts), target_timeframe)
            if current_bucket is None or current_bucket[0] != bucket_start:
                if current_bucket:
                    aggregated.append(current_bucket)
                current_bucket = [bucket_start, open_price, high, low, close, volume]
                continue
            current_bucket[2] = max(current_bucket[2], high)
            current_bucket[3] = min(current_bucket[3], low)
            current_bucket[4] = close
            current_bucket[5] += volume
        if current_bucket:
            aggregated.append(current_bucket)
        return aggregated

    def _align_timestamps(self, klines_a: list[list[float]], klines_b: list[list[float]]) -> dict[str, list]:
        check_external_cancellation()
        dict_a = {row[0]: row for row in klines_a}
        dict_b = {row[0]: row for row in klines_b}
        common_ts = sorted(set(dict_a.keys()) & set(dict_b.keys()))
        return {
            "timestamps": common_ts,
            "data_a": [dict_a[ts] for ts in common_ts],
            "data_b": [dict_b[ts] for ts in common_ts],
        }

    def _format_for_chart(self, klines: list[list[float]]) -> list[dict[str, float]]:
        check_external_cancellation()
        return [
            {
                "time": int(row[0] / 1000),
                "open": row[1],
                "high": row[2],
                "low": row[3],
                "close": row[4],
            }
            for row in klines
        ]

    def _calculate_ratio_ohlc(self, klines_a: list[list[float]], klines_b: list[list[float]], timeframe: str = "1h") -> list[dict[str, float]]:
        aligned = self._align_timestamps(klines_a, klines_b)
        samples = []
        for i, (left, right) in enumerate(zip(aligned["data_a"], aligned["data_b"])):
            if i % 1024 == 0:
                check_external_cancellation()
            if not all(isfinite(row[key]) and row[key] > 0 for row in (left, right) for key in (1, 4)):
                raise ValueError("比价采样价格无效")
            opening, closing = left[1] / right[1], left[4] / right[4]
            # Only same-timestamp open/close observations are known. Independent
            # highs/lows are not simultaneous and must not invent ratio wicks.
            samples.append([left[0], opening, max(opening, closing), min(opening, closing), closing, 0])
        return self._format_for_chart(self._aggregate_klines(samples, timeframe))

    @staticmethod
    def _calculate_statistics(klines_a: list[list[float]], klines_b: list[list[float]]) -> dict[str, float | int | None]:
        check_external_cancellation()
        closes_a = [float(row[4]) for row in klines_a]
        closes_b = [float(row[4]) for row in klines_b]
        aligned_points = min(len(closes_a), len(closes_b))
        if aligned_points < 2 or not closes_a[0] or not closes_b[0]:
            return {
                "aligned_points": aligned_points,
                "symbol_a_return_pct": None,
                "symbol_b_return_pct": None,
                "excess_return_pct": None,
                "return_correlation": None,
                "ratio_change_pct": None,
            }

        return_a = (closes_a[-1] / closes_a[0] - 1) * 100
        return_b = (closes_b[-1] / closes_b[0] - 1) * 100
        ratio_start = closes_a[0] / closes_b[0] if closes_b[0] else None
        ratio_end = closes_a[-1] / closes_b[-1] if closes_b[-1] else None
        periodic_a = [current / previous - 1 for previous, current in zip(closes_a, closes_a[1:]) if previous]
        periodic_b = [current / previous - 1 for previous, current in zip(closes_b, closes_b[1:]) if previous]
        correlation = PairCompareService._correlation(periodic_a, periodic_b)
        return {
            "aligned_points": aligned_points,
            "symbol_a_return_pct": round(return_a, 4),
            "symbol_b_return_pct": round(return_b, 4),
            "excess_return_pct": round(return_a - return_b, 4),
            "return_correlation": round(correlation, 4) if correlation is not None else None,
            "ratio_change_pct": round((ratio_end / ratio_start - 1) * 100, 4)
            if ratio_start and ratio_end is not None
            else None,
        }

    @staticmethod
    def _correlation(left: list[float], right: list[float]) -> float | None:
        count = min(len(left), len(right))
        if count < 2:
            return None
        left = left[:count]
        right = right[:count]
        left_mean = sum(left) / count
        right_mean = sum(right) / count
        numerator = sum((a - left_mean) * (b - right_mean) for a, b in zip(left, right))
        left_variance = sum((value - left_mean) ** 2 for value in left)
        right_variance = sum((value - right_mean) ** 2 for value in right)
        denominator = sqrt(left_variance * right_variance)
        return numerator / denominator if denominator else None
