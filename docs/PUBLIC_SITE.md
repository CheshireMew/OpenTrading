# 公开网站

公开部署设置 `PUBLIC_SITE=true`、`PUBLIC_HOST=trade.blacknico.com`，并使用 `npm run build:public` 构建前端。应用统一使用有容量上限的进程内存缓存，无需额外缓存服务。普通本地开发仍使用 `npm run build:frontend`。两种模式不要混用。

币安个人历史交易仅供本地使用。公开模式不显示“我的交易”与币安密钥设置，也不开放密钥配置、权限验证和个人成交读取接口。密钥及成交缓存保存在本机被 Git 忽略的 `.opentrading_runtime/` 中，不提交到仓库或复制到服务器。

公开网站不提供模型配置、AI 信号、数据修复、服务器个人文档和服务器 Pine 执行接口，接口文档也不公开。行情、BTC 相似走势搜索和无状态的定投、对比、筛选计算可以匿名访问；筛选配置及结果仍由浏览器保存。走势搜索任务只保存在进程内，支持查询进度和取消，不写入服务器个人记录。公开 API 按实际路由选择，不依赖菜单隐藏或客户端传来的身份。

自选、布局、画线、脚本、研究记录、价格提醒及回测报告保存在访问者自己的 IndexedDB。浏览器之间默认互不共享；更换浏览器、域名或清理网站数据前，从设置中导出个人数据。导入保留现有内容，冲突项另存并调整引用。公开网站只读取程序内置的初始自选和只读脚本，不迁入服务器的个人记录。用户主动开启后台推送，或为规则选择邮件／Webhook 时，相应条件会另存到设备凭据保护的监测库；技术系统通知需单独开启，技术邮件／Webhook 随规则启用，均同步所用脚本、依赖及检查进度。其他个人记录不随通知上传。邮件需要服务器配置 `ALERT_SMTP_*` 并验证收件地址；Webhook 不需要邮箱配置。两者不依赖浏览器通知权限，关闭系统推送后继续运行，发送结果与失败重试见警报的“发送记录”。配置及接口细节见 [图表工作台说明](CHART_WORKSPACE.md)。

行情文档可在设置中主动启用跨设备同步。浏览器加密后上传当前布局、绘图、自选、脚本、模板和界面偏好，其他设备使用同一网站与同步码连接；服务器不持有解密密钥。默认关闭，不同步实时模拟账户、研究记录、回测报告或通知订阅。同步支持离线续传、冲突副本、删除传播、断开及删除服务端空间。同步请求单独校验设备持有的认证凭据，原有私有接口仍不公开；部署模板为指定同步路径设置 8 MiB 请求上限和禁止缓存。三个 `PERSONAL_SYNC_MAX_*` 环境变量限制空间及全站密文容量、空间数量，这些配置需按现有部署流程显式更新到服务器后生效。

Pine 回测在浏览器 Worker 内运行，服务器只提供行情。计算最多同时运行两个，五分钟后停止；关闭运行所在的网页会中断计算，已保存报告保留。提醒默认在浏览器打开期间检查；已启用后台系统推送、邮件或 Webhook 的规则由 API 继续监测。普通本地模式继续支持原有后台提醒和服务端回测。

`deployment/` 保存此站独立的 Nginx 和 systemd 配置。Nginx 负责 HTTPS、静态资源、短时共享行情缓存、真实访客 IP 和请求限制；后端只监听 `127.0.0.1:4335`，只信任本机代理。主页面禁止动态 JavaScript 求值，Pine Worker 单独允许引擎需要的编译能力，其网络连接仍限于本站。Cloudflare 可信地址从官方地址列表生成到 shared/cloudflare-real-ip.conf，不信任访客自行提交的转发头。

公开站的 API 访问日志位于 `/var/log/nginx/opentrading-api.log`，按 JSON 记录路径、状态、请求总耗时、上游连接／响应耗时、缓存命中，以及单品种请求的 symbol/timeframe；不记录完整查询参数、请求体、Cookie 或认证头。静态文件和品种图标不记录。日志缓冲 32 KB、每秒刷新，沿用 Nginx 的每日轮转、保留 14 份和压缩配置。

应用日志中的 `market_stream_sample` 每个活动连接／频道每 30 秒汇总一次样本数、平均及最大延迟、丢弃数量，分别测量上游事件到服务器、服务器接收后排队及发送耗时；首个样本和关闭时也记录。`market_stream_status` 记录状态变化，`market_stream_reconnect` 记录重连原因类型。WebSocket 消息保留上游 `observed_at`，另带服务器的 `received_at` 和发送前的 `sent_at`，可与浏览器接收时间对照；这些时钟差只用于诊断，需要留意设备时钟偏差。连接正常但没有成交，不会仅因 30 秒没有 K 线就重连。

Linux 部署按锁定依赖安装，使用 `uv pip install --no-deps --require-hashes -r requirements.lock`，由项目锁提供完整依赖集。两种平台均使用维护中的 `mini-racer`，它提供 `py_mini_racer` 导入接口；PDM 明确排除旧同名发行包，避免在 Linux 上混装旧引擎。

