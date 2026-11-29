# 美元流动性与历史数据命令

OpenTrading 的「美元流动性」位于「宏观信号」的美元流动性分区，地址为 `/indicators/macro-signals/dollar-liquidity`，原 `/indicators/market-data` 地址会跳转到这里。页面展示由 FRED 和美国财政部公开数据计算的压力分位、历史曲线、变化驱动和分组指标。后台进程默认每四小时刷新一次，页面也支持手动刷新。跨资产历史数据可通过命令行查询。

点击指标名称或趋势小图可打开详细历史图。`GET /api/v1/signal-lab/liquidity/indicator?indicator_id=TGA&days=365` 按单项返回所选区间的完整观测，包含原始单位和数据日期；使用已有数据库及相同的派生公式，不拉取上游数据或重算综合分数。概览仍保留最近 50 点，避免列表加载完整历史。

## 图表行情共享

K 线在浏览器内使用 Vela 绘制，普通技术指标在浏览器计算。主工作台、币安和 Web3 详情复用同一个浏览器 WebSocket；同一完整标的身份与周期只订阅一次，图表各自持有引用，隐藏或关闭后释放普通行情订阅。明确需要的订单报价订阅和后台警报监控独立保留。Web3 切换周期只切换图表，不再重复请求代币详情与审计信息。

API 进程按完整标的身份和周期共享上游行情任务，最后一个订阅释放后停止任务。历史读取合并相同的在途请求，取消一个读取者不会中断其他读取者，全部取消后停止未完成读取。浏览器和 API 的结果缓存均限制为最多 64 条目、32,000 根 K 线；已收盘历史复用 30 分钟，最新或空结果只复用 2 秒，最新结果不跨分钟复用。现货、合约、交易所、链与地址、周期及历史截止时间分别隔离。长历史继续复用共享 K 线存储，只补齐缺口；重连后补历史不能触发实时成交。

资产对比直接使用计算结果的 OHLC，优先读取交易所原生币对；没有对应市场时按既定采样规则计算比价。三图缩放、放大和主题切换只更新浏览器视图。

## 命令行

在 OpenTrading 目录下使用同一 Python 环境运行 `python -m scripts.market_data_cli`。行情与流动性代码已并入主项目的领域、数据源、存储和服务层，CLI、API 与后台使用同一份应用配置和数据库。标准日线合同仍为 `signal-lab.history.v1`，保持已有调用和历史快照兼容；标准输出为一个 JSON 文档。完整历史存为 Parquet，结果中的 `status` 和 `coverage.complete` 表明覆盖情况。

```powershell
.\venv\Scripts\python.exe -m scripts.market_data_cli instruments resolve "贵州茅台"
.\venv\Scripts\python.exe -m scripts.market_data_cli prices history --instrument 600519.SH --period 5y
.\venv\Scripts\python.exe -m scripts.market_data_cli prices history --instrument AAPL.US --period 6mo --basis both --cache-only
.\venv\Scripts\python.exe -m scripts.market_data_cli prices point --instrument SPY.US --date 2024-06-30
.\venv\Scripts\python.exe -m scripts.market_data_cli prices compare --instrument SPY.US --instrument QQQ.US --period 5y
.\venv\Scripts\python.exe -m scripts.market_data_cli prices verify --instrument 00700.HK --period 5y
.\venv\Scripts\python.exe -m scripts.market_data_cli macro history --series FRED:DGS10 --period 5y
```

`prices update` 用于增量更新。`prices snapshots` 可以导出、检查和导入离线快照。`prices datasets build` 支持批量构建分区数据集，`prices indicators materialize` 保存版本化技术指标产物。`instruments classifications` 支持导入和查询按日期生效的分类。`data liquidity-sync` 和 `jobs status` 可在命令行刷新和检查流动性数据。

加密货币分钟行情使用共享 K 线入口，结果写入与图表相同的 `klines`，重复执行时只补缺口。默认同步 15 分钟行情，小时线由共享规则合成，不另存重复行情。现货和永续合约分别保存，未收盘 K 线不会作为确认历史写入。命令输出 `opentrading.crypto-sync.v1` JSON，包含缓存、新下载数量和缺口；未完成时退出码为 1，重新运行可继续补齐。

```powershell
.\venv\Scripts\python.exe -m scripts.market_data_cli data crypto-sync --symbol BTC/USDT --start 2026-01-01T00:00:00Z --end 2026-02-01T00:00:00Z
.\venv\Scripts\python.exe -m scripts.market_data_cli data crypto-sync --symbol BTC/USDT:PERPETUAL --start 2026-01-01T00:00:00Z --end 2026-02-01T00:00:00Z
```

跨资产日线快照继续用于保存可复现的历史证据，不承担另一套分钟行情缓存。

旧版命令留下的分钟和小时快照会在同步时优先用于填补共享缓存缺口，不覆盖共享缓存中已有的行情修正，也不删除原始快照。

`data index-sync` 将现有 19 个指数的免费真实历史保存到同一份图表数据库，默认补充源可提供的日线及盘中历史。`--symbol`、`--timeframe` 可以重复指定；日线按正式发布日期截断，分钟和小时线受上游当前可下载范围限制。发布前的回溯数据不下载，旧缓存中的这部分也不会显示。仅保存已收盘且越过 15 分钟延迟的盘中 K 线；已有完整 OHLC 保留，缺少 OHLC 的记录在来源确实提供时修复。周、月线读取已存日线聚合，30 分钟及 4 小时线保存聚合结果及对应基础周期。

