# 用 ot 操作 OpenTrading

`ot` 为外部 Agent、PowerShell 和 Python 脚本提供同一套命令。查询行情、筛选、导出、检查 Pine 以及运行本地计算都可以独立使用。要读取或修改正在看的图、浏览器脚本、自选和警报，先在目标浏览器确认连接。

## 在 Windows 上使用

沿用[项目环境](GETTING_STARTED.md)中的 Python、Node 和前端依赖。项目根目录可以直接执行 `.\ot.cmd`。下面的设置只影响当前 PowerShell 窗口，让后续示例可以简写为 `ot`，并用 UTF-8 传递中文。

```powershell
$env:Path = "$PWD;$env:Path"
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
ot capabilities
ot schema market.bars
ot schema chart.draw
ot schema alert.create
```

常规命令向标准输出写一个 JSON 对象。成功时退出码为 0，结果在 `data`。失败时退出码为 1，查看 `error.code` 和 `error.message`。每个对象都含 `schemaVersion`、`command` 和 `ok`。在 Python 中可从仓库根目录调用 `venv\Scripts\python.exe -B -m scripts.ot`，用 UTF-8 读写管道。

`ot schema` 返回输入要求、正常执行的返回结构、是否写入、是否支持预览和错误恢复办法。命令接受普通参数、`--json '@文件名.json'` 或 `--json -`。JSON 里用 `dry_run`，命令行用 `--dry-run`。下文的 PowerShell 函数便于传入嵌套对象，也能在命令失败时保留错误详情。

```powershell
function Invoke-OpenTrading([string]$Action, [hashtable]$Payload = @{}) {
    $reply = $Payload | ConvertTo-Json -Depth 30 -Compress | ot $Action --json - | ConvertFrom-Json
    if (-not $reply.ok) { throw ($reply.error | ConvertTo-Json -Depth 20 -Compress) }
    return $reply.data
}
```

## 行情、导出和本地数据

联网查询默认使用 `http://127.0.0.1:8000` 的 OpenTrading API，可用 `.\dev_start.bat` 启动。也可以把 `$env:OT_API` 设为提供所需接口的站点根地址，省略 `/api/v1`。指定远程 API 仍在本机检查库存。

### 先查本机已有数据

复盘或研究时先用 `data catalog` 搜索品种、指标名或数据集，再用 `data read` 按目录中的 `feed` 读取。这两条命令不需要启动 API，不联网、不补数。时间使用毫秒或 ISO 8601，包含起点、排除终点，未指定时区时按 UTC。日频观测按 UTC 零点筛选。`data read candles` 按开盘时间筛选已收盘记录，查询终点无需对齐周期。`coverage`、`verify` 和 `sync` 只检查范围内完整的周期。目录里的首尾时间仅表示范围，区间内可以有缺口。

```powershell
ot data catalog MMTUSDT.P
ot data read candles --symbol MMTUSDT.P --tf 5m --from 2026-12-21 --to 2026-12-22
ot market coverage MMTUSDT.P --tf 1h --from 2026-12-03T00:00:00+08:00 --to 2026-12-04T00:00:00+08:00
ot data read alphapilot/funding/1h/binance --symbol MMT --from 2026-12-01 --to 2026-12-08
ot data read binance/usdm/open_interest_stats --symbol BTCUSDT --tf 1h --from 2026-12-01
ot data read prices --symbol AAPL.US --tf 1d --from 2026-05-01 --to 2026-06-01
ot data read macro --symbol DGS10 --from 2026-05-01 --to 2026-06-01
ot data read liquidity --symbol FED_BALANCE --from 2026-05-01 --to 2026-06-01
ot data read indicator --symbol US10Y --limit 10
```