程序位于 `/srv/opentrading/releases/<commit>`，`current` 指向当前版本，环境和数据位于 `shared`，数据库使用本机 Unix socket。更新先准备新版本、检查数据库迁移及前端资源，再切换指针并重启本站服务。旧版本保留供回退，不在部署过程中清空数据。两项应用服务共用一个 CPU 核心及 1.5 GB 内存上限，定投、对比及筛选计算同时只接收一个，相似走势搜索最多同时两项；实时上游连接按品种和周期复用，全站最多 32 条，每个浏览器连接最多订阅八组。

通过 `systemctl status opentrading-api opentrading-background` 和 `journalctl -u opentrading-api -u opentrading-background` 检查本站；`https://trade.blacknico.com/health` 检查实际公开链路。配置和凭据不进入 Git。公开部署的安全限制应使用 `test/test_public_site.py` 回归；依赖更新后重新查询漏洞数据库。

## 搜索与链接分享

公开构建会为首页和九个公开工具页生成独立 HTML，在 head 中提供标题、简短描述、正式网址（canonical）、Open Graph / X 分享信息和 JSON-LD 页面信息。元信息来自 `frontend/src/app/seo.mjs`，只概括页面已有功能，不在工具界面增加介绍长文、使用说明入口或关键词区块。未启用 JavaScript 时，仅显示工具名称、启用提示和可访问的工具链接；正常访问仍直接进入原有界面。分享配图为 `frontend/public/social-card.png`，可编辑源文件为同目录的 `social-card.svg`。

`/robots.txt` 和 `/sitemap.xml` 由构建自动生成，网站地图只包含公开工具的正式地址。设置、个人研究、筛选记录及其他非公开内容使用 `noindex`，不进入网站地图；普通本地构建还会禁止抓取。工具内切换页面和语言会同步更新页面信息，并将查询参数、锚点与末尾斜杠从正式网址中排除。当前公开 HTML 使用中文，英文为界面偏好，没有单独的英文收录地址。

生产 Nginx 按路径读取对应的 `index.html`，直接访问 `index.html` 地址会以 HTTP 308 转到对应的正式路径并保留参数，旧宏观入口也使用 HTTP 308 跳转；不存在的页面返回 404 和可继续导航的页面，不再返回首页的 200 响应。个人资产研究路径仍交给浏览器路由处理，所用 `app.html` 仅供 Nginx 内部返回。更新这些规则与页面需要按部署流程执行，修改本地代码不会自动更新服务器。

策略跟踪使用独立的 `/strategy-comparison/index.html`，直达和分享时都有自己的标题。公开品种搜索只调用行情服务，不读取个人脚本或文档。美元流动性刷新按数据源分别保存；部分失败记为 warning，全部失败记为 error。过期数据不参与当前评分，历史曲线仍按各自观测日期计算；`/health` 的 `liquidity` 项报告刷新状态和过期来源，相关异常使总状态显示 degraded，存活检查不受影响。

JSON-LD 只输出网站和页面信息，不包含界面没有展示的引用或面包屑。数据来源仍放在工具原有的信息位置与项目文档中。搜索爬虫沿用现有公开抓取规则；没有为 GEO 增设专用文本文件、问答或虚构的评价。股票目录的翻页和市场榜单的筛选属于工具交互，目前不生成独立的收录地址；个人研究详情同样不作为公开内容收录。本站没有视频观看页，因此没有视频站点地图。

默认正式域名为 `https://trade.blacknico.com`。更换域名时，公开构建设置 `VITE_PUBLIC_ORIGIN`，并同步修改 Nginx 的域名与证书。Google Search Console 的 HTML 标签验证可通过构建变量 `VITE_GOOGLE_SITE_VERIFICATION` 写入 Google 提供的原始验证码，自动生成验证标签；也可以使用 Google 提供的 DNS TXT 记录验证，无需更改代码。未设置验证码时不生成空标签。

网站更新到服务器后，在 [Google Search Console](https://search.google.com/search-console) 添加网址前缀资源 `https://trade.blacknico.com/`，按界面完成所有权验证，提交 `https://trade.blacknico.com/sitemap.xml`。使用「网址检查」确认首页、定投、资产对比、减半周期和美元流动性页面能被读取，再请求编入索引。验证码与账户验证必须使用实际账号提供的信息，不能用示例值代替。

Search Console 的「效果」可查看实际带来展示和点击的搜索词、入口页与变化，无需为此加载访问者追踪脚本。推广时直接链接到对应工具，例如定投计算使用 `/tools/dca`、比价使用 `/tools/compare`；可以附上自己的操作过程和结果图。先观察真实搜索词和反馈，再调整页面内容，避免批量生成只有品种名不同的重复页面。搜索量、排名与收录时间需要实际数据确认。

相关官方说明：[JavaScript 页面与搜索](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics)、[网站地图](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap)。
