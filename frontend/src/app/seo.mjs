export const DEFAULT_SITE_ORIGIN = 'https://trade.blacknico.com'
export const SOCIAL_IMAGE_PATH = '/social-card.png'
const page = (path, zhTitle, zhDescription, enTitle, enDescription) => ({
  path,
  locales: {
    'zh-CN': { heading: zhTitle, description: zhDescription },
    en: { heading: enTitle, description: enDescription },
  },
})

// Search and share metadata describe the existing tools without adding interface copy.
export const SEARCH_PAGES = [
  page('/', '行情图表与 Pine 历史模拟', '在线行情图表、技术指标与 Pine 脚本历史模拟。', 'Market charts and Pine backtesting', 'Market charts, technical indicators and historical Pine strategy simulations.'),
  page('/strategy-comparison', '策略跟踪', '对比唐奇安、时间序列动量、中性区动量、Aroon 趋势策略、超级趋势策略与买入持有的模拟收益和历史回测。', 'Strategy tracking', 'Compare paper returns and historical backtests for Donchian, time-series momentum, neutral-zone momentum, Aroon Trend, Supertrend and buy and hold.'),
  page('/tools/dca', '定投模拟', '按资产、每日金额和开始日期计算历史定投收益。', 'DCA Simulator', 'Calculate historical daily investment results by asset, amount and start date.'),
  page('/tools/compare', '资产对比', '对比两种资产的价格、比价 K 线和历史统计。', 'Asset comparison', 'Compare two assets using price charts, ratio candles and historical statistics.'),
  page('/tools/halving', '比特币减半周期', '查看比特币历次减半、历史价格与当前周期进度。', 'Bitcoin halving cycles', 'View Bitcoin halving events, historical prices and cycle progress.'),
  page('/indicators/macro-signals/dollar-liquidity', '美元流动性', '查看美元流动性指标、历史曲线和变化驱动。', 'US dollar liquidity', 'View dollar liquidity indicators, historical charts and change drivers.'),
  page('/indicators/macro-signals/bitcoin', '比特币指标', '查看比特币链上、市场情绪和技术指标。', 'Bitcoin indicators', 'View Bitcoin on-chain, market sentiment and technical indicators.'),
  page('/indicators/asset-observation', '资产观察', '查看资产历史价格、阶段涨跌与回撤。', 'Asset observation', 'View asset price history, period performance and drawdowns.'),
  page('/indicators/binance-market', 'Binance 合约市场', '查看 Binance 合约市场排行、资金费率与持仓数据。', 'Binance futures markets', 'View Binance futures rankings, funding rates and open interest.'),
  page('/indicators/web3-rank', 'Web3 代币排行', '按链和市场条件查看 Web3 代币排行。', 'Web3 token rankings', 'Browse Web3 token rankings by chain and market criteria.'),
  page('/indicators/equities', '股票相关品种与股指', '搜索股票相关品种与股指，查看来源和行情。', 'Equity instruments and indices', 'Search equity-related instruments and stock indices and view their sources and prices.'),
]

const CLIENT_PAGE_TITLES = {
  '/settings': { 'zh-CN': '配置中心', en: 'Settings' },
  '/referrals': { 'zh-CN': '新手福利', en: 'Exchange offers' },
  '/research': { 'zh-CN': '研究工作台', en: 'Research workspace' },
  '/research/screeners': { 'zh-CN': '市场筛选', en: 'Market screeners' },
  '/indicators/macro-signals': { 'zh-CN': '宏观信号', en: 'Macro signals' },
}
export const CLIENT_PAGE_PATHS = Object.keys(CLIENT_PAGE_TITLES)
export const SEARCH_REDIRECTS = {
  '/indicators/market-signals': '/indicators/macro-signals/bitcoin',
  '/indicators/market-data': '/indicators/macro-signals/dollar-liquidity',
}
const labels = {
  'zh-CN': { tools: '工具', javascript: '请启用 JavaScript 使用此工具。', unavailable: '页面不存在', private: '个人工具', back: '打开行情图表' },
  en: { tools: 'Tools', javascript: 'Enable JavaScript to use this tool.', unavailable: 'Page not found', private: 'Personal tools', back: 'Open market charts' },
}

export function normalizePagePath(path) {
  return String(path).split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/'
}

export function resolveSiteOrigin(value = DEFAULT_SITE_ORIGIN) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('The public site origin must be an HTTPS origin without a path, query or credentials.')
  }
  return url.origin
}