`candles` 返回逐根来源。主库与归档优先，已由完整低周期合成的记录也保留。相同品种、周期、开盘时间的补充数据依次取币安看板、币安研究表、AlphaPilot 币安 U 本位永续 1 小时线、历史快照和远程图表缓存。只有缺少对应周期时才从更小周期合成。所有子周期都必须齐全。AlphaPilot 的小时线可参与受支持的更大周期合成，不能补分钟线或现货。AlphaPilot 综合市场、其他交易所和股票不能替代币安永续。Web3 用完整链名和合约地址。稀疏市场不推断连续性。

`market coverage` 的 `sources` 是各来源最终采用的根数，`matches` 包含重复命中，`conflicts` 和 `conflictExamples` 显示与优先记录不同的行情。`missing` 表示仍缺少的区间，`issues` 表示有来源未能正常读取。图表接口的 `symbol.metadata.history` 也给出本次历史页的来源、缺口和读取问题。缓存随时间滚动，本机此刻能读到的记录不保证长期留存。只有需要时才对指定区间运行 `data sync`。

专项数据保持原始字段和单位。资金费和持仓量分开读取，基差按目录传入 `--contract PERPETUAL`。跨资产价格与宏观记录可以用 `--snapshot` 固定某次快照。AlphaPilot 的 `--symbol` 按原始标识精确匹配，时间序列用 coin，表格用 symbol 或 cik。直接读 AlphaPilot 是原始研究数据，复盘已收盘 K 线请用 `candles`。每次默认最多返回 1,000 条，`truncated` 表示还有记录，可缩短日期范围或设置 `--limit`，最大 10,000。

### 直接查询公开数据

以下命令仅在调用时从本机访问数据源，无需密钥或启动 OpenTrading 服务，不入库、不订阅。结果在 `data.rows`，附来源、抓取时间 `retrievedAt`（UTC 毫秒）和口径 `metadata`。日期范围包含起点、排除终点，空数组表示该范围没有返回记录。

```powershell
ot market dvol BTC --tf 1h --from 2025-01-01 --to 2025-02-01
ot market options ETH
ot market cot BTC --from 2024-01-01
ot market finra AAPL --dataset volume
ot market factors ff5 --tf 1M --from 2020-01-01
```