```powershell
.\venv\Scripts\python.exe -m scripts.market_data_cli data index-sync
.\venv\Scripts\python.exe -m scripts.market_data_cli data index-sync --symbol HK_HSTECH --timeframe 1d
```

命令标准输出为 `opentrading.index-sync.v1` JSON，进度写入标准错误。结果中的 `added`、`repaired`、`first`、`last` 表示实际持久化情况；`saved` 表示这次请求已处理，不能解释为覆盖了所有历史。日线另列交易日缺口和仅收盘数量，日历不支持的旧日期明确列出 `calendar_error`；请求失败时退出码为 1，可按失败的品种和周期重新执行。已经超过来源滚动窗口、且本地从未保存的分钟数据仍无法凭空补回。

## 从 Signal Lab 导入

结构化数据使用主项目的 `DATABASE_URL`。原始接口响应和 Parquet 文件默认继续保存在 `RUNTIME_ROOT_DIR/signal-lab`，以沿用已有数据；可用 `MARKET_DATA_DIR` 指定文件位置。旧的 `SIGNAL_LAB_DATA_DIR` 和存储配额变量仍作为配置别名支持，新变量优先。公开流动性数据无需密钥，Tiingo 和带密钥的 FRED 数据入口可分别配置 `TIINGO_API_TOKEN` 和 `FRED_API_KEY`。

首次导入先运行数据库迁移，再检查源目录和预计导入内容。应在启动 OpenTrading 后台进程前完成首次导入，以便沿用既有的流动性任务。

```powershell
.\venv\Scripts\python.exe -m scripts.prepare_db
.\venv\Scripts\python.exe -m scripts.market_data_cli migrate --source E:\Code\signal-lab\.data
.\venv\Scripts\python.exe -m scripts.market_data_cli migrate --source E:\Code\signal-lab\.data --apply
```

导入范围为市场数据、宏观历史、流动性和对应的任务记录。原项目保存配置回测、研究记录及相关产物。导入会检查源架构、关联记录、产物和目标库状态，记录写入在单个数据库事务内完成。同一份源数据可重复执行校验。

## K 线在线存储与历史归档

`klines` 是全站共享行情，同一品种、周期、时间只存一份。超过 `KLINE_RETENTION_DAYS`（默认 365 天）的分钟和小时行情，会先写成 Zstandard 压缩 Parquet，逐值读回核对价格、成交量及 `finalized` 状态，再在同一个数据库事务内登记文件并移出在线表。包含 30 分钟及 Web3 的 `15min` 周期；日线、周线、月线继续在线保留。后台启动时即安排归档，之后每 24 小时执行；中断后可以重复执行。

归档默认位于 `RUNTIME_ROOT_DIR/market_archive`，可用 `KLINE_ARCHIVE_DIR` 指定。SQLite 开发／测试库默认使用数据库文件旁的独立归档目录，避免混用不同数据库的文件。文件按内容摘要命名且不覆盖原始内容，数据库中的相对路径允许整个归档目录搬迁。备份、迁移和恢复必须同时保存数据库和这个目录；更改配置本身不会搬迁文件。

历史查询自动合并在线数据和归档，较新的行情修正优先。同一条已收盘行情内容没有变化时，不重复更新数据库。文件缺失或摘要错误会明确报错，不能按“空历史”处理。数据健康页面也计入已归档的确认行情。

连续交易的普通加密货币交易对支持用完整、已确认的小周期合成较大周期，范围为分钟、小时、UTC 日线、周一开始的周线及自然月线。只有每根子 K 线齐全、开盘时间对齐时才生成开高低收及成交量；月线按实际日历处理，包括闰年二月。已有原始大周期优先。与合成值逐值一致的新大周期不再重复存储，有不同舍入或成交量的原始值仍保留。股票和指数不套用连续交易市场的时间规则；旧的未确认缓存也不会仅因时间过去而自动变成已确认数据。

以下命令不需要重新下载行情。修改操作默认只显示计划，显式加 `--apply` 后才执行；恢复保留原始确认状态，已有在线修正优先，归档文件继续保留。

```powershell
.\venv\Scripts\python.exe -m scripts.prepare_db
.\venv\Scripts\python.exe -m scripts.market_storage status
New-Item -ItemType Directory -Path .opentrading_runtime/market-storage -Force | Out-Null
.\venv\Scripts\python.exe -m scripts.market_storage fingerprint | Set-Content -Encoding utf8 .opentrading_runtime/market-storage/original-history.json
.\venv\Scripts\python.exe -m scripts.market_storage archive --apply
.\venv\Scripts\python.exe -m scripts.market_storage verify --baseline .opentrading_runtime/market-storage/original-history.json
.\venv\Scripts\python.exe -m scripts.market_storage restore --apply
```

`verify --baseline` 比较归档前后的全部原始行、浮点数与确认状态，按月分批核对。`restore` 只在需要把冷数据放回在线表时运行，正常查询无需恢复。归档完成且验证通过后，可在维护窗口运行 `python -m scripts.market_storage compact --apply`，整理 PostgreSQL 的 K 线表及其索引，把空闲空间归还磁盘；该命令会先验证归档，整理期间会锁住 K 线表。服务器只有明确执行部署或维护时才应用这些变更。
