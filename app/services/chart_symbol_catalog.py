"""Refresh and resolve venue listings independently."""

from __future__ import annotations
import asyncio
from decimal import Decimal
import re
import time
from app.contracts.chart_workspace import ChartSymbol
from app.domain.market.index_catalog import INDEX_CATALOG
from app.domain.market.symbol_catalog import is_binance_perpetual
from app.services.chart_daily_history import daily_chart_symbols
from app.services.chart_custom_intervals import interval_symbol
from config import settings
from utils.logger import logger
from app.services.chart_index_catalog import index_symbol
from app.services.chart_gold_reference import GOLD_REFERENCE_ID, gold_reference_symbol
from app.services.chart_equity_market import equity_key
from app.domain.market.web3_chains import WEB3_CHAIN_BY_PLATFORM, is_web3_address
from app.services.chart_feeds import ChartFeeds
from app.services.market.binance_market_pairs import price_tick, trading_listings


TIMEFRAMES = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"]


class SymbolCatalog:
    def __init__(self, feeds: ChartFeeds):
        self.feeds = feeds
        self.catalog: dict[str, ChartSymbol] = {}
        self.catalog_at = 0.0
        self._static_catalog_ready = False
        self._catalog_checked: dict[str, tuple[float, bool]] = {}
        self._catalog_tasks: dict[str, asyncio.Task] = {}
        self._closed = False

    async def close(self):
        self._closed = True
        tasks = list(self._catalog_tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _static_symbols(self):
        if self._static_catalog_ready:
            return
        self._static_catalog_ready = True
        self.catalog.setdefault(GOLD_REFERENCE_ID, gold_reference_symbol())
        for info in self.feeds.equities.defaults():
            self.catalog.setdefault(info.id, info)
        for symbol in INDEX_CATALOG:
            info = index_symbol(symbol)
            self.catalog.setdefault(info.id, info)
        if self.feeds.daily_history is not None:
            for item in daily_chart_symbols():
                self.catalog.setdefault(item.id, item)

    def _binance_venues(self):
        venues = ("binance:spot", "binance:usdm")
        if getattr(self.feeds.binance, "coinm_client", None) is not None:
            venues += ("binance:coinm",)
        if self.feeds.onchain:
            venues += ("binance:alpha",)
        return venues

    def _refresh_catalogs(self):
        venues = self._binance_venues() + ("okx:spot",) + (("web3",) if self.feeds.onchain else ())
        if self.feeds.hyperliquid is not None:
            venues += ("hyperliquid:spot", "hyperliquid:usdm")
        self._refresh_venues(venues)

    def _refresh_venues(self, venues: tuple[str, ...]):
        self._static_symbols()
        if self._closed:
            return
        now = time.time()
        # Explicitly injected verified catalogs retain the same TTL as before.
        if not self._catalog_checked and self.catalog_at and now - self.catalog_at < 600:
            return
        for venue in venues:
            checked, success = self._catalog_checked.get(venue, (0, False))
            if venue in self._catalog_tasks or now - checked < (600 if success else 30):
                continue

            async def refresh(identity=venue):
                try:
                    async with asyncio.timeout(settings.MARKET_REQUEST_TIMEOUT_SECONDS):
                        await self._load_catalog(identity)
                except TimeoutError:
                    self._catalog_checked[identity] = (time.time(), False)
                    logger.warning("Chart symbol catalog %s timed out", identity)

            task = asyncio.create_task(refresh(), name=f"chart-symbols:{venue}")
            self._catalog_tasks[venue] = task

            def finished(completed, identity=venue):
                if self._catalog_tasks.get(identity) is completed:
                    self._catalog_tasks.pop(identity, None)
                if not completed.cancelled():
                    completed.exception()

            task.add_done_callback(finished)

    async def _load_catalog(self, venue):
        try:
            collected = {}
            if venue == "binance:alpha":
                collected = await self.feeds.onchain.alpha_catalog()
            elif venue == "web3":
                collected = await self.feeds.onchain.web3_catalog()
            elif venue.startswith("hyperliquid:"):
                collected = await self.feeds.hyperliquid.catalog(venue.split(":")[1])
            elif venue.startswith("binance:"):
                market = venue.split(":")[1]
                listings = await trading_listings(self.feeds.binance_client(market), market)
                for row in listings.values():
                    quote = row["quoteAsset"]
                    tick = price_tick(row)
                    if not tick or not row.get("baseAsset"):
                        continue
                    filters = {f["filterType"]: f for f in row.get("filters", [])}
                    step = float(filters.get("LOT_SIZE", {}).get("stepSize", 1))
                    minmove, pricescale = Decimal(str(tick)).as_integer_ratio()
                    key = f"binance:{market}:{row['symbol']}"
                    name = f"{row['baseAsset']}/{quote}"
                    contract = {}
                    if market != "spot":
                        delivery = not is_binance_perpetual(row.get("contractType"))
                        contract = {"contract_type": row.get("contractType"), "is_delivery": delivery}
                        if delivery:
                            name += " " + row["symbol"].rsplit("_", 1)[-1]
                            contract["delivery_date"] = row.get("deliveryDate")
                        if market == "coinm":
                            contract["contract_size"] = row.get("contractSize")
                    collected[key] = ChartSymbol(
                        id=key,
                        symbol=row["symbol"],
                        name=name,
                        exchange="binance",
                        market=market,
                        currency=quote,
                        timeframes=["1s", *TIMEFRAMES] if market == "spot" else TIMEFRAMES,
                        metadata={
                            "mintick": tick,
                            "minmove": minmove,
                            "pricescale": pricescale,
                            "pointvalue": 1,
                            "mincontract": step,
                            "basecurrency": row["baseAsset"],
                            **contract,
                            **(
                                {"tick_timeframes": ["1T", "10T", "100T", "1000T"], "tick_history_bars": 40000}
                                if market == "spot"
                                else {}
                            ),
                        },
                    )
            else:
                row = await self.feeds.http.okx_symbol("OKB-USDT")
                tick = float(row["tickSz"])
                key = "okx:spot:OKB-USDT"
                collected[key] = ChartSymbol(
                    id=key,
                    symbol="OKB-USDT",
                    name="OKB/USDT",
                    exchange="okx",
                    market="spot",
                    currency="USDT",
                    timeframes=TIMEFRAMES,
                    metadata={
                        "mintick": tick,
                        "minmove": 1,
                        "pricescale": round(1 / tick),
                        "pointvalue": 1,
                        "mincontract": float(row["lotSz"]),
                        "basecurrency": "OKB",
                    },
                )
            self.catalog = {
                **{key: info for key, info in self.catalog.items() if not key.startswith(venue + ":")},
                **collected,
            }
            self.catalog_at = time.time()
            self._catalog_checked[venue] = (self.catalog_at, True)
        except Exception as exc:
            # A failure retains only this venue's last verified metadata. Other
            # venues publish independently and never wait behind its timeout.
            self._catalog_checked[venue] = (time.time(), False)
            logger.warning("Chart symbol catalog %s unavailable: %s", venue, type(exc).__name__)

    async def symbols(self, *, wait_for_refresh: bool = False) -> list[ChartSymbol]:
        self._refresh_catalogs()
        pending = set(self._catalog_tasks.values())
        if wait_for_refresh:
            # Background browser refreshes need the completed snapshot. A
            # cancelled visitor must not cancel shared exchange acquisition.
            await asyncio.gather(*(asyncio.shield(task) for task in pending))
        while pending and not any(info.market in {"spot", "usdm", "coinm", "alpha", "web3"} for info in self.catalog.values()):
            _, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
        return [interval_symbol(info) for info in self.catalog.values()]

    async def wait_for_listing(self, venue: str):
        task = self._catalog_tasks.get(venue)
        if task is not None:
            await asyncio.shield(task)

    async def resolve(self, key: str) -> ChartSymbol:
        venue = "web3" if key.startswith("web3:") else ":".join(key.split(":")[:2])
        # Opening a specific chart only needs that venue's directory.
        if venue in self._binance_venues() or (
            venue in {"hyperliquid:spot", "hyperliquid:usdm"} and self.feeds.hyperliquid is not None
        ):
            self._refresh_venues((venue,))
        else:
            self._refresh_catalogs()
        if equity_key(key) is not None:
            info = await self.feeds.equities.resolve(key)
            self.catalog[info.id] = info
            return interval_symbol(info)
        if key not in self.catalog:
            await self.wait_for_listing(venue)
        if key not in self.catalog and self.feeds.onchain is not None and key.startswith("web3:"):
            info = await self.feeds.onchain.resolve_web3(key)
            self.catalog[info.id] = info
            return info
        if key not in self.catalog:
            raise ValueError("品种不可用或交易所元数据尚未加载，请重试")
        return interval_symbol(self.catalog[key])

    async def _binance_matches(self, query: str) -> list[ChartSymbol]:
        # Match complete exchange codes without guessing a list of quote currencies.
        raw = query.strip().upper()
        if ":" in raw and not raw.startswith("BINANCE:"):
            return []
        qualified = raw.startswith("BINANCE:")
        value = raw.removeprefix("BINANCE:")
        perpetual = value.endswith(".P")
        code = re.sub(r"[\s/_-]", "", value.removesuffix(".P"))
        if not code or not qualified and not code.isalnum():
            return []
        if getattr(self.feeds.binance, "spot", None) is not None:
            venues = self._binance_venues()
            self._refresh_venues(venues)
            await asyncio.gather(*(self.wait_for_listing(v) for v in venues if v not in self._catalog_checked))
        matches = []
        for info in self.catalog.values():
            if info.exchange != "binance" or info.market not in {"spot", "usdm", "coinm", "alpha"}:
                continue
            if info.id.upper() == raw:
                return [interval_symbol(info)]
            is_perp = info.market in {"usdm", "coinm"} and not info.metadata.get("is_delivery")
            if perpetual and not is_perp:
                continue
            if qualified and not perpetual and info.market != "spot" and (
                info.symbol.upper() != value or info.market == "usdm" and is_perp
            ):
                continue
            if code in (info.symbol.upper().replace("_", ""), re.sub(r"[\s/_-]", "", info.name.upper())):
                matches.append(interval_symbol(info))
        return sorted(matches, key=lambda item: (item.market != "spot", item.id))

    async def search_symbols(self, query: str) -> list[ChartSymbol]:
        parts = query.strip().split(":", 1)
        address = parts[-1]
        platforms = [parts[0].lower()] if len(parts) == 2 else list(WEB3_CHAIN_BY_PLATFORM)
        onchain = (len(parts) == 2 and parts[0].lower() in WEB3_CHAIN_BY_PLATFORM) or any(
            platform in WEB3_CHAIN_BY_PLATFORM and is_web3_address(address, platform) for platform in platforms
        )
        if onchain:
            if self.feeds.onchain is None:
                raise ValueError("链上行情服务尚未就绪")
            found = await self.feeds.onchain.search(query)
        else:
            pairs = await self._binance_matches(query)
            if pairs:
                return pairs
            found = await self.feeds.equities.search(query)
        self.catalog.update({info.id: info for info in found})
        return found
