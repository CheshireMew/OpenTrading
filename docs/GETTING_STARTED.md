# 启动指南

先完成 [README 中的安装步骤](../README.md#安装与启动)。本页补充数据库选择、可选配置、手动启动和排障；命令均在项目根目录的 PowerShell 中执行。

## 数据库与可选配置

`DATABASE_URL` 必须显式填写在 `.env` 中。首次本地使用可以选择 SQLite，数据库目录会自动创建：

```dotenv
DATABASE_URL=sqlite:///./.opentrading_runtime/opentrading.db
```

已有 PostgreSQL 时，先创建数据库，再填写实际连接信息：

```dotenv
DATABASE_URL=postgresql://user:password@localhost:5432/opentrading
```

启动器会自动执行数据库准备和迁移。手动启动，或单独升级现有数据库时，运行：

```powershell
.\venv\Scripts\python.exe -m scripts.prepare_db
```

| 配置 | 作用 |
| --- | --- |
| `CACHE_MEMORY_MAX_ENTRIES`、`CACHE_MEMORY_MAX_BYTES` | 每个进程的内存缓存上限，默认 512 条、64 MiB |
| `DEEPSEEK_API_KEY` | 可选的模型分析；也可在应用设置页配置提供商 |
| `RUNTIME_ROOT_DIR` | 日志、临时文件和运行状态的根目录，默认 `.opentrading_runtime/` |
| `LOG_DIR`、`TEMP_DIR` | 分别覆盖日志与临时目录 |

完整变量见 [.env.example](../.env.example)。如需把运行数据放在其他磁盘，修改运行根目录；SQLite 数据库的位置仍由 `DATABASE_URL` 单独决定。

## 本地读取服务器数据

要在本地查看服务器的策略跟踪和持续采集的数据，在本地 `.env` 中设置以下两项。

```dotenv
REMOTE_DATA_SERVER_URL=https://trade.blacknico.com
REMOTE_DATA_REFRESH_SECONDS=1800
```

本地只从服务器读取策略跟踪、市场指标（链上、情绪及技术指标）、币安全市场快照和观察数据。启动时先读取策略跟踪状态、收益曲线和近期成交，之后默认每半小时更新。本地不会运行另一套策略跟踪，也不能通过本地入口开始或结束服务器的跟踪。

图表、回放、Pine 指标和回测的 K 线均由本地服务提供。币安现货和永续合约先查本地已收盘的 K 线，缺口和未收盘行情按需从交易所获取。切换周期、拖动图表或加载指标都不会向 OpenTrading 服务器同步 K 线。报价、资金费率、衍生品历史、美元流动性和工具计算也由本地服务处理。

服务器返回的结果保存在 `RUNTIME_ROOT_DIR/remote-data/cache.sqlite3`，缓存上限为 64 MiB，不替换本地业务数据库。服务器暂时不可用时继续显示最近成功的结果，策略跟踪会提示更新失败，尚无缓存的数据会明确报错。个人设置、布局、自选、笔记、凭据和本地回测记录继续保存在本地。

更新配置后重新启动本地应用即可生效。清空 `REMOTE_DATA_SERVER_URL` 后恢复原来的本地数据模式。公开服务器不需要改动，也应保持这个配置为空。

## AlphaPilot 本地数据

在本机 `.env` 中设置 `ALPHAPILOT_SYNC_ON_OPEN=true` 后，启动本地 API 或重新打开网页时，会在后台核对 [AlphaPilot 数据清单](https://www.alphapilot.tech/zh-CN/data)。同一时间只运行一次同步。新安装默认关闭，公开站不启用。

文件保存在 `RUNTIME_ROOT_DIR/alphapilot/`，默认是项目下的 `.opentrading_runtime/alphapilot/`。首次下载整个目录约需 8.2 GB（2026 年 12 月）。之后按文件核对版本，下载新增、修订或本地缺损的文件。校验通过后才替换旧文件，中途退出可在下次打开时继续。目录中的 `index.json` 是最近一次完整同步的清单，`sync.json` 记录同步进度和失败文件。

只查询最近一次写入的同步记录时，运行 `.\venv\Scripts\python.exe -m scripts.sync_alphapilot --status`，不会联网。`unfinished` 表示没有完成记录，不能据此判断进程是否仍在运行。需要手动补齐时，在项目根目录运行 `.\venv\Scripts\python.exe -m scripts.sync_alphapilot`。本地 Parquet 可直接用于研究。图表和回测经过本地 K 线读取服务时，也会用其中的币安 U 本位永续 1 小时行情补缺。只匹配同一交易所、市场和合约的已收盘记录。小时线可在子周期齐全时合成受支持的更大周期，不能补分钟线或现货。综合市场、其他交易所和股票数据也不会代替币安永续。

主库、归档及用完整低周期合成的已有记录优先。对应周期仍缺失时，按币安看板、币安研究表、AlphaPilot、历史快照、远程图表缓存的顺序补齐，再尝试用齐全的更小周期合成剩余缺口。用 `ot data read candles --symbol BTCUSDT.P --tf 1h --from 2026-12-01 --to 2026-12-02` 查看逐根来源，`ot market coverage BTCUSDT.P --tf 1h --from 2026-12-01 --to 2026-12-02` 查看来源计数、冲突和缺口。图表历史响应中的 `symbol.metadata.history` 记录当页实际来源。缓存会滚动，事后重新查询可能得到不同的来源，详见[本地数据说明](OT_CLI.md)。

## Windows 启动器

```powershell
.\dev_start.bat
```

本地启动默认开启 API 热重载。修改 `app/`、`config/` 或 `utils/` 下的 Python 文件后，启动器会自动重启 API 工作进程，期间接口会短暂中断。前端由 Vite 热更新，后台采集进程继续运行。修改后台任务或 `.env` 后需要重新启动本地服务。若要关闭 API 热重载，运行 `dev_start.bat --no-reload`。

启动器在一个终端中汇总 API、后台任务与前端日志。API 存活后会启动其余组件，等待首次采集与行情连接完成后显示完整就绪状态。完整日志位于 `.opentrading_runtime/launcher/`；覆盖运行根目录时随之迁移。

启动器日志统一写入 `launcher.log`，每个文件最多 10 MiB，最多保留当前文件和五份轮转文件，总计不超过 60 MiB。过长的单条消息保留开头和末尾并标记截断。旧版按日期创建的日志保留原样，新启动不再追加这种文件。

修改 `app/`、`config/` 或 `utils/` 下的 Python 代码会触发 API 热重载。API 使用独立的隐藏控制台，重载时不会停止启动器、后台任务或前端，日志仍汇总在原窗口。

按 `Q` 或 `Ctrl+C` 停止本次启动的服务。也可以在另一个终端执行：

```powershell
.\dev_start.bat --stop
```

缓存使用带过期机制和容量上限的进程内存，无需安装或启动额外服务。历史行情仍由数据库和归档文件保存。

连接本机 PostgreSQL 而对应 Windows 服务未启动时，启动器可能请求一次 UAC 确认，仅用于启动该服务。应用进程仍以当前用户运行；也可以事先手动启动 PostgreSQL 服务。

## 地址与健康检查

| 用途 | 默认地址 |
| --- | --- |
| 前端 | [http://127.0.0.1:4173](http://127.0.0.1:4173) |
| API 文档 | [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs) |
| API 存活 | [http://127.0.0.1:8000/health/live](http://127.0.0.1:8000/health/live) |
| 完整就绪 | [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health) |

使用启动器时，访问 `8000` 上的网页会转到 `4173` 的开发界面，API 与文档仍由 `8000` 提供。独立运行 FastAPI 且未设置 `OPENTRADING_FRONTEND_DEV_URL` 时，会托管已有的 `frontend/dist`。

## 手动启动

先准备数据库，再分别打开三个终端，并让它们都停留在项目根目录。

终端 1：API。

```powershell
$env:APP_RUNTIME_ROLE = "api"
.\venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

终端 2：后台任务。

```powershell
$env:APP_RUNTIME_ROLE = "background"
.\venv\Scripts\python.exe -m scripts.run_background_runtime
```

终端 3：前端。

```powershell
npm --prefix frontend run dev -- --host 127.0.0.1 --port 4173 --strictPort
```

浏览器访问 `4173`，Vite 会代理 API 请求。手动运行时需分别停止三个终端中的进程。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 数据库连接失败 | 检查 `.env` 的 `DATABASE_URL`；PostgreSQL 需确认服务、数据库和账号均可用 |
| 启动期间 `/health` 返回 503 | 首次采集和后台心跳尚未完成时属于等待状态；持续失败时检查启动器日志和数据源连接 |
| 端口被占用或重复启动 | 优先回到已有启动窗口；需重启时先停止原启动器，再重新运行 |
| 页面内容像旧版本 | 使用 `4173` 的开发地址；手动 API 可能仍在托管之前构建的 `frontend/dist` |
| Pine 回测等待或停滞 | 公开站点由当前浏览器的 Web Worker 计算，需保持任务所在标签页打开；本地模式由 API 内的 Pine 任务服务排队并启动 Node 子进程，检查 API 日志和 Node 环境。后台采集进程不执行 Pine 回测 |
| 模型分析不可用 | 在设置页检查提供商和 API Key；行情图表不依赖模型配置 |
| 行情缺失或更新缓慢 | 查看 `/system/data-health` 和[数据源说明](DATA_SOURCES.md)。历史修复支持最多 3650 天，自动分段补齐；结果会显示仍缺失的时间区间或交易日，可在上游恢复后重试 |

开发检查与契约生成命令见[贡献指南](../CONTRIBUTING.md)。
