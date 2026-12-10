# Data Sources

OpenTrading uses a small set of public data sources. Runtime configuration lives in `.env`; application defaults live in `config/settings.py`.

Gold Reference Index (`binance:reference:XAUUSDT`) reuses Binance's public index-price candles and current index quote. It is a separate composite reference in USDT per troy ounce, not the perpetual's last traded or mark price, and carries no traded volume. Germany's DAX 40 (`index:index:DE_DAX`) reuses the existing Yahoo Finance index feed, with the Xetra session in Europe/Berlin and whole-hour candle alignment. NASDAQ 100 remains available through the existing index catalog. These feeds need no account, user API key or paid subscription; they are not labelled as OANDA or FXCM quotes. No broker credential form or additional exchange connection framework is introduced.

## Required

- Stock/ETF charts use Yahoo Finance's public chart/search endpoints directly, without a user API key. Supported venue calendars currently cover US listings, Shanghai/Shenzhen, Hong Kong and Xetra; listing type, exchange, quote currency and timezone are verified before loading. Source OHLC is split-adjusted, without applying the dividend-adjusted close column. Conservative intraday retention is 7 days for 1m, 60 days for other minute bars and 730 days for hourly bars. The chart labels these feeds as delayed and uses a 15-minute closing cutoff. Equity intraday history stays in the bounded chart memory cache: it is not presented as a permanent archive after source retention expires. Quote precision is explicitly an estimated display precision, not a verified exchange tick-size schedule. Search requests disable news results; news and event feeds are outside the requested scope.

- `DATABASE_URL`: the only database entrypoint. Local use supports SQLite or PostgreSQL; database preparation and migrations run through the launcher or `scripts.prepare_db`.
- Binance public APIs: spot, USD-M futures, and Web3 endpoints are configured by the `BINANCE_*` settings.
- All 20 index charts use Yahoo Finance's free native chart feed for delayed intraday candles. US benchmarks and ICE DXY also use native daily OHLC; VIX retains Cboe's daily archive, while Chinese/Hong Kong indices prefer Tencent's free, paged daily archive with the existing long-history fallbacks (including pre-launch back series). `HSTECH.HK` is the verified Hang Seng TECH index identity. Index charts use points, localized names and ticker badges; ETF research pricing remains separate. Weekly/monthly candles aggregate daily observations; 30m uses 15m and 4h uses hourly observations with matching candle boundaries. The shared adapter validates index identity/period, limits HTTP connections to 3 and the response cache to 32 entries/32,000 candles, and persists confirmed intraday history. Conservative rolling history windows are 29 days (1m), 59 days (other minutes) and 729 days (hourly); delayed status and limits are displayed with the instrument. No paid feeds are configured.
- Crypto candles and Bitcoin technical indicators use native public REST endpoints. The supported exchange gateways are `binance`, `binanceusdm`, and `okx`; they reuse bounded connection pools without loading exchange-wide market tables. Chart candles share the existing history store with research and CLI readers. Failed upstream reads remain errors and are never cached as an empty history boundary.

## Fallbacks

Fetched and confirmed index intraday source periods are saved automatically, including watch-quote minutes and hourly input for 4h aggregation. Saved history is read across database rows and existing lossless archives after upstream rolling windows expire. Backward chart pagination uses candle counts rather than stopping at an empty calendar window. The 32,000-candle memory cache budget does not expire or truncate durable history. This is acquisition-time persistence; it does not run a new unattended full-market collector or recover never-saved expired data.

- YFinance is used as a fallback for selected index price series.
- BaoStock and AkShare are used for China and Hong Kong index history where configured.
- Alternative.me provides Fear & Greed data.
- Mempool.space and DefiLlama provide selected on-chain and stablecoin liquidity inputs.

The Bitcoin section of Macro Signals collects on-chain, sentiment, and Bitcoin technical data. The former Macro indicator category was retired on 2026-10-17; its stored history is excluded from those indicator responses and their freshness checks. The separate Dollar Liquidity section uses the current market-history service with FRED and US Treasury sources. Latest FRED observations can use the public CSV feed without a key; complete vintage history requires `FRED_API_KEY`. Stock catalogs, index price history and benchmark currency conversion remain available without that key. Retired source snapshots are kept only in local archives and are not included in this repository.

Bitget Stock+ is Bitget's US stock and ETF service, separate from its tokenized stock and perpetual catalogs. Its documented static-information endpoint requires authorized market-data access and an explicit list of known symbols; it does not enumerate the full tradable universe. The application therefore reports this source as unverified, rather than treating all US-listed stocks as supported. Completing this source requires a verifiable official full catalog. See the [official Stock+ overview](https://www.bitget.com/legacy-docs/uta/stockplus/overview) and [static-information contract](https://www.bitget.com/legacy-docs/uta/stockplus/market/equity-etf/Get-Static-Info).

## Derivatives history

The chart workspace's Derivatives panel stores hourly Binance spot/perpetual candles, real taker volumes, open interest, funding settlements, premium/index candles, reported basis and long/short ratios in `binance_market_research_series`. CVD and price spreads are calculated from those saved source fields. Binance Vision supplies older metrics and daily/monthly candles/funding; imports validate the official SHA-256 and retain file manifests in the database. Empty early ratio fields and missing files remain gaps. Reported basis has a separate series from price-derived spreads. No liquidation feed or model-generated interpretation is added to this panel.

Opening a supported pair registers it for the existing background worker to continue collecting, including after the browser closes. The database restores those registrations on restart, and long gaps are recovered in bounded chunks. Saved rows have no expiry under the normal retention job. Data resides in the configured `DATABASE_URL`, locally for local operation and in the deployment database on a server; these databases do not automatically synchronize. A local instance can instead use `REMOTE_DATA_SERVER_URL` to read shared server responses into a separate bounded cache, refreshing at startup and every 30 minutes; see [the startup guide](GETTING_STARTED.md#本地读取服务器数据). History is imported when its dates are requested, rather than downloading every symbol's full archive in advance.

## Diagnostics

```powershell
.\venv\Scripts\python.exe -m scripts.diagnose_runtime
.\venv\Scripts\python.exe -m scripts.diagnose_runtime --external
```

The default command verifies local runtime construction. `--external` also calls public data APIs and may be slower or rate-limited.
