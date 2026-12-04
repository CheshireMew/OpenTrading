from __future__ import annotations

from datetime import datetime

from app.domain.market.index_catalog import IndexInstrument
from app.domain.market.index_fetch import IndexFetchResult
from app.infra.market_data.index_history_parsing import IndexHistoryParsing
from app.infra.market_data.index_source_catalog import IndexSourceBinding


class SinaIndexHistoryProvider(IndexHistoryParsing):
    def _fetch_frame(
        self,
        *,
        source_name: str,
        start_dt: datetime,
        end_dt: datetime,
        loader,
        loader_kwargs,
    ) -> IndexFetchResult:
        from app.infra.market_data.sdk_process import sdk_request
        return IndexFetchResult(**sdk_request("index-sina", {"source_name": source_name,
            "start": start_dt.isoformat(), "end": end_dt.isoformat(),
            "loader": loader, "loader_kwargs": loader_kwargs}))

    def _fetch_frame_direct(self, *, source_name, start_dt, end_dt, loader, loader_kwargs):
        try:
            import akshare as ak
        except ImportError:
            return IndexFetchResult(data=[], source=source_name)
        frame = getattr(ak, loader)(**loader_kwargs)
        return IndexFetchResult(
            data=self.frame_to_ohlcv(
                frame=frame,
                start_dt=start_dt,
                end_dt=end_dt,
                volume_field="volume",
            ),
            source=source_name,
        )

    def fetch_us_etf_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not instrument.pricing_symbol:
            return IndexFetchResult(data=[], source="sina_us_etf")
        return self._fetch_frame(
            source_name="sina_us_etf",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="stock_us_daily", loader_kwargs={"symbol": instrument.pricing_symbol},
        )

    def fetch_hk_etf_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not instrument.pricing_symbol:
            return IndexFetchResult(data=[], source="sina_hk_etf")
        return self._fetch_frame(
            source_name="sina_hk_etf",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="stock_hk_daily", loader_kwargs={"symbol": instrument.pricing_symbol, "adjust": ""},
        )

    def fetch_cn_etf_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not instrument.pricing_symbol:
            return IndexFetchResult(data=[], source="sina_cn_etf")
        return self._fetch_frame(
            source_name="sina_cn_etf",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="fund_etf_hist_sina", loader_kwargs={"symbol": instrument.pricing_symbol},
        )

    def fetch_hk_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not source.sina_hk_symbol:
            return IndexFetchResult(data=[], source="sina_hk")
        return self._fetch_frame(
            source_name="sina_hk",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="stock_hk_index_daily_sina", loader_kwargs={"symbol": source.sina_hk_symbol},
        )

    def fetch_cn_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not source.sina_cn_symbol:
            return IndexFetchResult(data=[], source="sina_cn")
        return self._fetch_frame(
            source_name="sina_cn",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="stock_zh_index_daily", loader_kwargs={"symbol": source.sina_cn_symbol},
        )

    def fetch_us_history(
        self,
        instrument: IndexInstrument,
        source: IndexSourceBinding,
        start_dt: datetime,
        end_dt: datetime,
    ) -> IndexFetchResult:
        if not source.sina_us_symbol:
            return IndexFetchResult(data=[], source="sina_us")
        return self._fetch_frame(
            source_name="sina_us",
            start_dt=start_dt,
            end_dt=end_dt,
            loader="index_us_stock_sina", loader_kwargs={"symbol": source.sina_us_symbol},
        )