export function getSearchPage(path, locale = 'zh-CN', fallbackTitle) {
  const language = locale === 'en' ? 'en' : 'zh-CN'
  const normalized = normalizePagePath(path)
  const canonicalPath = SEARCH_REDIRECTS[normalized] ?? normalized
  const entry = SEARCH_PAGES.find(item => item.path === canonicalPath)
  if (entry) return { ...entry.locales[language], path: canonicalPath, locale: language, indexable: true, labels: labels[language] }
  const clientPage = CLIENT_PAGE_PATHS.includes(normalized) || normalized.startsWith('/research/assets/')
  const heading = fallbackTitle || CLIENT_PAGE_TITLES[normalized]?.[language] || (clientPage ? labels[language].private : labels[language].unavailable)
  return { heading, description: heading + ' · OpenTrading', path: normalized, locale: language, indexable: false, labels: labels[language] }
}

export const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
export const serializeJsonLd = value => JSON.stringify(value).replace(/</g, '\\u003c')
export function pageMetadata(current, { origin = DEFAULT_SITE_ORIGIN, publicSite = true } = {}) {
  const site = resolveSiteOrigin(origin)
  const canonical = site + current.path
  const title = `${current.heading} · OpenTrading`
  const indexable = publicSite && current.indexable
  return {
    title, canonical, description: current.description,
    robots: indexable ? 'index, follow, max-image-preview:large' : 'noindex, follow',
    image: site + SOCIAL_IMAGE_PATH, locale: current.locale === 'en' ? 'en_US' : 'zh_CN',
    structuredData: indexable ? {
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebSite', '@id': site + '/#website', url: site + '/', name: 'OpenTrading', inLanguage: ['zh-CN', 'en'] },
        { '@type': 'WebPage', '@id': canonical + '#webpage', url: canonical, name: title, description: current.description, inLanguage: current.locale, isPartOf: { '@id': site + '/#website' } },
      ],
    } : null,
  }
}

export function renderMetadata(current, options) {
  const meta = pageMetadata(current, options)
  const tag = (attribute, name, value) => `<meta ${attribute}="${name}" content="${escapeHtml(value)}" />`
  return [
    `<title>${escapeHtml(meta.title)}</title>`,
    tag('name', 'description', meta.description), tag('name', 'robots', meta.robots),
    `<link rel="canonical" href="${escapeHtml(meta.canonical)}" />`,
    tag('property', 'og:type', 'website'), tag('property', 'og:site_name', 'OpenTrading'),
    tag('property', 'og:title', meta.title), tag('property', 'og:description', meta.description),
    tag('property', 'og:url', meta.canonical), tag('property', 'og:locale', meta.locale),
    tag('property', 'og:image', meta.image), tag('property', 'og:image:width', '1200'), tag('property', 'og:image:height', '630'),
    tag('property', 'og:image:alt', 'OpenTrading — Market charts, DCA and market research'),
    tag('name', 'twitter:card', 'summary_large_image'), tag('name', 'twitter:title', meta.title),
    tag('name', 'twitter:description', meta.description), tag('name', 'twitter:image', meta.image),
    tag('name', 'twitter:image:alt', 'OpenTrading — Market charts, DCA and market research'),
    ...(meta.structuredData ? [`<script id="opentrading-structured-data" type="application/ld+json">${serializeJsonLd(meta.structuredData)}</script>`] : []),
  ].join('\n    ')
}

export function applyPageMetadata(document, current, options) {
  const meta = pageMetadata(current, options)
  document.documentElement.lang = current.locale
  document.title = meta.title
  const set = (selector, tag, attributes) => {
    const matches = [...document.head.querySelectorAll(selector)]
    const node = matches.shift() ?? document.createElement(tag)
    for (const duplicate of matches) duplicate.remove()
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
    if (!node.parentNode) document.head.append(node)
    return node
  }
  set('meta[name="description"]', 'meta', { name: 'description', content: meta.description })
  set('meta[name="robots"]', 'meta', { name: 'robots', content: meta.robots })
  set('link[rel="canonical"]', 'link', { rel: 'canonical', href: meta.canonical })
  const tags = {
    'og:type': 'website', 'og:site_name': 'OpenTrading', 'og:title': meta.title,
    'og:description': meta.description, 'og:url': meta.canonical, 'og:locale': meta.locale,
    'og:image': meta.image, 'og:image:width': '1200', 'og:image:height': '630',
    'og:image:alt': 'OpenTrading — Market charts, DCA and market research',
    'twitter:card': 'summary_large_image', 'twitter:title': meta.title,
    'twitter:description': meta.description, 'twitter:image': meta.image,
    'twitter:image:alt': 'OpenTrading — Market charts, DCA and market research',
  }
  for (const [name, content] of Object.entries(tags)) {
    const attribute = name.startsWith('og:') ? 'property' : 'name'
    set(`meta[${attribute}="${name}"]`, 'meta', { [attribute]: name, content })
  }
  if (meta.structuredData) {
    set('#opentrading-structured-data', 'script', { id: 'opentrading-structured-data', type: 'application/ld+json' }).textContent = serializeJsonLd(meta.structuredData)
  } else document.getElementById('opentrading-structured-data')?.remove()
}
