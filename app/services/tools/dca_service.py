from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from app.contracts.tools import validate_dca_options
from app.infra.executor import check_external_cancellation
from app.services.market.symbol_catalog import get_market_symbol_source, resolve_market_asset
from app.services.market.market_data_service import MarketDataService
from app.services.market.index_data_service import IndexDataService
from app.services.sentiment_service import SentimentService
from config import settings
from utils.logger import logger
from utils.time import now_in_timezone, to_utc


def resolve_dca_asset(symbol: str) -> dict[str, str]:
    asset = resolve_market_asset(symbol)
    if not asset or asset["asset_class"] == "cash":
        raise ValueError("无效标的")
    if asset["asset_class"] == "crypto":
        source = get_market_symbol_source(symbol)
        if source is None or source.exchange_id == "binanceusdm" or not source.symbol.endswith("/USDT"):
            raise ValueError("加密资产定投仅支持 USDT 计价的现货交易对")
    return asset


class DCAService:
    def __init__(
        self,
        market_data_service: MarketDataService | None = None,
        sentiment_service: SentimentService | None = None,
        index_data_service: IndexDataService | None = None,
    ) -> None:
        if market_data_service is None or sentiment_service is None or index_data_service is None:
            raise ValueError("DCAService 需要显式注入 market_data_service、sentiment_service 和 index_data_service")
        self.market_data_service = market_data_service
        self.sentiment_service = sentiment_service
        self.index_data_service = index_data_service

    def calculate_dca(
        self,
        *,
        symbol: str,
        start_date_str: str,
        end_date_str: str | None,
        daily_investment: float,
        target_time_str: str = "23:00",
        timezone: str = "Asia/Shanghai",
        strategy: str = "standard",
        strategy_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        try:
            validate_dca_options(timezone, strategy_params or {}, strategy)
            resolved_asset = resolve_dca_asset(symbol)
        except ValueError as exc:
            return {"error": str(exc)}
        try:
            from app.services.tools.dca_calculator import prepare_dca_dataset, simulate_dca_schedule

            target_h, target_m = map(int, target_time_str.split(":"))
            if not 0 <= target_h <= 23 or target_m != 0:
                return {"error": "小时行情定投仅支持整点执行，请选择 HH:00"}
            now_local = now_in_timezone(timezone)

            start_dt_local = datetime.strptime(start_date_str, "%Y-%m-%d")
            current_end = not end_date_str
            if end_date_str:
                end_dt_local = datetime.strptime(end_date_str, "%Y-%m-%d")
                if end_dt_local.date() == now_local.date():
                    current_end = True
                    end_dt_local = now_local.replace(tzinfo=None)
                else:
                    end_dt_local = end_dt_local + timedelta(days=1, milliseconds=-1)
            else:
                end_dt_local = now_local.replace(tzinfo=None)

            if not settings.PUBLIC_SITE:
                logger.info(
                    f"计算定投: {symbol}, 日投 {daily_investment}, {start_dt_local} - {end_dt_local} (Local), 时区 {timezone}"
                )

            buffer_days = {
                "ema_deviation": settings.DCA_INDICATOR_BUFFER_DAYS + 1,
                "rsi_dynamic": 16,
                "ahr999": settings.DCA_MA_PERIOD + 1,
            }.get(strategy, 0)
            fetch_start_utc = to_utc(start_dt_local - timedelta(days=buffer_days), timezone)
            fetch_end_utc = to_utc(end_dt_local, timezone)
            if current_end:
                fetch_end_utc = fetch_end_utc.replace(minute=0, second=0, microsecond=0)
            normalized_symbol = resolved_asset["symbol"]
            is_index = resolved_asset["asset_class"] == "index"
            if is_index and strategy in {"ahr999", "fear_greed"}:
                return {"error": "指数定投不支持 AHR999 或恐惧贪婪策略"}
            if is_index:
                index_pricing = self.index_data_service.get_pricing_history(
                    symbol=normalized_symbol,
                    timeframe="1d",
                    start_date=fetch_start_utc.strftime("%Y-%m-%d"),
                    end_date=fetch_end_utc.strftime("%Y-%m-%d"),
                )
                if not index_pricing.coverage.complete:
                    raise ValueError("指数交易日历史行情不完整")
                klines = [
                    [point.timestamp, point.open, point.high, point.low, point.close, point.volume]
                    for point in index_pricing.data
                ]
            else:
                klines = self.market_data_service.load_ohlcv_range(
                    normalized_symbol,
                    "1h",
                    fetch_start_utc,
                    fetch_end_utc,
                ).require_complete(symbol=normalized_symbol, timeframe="1h")
            if not klines:
                return {"error": "该时间段无数据"}

            check_external_cancellation()
            target_klines = prepare_dca_dataset(
                klines,
                timezone=timezone,
                start_dt_local=start_dt_local,
                target_hour=None if is_index else target_h,
                strategy=strategy,
            )
            if not is_index:
                target_klines = target_klines[target_klines["local_dt"] <= end_dt_local.replace(tzinfo=now_local.tzinfo)]

            sentiment_map: dict[str, int] = {}
            if strategy == "fear_greed" and not target_klines.empty:
                # Each decision may only see the previous UTC day's publication.
                decisions = target_klines["datetime"]
                def observation_day(stamp):
                    return (stamp.normalize() - timedelta(days=1)).tz_localize(None).to_pydatetime()
                sentiment_map = self.sentiment_service.get_sentiment_history(
                    observation_day(decisions.min()), observation_day(decisions.max()) + timedelta(days=1, microseconds=-1)
                )

            check_external_cancellation()
            history, total_invested, total_coins = simulate_dca_schedule(
                target_klines,
                daily_investment=daily_investment,
                strategy=strategy,
                strategy_params=strategy_params,
                sentiment_map=sentiment_map,
            )

            if not history:
                return {"error": "无符合时间的数据点 (可能数据太短)"}

            uses_synthetic_btc_history = (
                not is_index
                and normalized_symbol == "BTC/USDT"
                and "timestamp" in target_klines.columns
                and not target_klines.empty
                and int(target_klines["timestamp"].min()) < settings.BTC_SYNTHETIC_HISTORY_CUTOFF_TS
            )

            if is_index or not current_end:
                current_price = klines[-1][4]
            else:
                try:
                    latest = self.market_data_service.get_recent_candle_snapshot(normalized_symbol, "1m", limit=1)
                    if not latest.rows or not latest.fresh(int(datetime.now().timestamp() * 1000), settings.MARKET_QUOTE_MAX_AGE_SECONDS):
                        raise ValueError("当前报价已过期")
                    current_price = float(latest.rows[-1][4])
                except Exception as exc:
                    logger.warning(f"无法取得有效报价，暂不生成当前估值: {exc}")
                    return {"error": "当前报价不可用，无法计算当前持仓价值，请稍后重试"}

            final_value = total_coins * current_price
            profit_loss = final_value - total_invested
            gross = history[-1]["gross_invested"]
            roi_percent = profit_loss / gross * 100 if gross > 0 else None
            return {
                "symbol": normalized_symbol,
                "asset_class": "index" if is_index else "crypto",
                "price_basis": "proxy_etf" if is_index else "spot",
                "execution_price_basis": "daily_close" if is_index else "hour_open",
                "pricing_symbol": index_pricing.pricing_symbol if is_index else normalized_symbol,
                "pricing_name": index_pricing.pricing_name if is_index else normalized_symbol,
                "pricing_currency": index_pricing.pricing_currency if is_index else "USDT",
                "data_quality": (
                    "index_proxy"
                    if is_index
                    else "synthetic_and_exchange_proxy"
                    if uses_synthetic_btc_history
                    else "exchange"
                ),
                "start_date": start_date_str,
                "end_date": end_dt_local.strftime("%Y-%m-%d"),
                "target_time": target_time_str,
                "total_days": len(history),
                "total_invested": round(total_invested, 2),
                "gross_invested": round(gross, 2),
                "total_withdrawn": round(history[-1]["total_withdrawn"], 2),
                "final_value": round(final_value, 2),
                "total_coins": round(total_coins, 6),
                "roi": round(roi_percent, 2) if roi_percent is not None else None,
                "average_cost": round(history[-1]["avg_cost"], 2),
                "profit_loss": round(profit_loss, 2),
                "current_price": current_price,
                "history": history,
            }
        except Exception as exc:
            logger.error(f"DCA Error: {exc}", exc_info=True)
            return {"error": "定投所需行情暂时不完整，请稍后重试"}