| 命令 | 范围与口径 |
| --- | --- |
| [dvol](https://docs.deribit.com/api-reference/market-data/public-get_volatility_index_data) | BTC、ETH 波动率指数，按 UTC 开盘时间查询。`1m`、`1h`、`1d` 默认分别取最近 1、30、365 天，单次最多 10 万根。 |
| [options](https://docs.deribit.com/api-reference/market-data/public-get_book_summary_by_currency) | BTC、ETH 当前期权链。用返回的 `instrument_name` 替代币种可查单份合约的[报价和 Greeks](https://docs.deribit.com/api-reference/market-data/public-ticker)。隐含波动率用百分数表示，持仓量延迟 8 小时。 |
| [cot](https://publicreporting.cftc.gov/Commitments-of-Traders/TFF-Futures-Only/gpe5-46if) | 金融期货分类持仓，以合约张数计。BTC、ETH 对应 CME 标准合约，可直接传 6 位合约市场代码。`reportDate` 是持仓日，回测应另按[实际公布时间](https://www.cftc.gov/MarketReports/CommitmentsofTraders/index.htm)对齐。 |
| [finra](https://developer.finra.org/docs) | 默认最近 90 天。`volume` 按交易报告设施分别列出每日卖空成交量，`interest` 为空头持仓，`ats` 和 `otc` 分别为 ATS 和非 ATS 场外周汇总。日报和周报接口只覆盖滚动 12 个月。周报另有 `initialPublishedDate`。 |
| [factors](https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library.html) | 美国三因子 `ff3`、五因子 `ff5`、动量 `mom`，日频 `1d` 或月频 `1M`。数值保留百分数，1 表示 1%。`periodStart` 标识统计期，月初尚不知道当月收益。 |

### 图表查询和按需补缺

```powershell
ot market search BTC
ot market quote BTCUSDT,ETHUSDT.P
ot market bars BTCUSDT --tf 4h --from 2020-01-01 --to 2020-02-01 --closed
ot market funding BTCUSDT --from 2026-11-01 --to 2026-12-01
ot market oi BTCUSDT --hours 24
ot market export BTCUSDT --tf 1h --format parquet
ot market search XAUUSD
ot market history AAPL.US --period 6mo
ot market macro FRED:DGS10 --period 5y
```

`BTCUSDT` 默认表示币安现货，`BTCUSDT.P` 表示币安 U 本位永续。资金费率和持仓量默认查询永续。其他市场优先使用搜索得到的完整 `id`。股票历史和 FRED 序列沿用[跨资产数据工具](MARKET_DATA.md)的目录与缓存，缺少快照时 `--cache-only` 返回 `cache_miss`。

K 线按开盘时间查询，包含起点、排除终点。时间接受毫秒时间戳和 ISO 日期，无时区时按 UTC。省略 `--from` 默认查最近 1,000 根，指定起点后从该处向后分页，可用 `--limit` 限制根数。`--closed` 仅返回截至终点已经收盘的 K 线。大区间建议明确起止日期，用 `market export` 导出 Parquet、CSV 或 JSONL。默认写入 `.runtime/tasks/ot/`，也可以指定未占用的 `--path`。完成后返回行数、字节数和 SHA-256，未完成的文件带 `.partial` 后缀。

```powershell
ot market coverage BTCUSDT --tf 5m
ot market sync BTCUSDT --tf 5m --dry-run
ot data sync BTCUSDT --tf 5m --from 2026-11-01 --to 2026-11-08
ot data verify BTCUSDT --tf 5m --from 2026-11-01 --to 2026-11-08
ot market bars BTCUSDT --tf 5m --cache-only --limit 100
ot system health
ot system jobs
```

`ot system health` 直接读取本地数据和后台持久化状态，返回 `summary.scope=persisted`。独立 CLI 无法观测 API 进程内的缓存及币安实时流，这两项标为 `unknown`，不计入故障。要查看真实运行状态，请打开本地数据健康页。

`data coverage` 和 `data sync` 与同名 `market` 操作一致。默认检查最近 30 天的完整周期，长周期至少检查一根，月线检查最近 12 根。连续性检查适用于币安现货、币安 U 本位永续和 OKX 现货的原生周期。检查会计入能从小周期完整合成的 K 线，返回缺失范围、缺失根数和本地归档盘可用空间。`estimateBytes` 计入需要转存的记录，按每根 160 字节粗估，实际网络流量、压缩率和数据库占用会有差异。

`persistentRows` 统计主库、归档和可由这两者完整合成的记录，`supplementalRows` 统计仅由补充来源提供的记录。同步会将指定范围内的有效补充数据写入主库，补齐剩余缺口，然后关闭补充来源参与的读取进行复查。`verified` 表示复查时数据已能脱离滚动缓存读取，`added` 包含本次转存的记录。

同步逐页保存已收盘数据，中断时可将 `error.resume` 传回 `data.sync`，再次执行相同区间也只补缺口。`data repair` 补缺后复查，保留已有记录。异常价格、错位时间和仍未补齐的区间会返回 `incomplete`，可核对 `error.coverage.invalid` 与 `missing`。只想查看结果时使用 `coverage` 或 `--dry-run`。

## 连接自己的图表

普通看盘无需开启连接。配对只涉及本机进程和一个浏览器标签页。网站继续按当前站点和浏览器配置保存个人数据。浏览器档案不同或站点地址不同，看到的内容也可能不同。同一浏览器档案下同一站点的标签页仍共用文档。

1. 在本机单独的 PowerShell 窗口执行 `.\ot.cmd system bridge --origin http://127.0.0.1:4173`，保留这个前台进程。若使用已支持此功能的公开网站，将 `--origin` 改成网站实际的 HTTPS 来源，仅包含协议、域名和端口。
2. 在需要操作的浏览器标签页打开返回的 `data.url` 并确认连接。页面会移除地址栏中的一次性配对片段。若浏览器要求本地网络权限，需要允许该站点访问本机。
3. 在运行命令的另一个窗口设置 `$env:OT_BRIDGE_TOKEN`，值取自本次启动返回的 `data.token`。配对链接和凭据仅供本人和获授权的本机程序使用，避免写进仓库或共享日志。

```powershell
$env:OT_BRIDGE_TOKEN = Read-Host '粘贴本次 data.token'
ot system status
ot chart read
ot chart data --limit 120
```

连接只监听本机 `127.0.0.1:18761`。换页后图表不活跃时无法操作，刷新、关闭或在图表工具栏断开后，需要在连接窗口按 Ctrl+C，再启动新会话。断开期间的命令不会排队。命令执行途中失去确认会报告 `unknown_result`，重新连接后先读实际状态，再决定是否重试。

连接不会给共享服务增加个人文档存储。公开网站的布局、画线、自选、Pine 和普通警报沿用浏览器存储。已主动启用的个人同步、后台推送、邮件和 Webhook 继续遵循[原有数据边界](PUBLIC_SITE.md)。新建警报默认使用应用内提醒。仅配对不会开启后台通知，也不保证关闭浏览器后继续监测。

## 看图、标注和撤销

`chart.read` 给出活动分屏、各图的品种和周期、指标输入、画线坐标、可视范围、行情状态和布局列表。`chart.data` 读取当前已加载的 K 线和指标绘图值。用 `cell` 指定分屏，用返回的 `nextBefore` 作为下一次的 `before` 读取更早数据。`closed=false` 表示尚未收盘，缺少收盘标记时返回空值。回放与冻结视图只读。

下面先预览一条水平线，再画在最近一根已收盘 K 线的最高价上，最后撤销。保留图形时省略最后一行。

```powershell
$chart = Invoke-OpenTrading chart.read
$page = Invoke-OpenTrading chart.data @{ cell = $chart.active; limit = 10 }
$bar = $page.bars | Where-Object { $_.closed } | Select-Object -Last 1
if (-not $bar) { throw '没有已收盘 K 线' }
$line = @{ revision = $chart.revision; cell = $chart.active; tool = 'hline'
           anchors = @(@{ time = $bar.time; price = $bar.high }) }
Invoke-OpenTrading chart.draw ($line + @{ dry_run = $true })
$added = Invoke-OpenTrading chart.draw $line
Invoke-OpenTrading chart.undo @{ revision = $added.revision }
```

`chart.update` 和 `chart.remove` 使用画线的 `id`。趋势线和矩形各传两个锚点，三角形传三个，文字传一个并提供 `text`。用 `polyline` 或 `path` 表达多段形态。定位历史区间可用 `chart.goto` 的 `at` 和 `to`。超出可载入的历史范围会报告失败。

```powershell
$chart = Invoke-OpenTrading chart.read
$cells = @('5m','1h','4h','1d') | ForEach-Object { @{ symbol = 'ETHUSDT'; tf = $_ } }
$four = Invoke-OpenTrading chart.layout @{ revision = $chart.revision; name = 'ETH 多周期'; cells = $cells }
Invoke-OpenTrading chart.switch @{ revision = $four.revision; id = $chart.layout.id }
```

提供 `name` 会先另存布局，省略时直接调整当前布局。为各分屏指定品种和周期时会关闭这两项联动。图表修改需要最新的 `revision`，成功后返回实际状态和新版本。遇到 `conflict` 时先重读，核对用户是否修改了内容。本次连接最多保留 12 步 `chart.undo` 和 `chart.redo`，跨布局撤销会切回原图，保留创建的布局。

## 从筛选结果创建自选和警报

筛选独立运行，写入自选和警报时需要连接图表。示例选取币安 U 本位永续，要求 24 小时成交额超过 1 亿 USDT、最近一小时持仓量增长超过 10%，且最近一根已收盘的四小时 K 线收盘价高于 EMA200。筛选服务的最小值包含等号，示例在写入前进一步排除刚好等于门槛的品种。

```powershell
$selection = Invoke-OpenTrading screen.run @{
    filters = @{ market = 'usdm'; minQuoteVolume = 100000000; minOiChange1hPct = 10 }
    conditions = @(@{ tf = '4h'; kind = 'ema'; length = 200; op = 'gt' })
}
if ($selection.possiblyTruncated -or $selection.issues.Count) { throw '请先检查候选范围和缺少的指标' }
$ids = @($selection.items | Where-Object { $_.quoteVolume -gt 100000000 -and $_.oiChange1hPct -gt 10 } |
    ForEach-Object { $_.id })
if (-not $ids.Count) { throw '当前没有符合条件的品种' }
$list = Invoke-OpenTrading watchlist.put @{ name = '合约观察'; symbols = $ids }
$plan = @{ rules = @(@{ name = '日线突破前 20 日高点'; watchlist = $list.id; high_days = 20 }) }
$checked = Invoke-OpenTrading alert.check $plan
if ($checked.warnings.Count) { throw ($checked.warnings -join ' / ') }
$alerts = Invoke-OpenTrading alert.create $plan
```

`mode` 可设为 `all` 或 `any`，作用于附加的指标条件。基础筛选最多返回 500 个候选。检查 `counts`、`issues`、`snapshotAsOf` 和 `possiblyTruncated`，必要时分批指定 `filters.symbols`。自定义计算可以在 `research/<主题>/` 里用 Python 处理，然后把品种 ID 传入自选。

`watchlist.put` 缺省新建列表。更新时带上 `watchlist.list` 返回的 `id`、`version` 和名称，用 `mode` 指定 `replace`、`add` 或 `remove`。警报固定创建时的自选成员和脚本内容。上例按日线收盘价超过之前 20 根完整日线最高价触发，盘中触及不触发。价格警报可传 `symbols`、`price` 和 `operator`，技术警报可传 `technical` 或已保存的 `script_id` 和 `tf`。

`alert.list` 返回规则版本。通过 `alert.update` 更新单条，或将 `[{ "id": "...", "version": 1 }]` 作为 `targets` 交给 `alert.pause`、`alert.resume` 或 `alert.delete`。批量操作出现 `partial` 时检查已完成项，只重试剩余项。

## 指标与 Pine

```powershell
ot indicator list
ot indicator compute BTCUSDT --tf 4h --kind ema --length 200 --limit 600
ot pine check .\research\example\signal.pine
ot indicator compute BTCUSDT --tf 4h --file .\research\example\signal.pine
ot pine run .\research\example\strategy.pine --symbol BTCUSDT --tf 1h --from 2026-10-01 --to 2026-11-01 --wait
ot pine jobs
```

示例文件路径替换成自己的脚本。`pine.check` 在本机检查源码和输入定义。指标计算使用已收盘 K 线，返回各条 `plot` 的时间和值。可用 `--cache-only` 限制在本地缓存。额外品种或周期的依赖数据不在本地输入中时，脚本可能无法计算。

策略运行复用本机的 Pine 任务队列，只接受本机 API。传入 `pine.batch` 的 `runs` 数组可以逐项设置 `file` 或 `source`、`symbol`、`tf`、`from`、`to`、`inputs` 和 `props`，默认等待并汇总比较指标。用 `pine.status` 查进度、`pine.cancel` 取消、`pine.records` 分页读取交易、订单、成交、持仓、权益和警告。旧版普通报告没有保存订单和成交时会明确报错。任务与脚本保存在本机任务服务中，运行不会自动写进浏览器编辑器。

连接图表后，`pine.list`、`pine.read` 和 `pine.save` 管理浏览器脚本。已有脚本更新需要 `id` 和 `version`，编辑器有未保存的冲突内容时会拒绝覆盖。用 `indicator.add` 将原生指标或 `pine:<脚本 ID>` 加入图表，再用 `indicator.update`、`indicator.remove` 管理。现有自选或脚本可用 `restore` 指定当前 `version` 和历史 `previous` 恢复。删除文档后无法用该命令恢复。
