import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  SEARCH_PAGES, getSearchPage, pageMetadata, renderMetadata,
} from '../src/app/seo.mjs'
import { renderSearchDocument, renderSitemap, renderRobots, searchPages } from '../scripts/search-pages.mjs'
import { browserSession } from './helpers/browserSession.mjs'

const template = await readFile(new URL('../index.html', import.meta.url), 'utf8')

test('strategy tracking has its own initial title, canonical and share metadata',()=>{
  const html=renderSearchDocument(template,'/strategy-comparison')
  assert.ok(html.includes('<title>策略跟踪 · OpenTrading</title>'))
  assert.ok(html.includes('property="og:title" content="策略跟踪 · OpenTrading"'))
  assert.ok(html.includes('rel="canonical" href="https://trade.blacknico.com/strategy-comparison"'))
  assert.equal(getSearchPage('/strategy-comparison','en').heading,'Strategy tracking')
})

test('public documents keep distinct metadata and a concise fallback without adding tool descriptions', () => {
  const titles = new Set(), descriptions = new Set()
  for (const entry of SEARCH_PAGES) {
    const current = getSearchPage(entry.path)
    const html = renderSearchDocument(template, entry.path)
    assert.equal((html.match(/<title>/g) ?? []).length, 1)
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1)
    const body = html.match(/<body>([\s\S]*?)<\/body>/)[1]
    assert.ok(body.includes(`<noscript><main`), entry.path)
    assert.ok(body.includes(current.labels.javascript), entry.path)
    assert.ok(!body.includes(current.description), entry.path)
    assert.ok(!body.includes('<section') && !body.includes('<details'), entry.path)
    assert.ok(html.includes(`rel="canonical" href="https://trade.blacknico.com${entry.path}"`))
    assert.ok(html.includes('content="index, follow, max-image-preview:large"'))
    assert.ok(html.includes('name="twitter:card" content="summary_large_image"'))
    assert.ok(html.includes('property="og:image" content="https://trade.blacknico.com/social-card.png"'))
    const schema = JSON.parse(html.match(/type="application\/ld\+json">(.*?)<\/script>/s)[1])
    assert.equal(schema['@graph'].find(item => item['@type'] === 'WebPage').url, 'https://trade.blacknico.com' + entry.path)
    assert.equal(schema['@graph'].find(item => item['@type'] === 'WebPage').citation, undefined)
    assert.ok(!schema['@graph'].some(item => item['@type'] === 'BreadcrumbList'))
    for (const related of SEARCH_PAGES) assert.ok(html.includes(`href="${related.path}"`), related.path)
    titles.add(current.heading); descriptions.add(current.description)
  }
  assert.equal(titles.size, SEARCH_PAGES.length)
  assert.equal(descriptions.size, SEARCH_PAGES.length)
})

test('canonical URLs discard parameters and aliases while personal and missing pages remain noindex', () => {
  const current = getSearchPage('/tools/dca/?amount=100&symbol=BTC#results')
  assert.equal(pageMetadata(current).canonical, 'https://trade.blacknico.com/tools/dca')
  assert.equal(getSearchPage('/indicators/market-data').path, '/indicators/macro-signals/dollar-liquidity')
  assert.equal(getSearchPage('/indicators/market-signals').path, '/indicators/macro-signals/bitcoin')
  for (const pathname of ['/settings', '/research', '/research/assets/BTC/USDT', '/research/screeners', '/referrals', '/absent']) {
    const info = getSearchPage(pathname)
    assert.equal(info.indexable, false)
    assert.ok(renderMetadata(info).includes('noindex, follow'))
    assert.equal(pageMetadata(info).structuredData, null)
    assert.ok(!renderSitemap().includes('<loc>https://trade.blacknico.com' + pathname + '</loc>'))
  }
  assert.ok(renderMetadata(current, { publicSite: false }).includes('noindex, follow'))
  assert.equal(getSearchPage('/tools/dca', 'en').heading, 'DCA Simulator')
})

test('public and local builds emit correct crawl files, verification tags and route-specific documents', () => {
  for (const publicSite of [true, false]) {
    const plugin = searchPages({ publicSite, origin: 'https://example.com', verification: 'actual-token"value' })
    const bundle = { 'index.html': { type: 'asset', source: template } }, assets = new Map()
    plugin.generateBundle.handler.call({ emitFile: asset => assets.set(asset.fileName, asset.source) }, {}, bundle)
    assert.ok(bundle['index.html'].source.includes('content="actual-token&quot;value"'))
    for (const entry of SEARCH_PAGES.filter(entry => entry.path !== '/')) {
      assert.ok(assets.get(entry.path.slice(1) + '/index.html').includes(entry.locales['zh-CN'].heading))
    }
    assert.ok(assets.get('settings/index.html').includes('noindex, follow'))
    assert.ok(assets.get('404.html').includes('页面不存在'))
    assert.ok(assets.get('app.html').includes('noindex, follow'))
    assert.equal(assets.get('robots.txt'), publicSite ? renderRobots('https://example.com') : 'User-agent: *\nDisallow: /\n')
    assert.equal((assets.get('sitemap.xml').match(/<loc>/g) ?? []).length, publicSite ? SEARCH_PAGES.length : 0)
    assert.ok(!assets.get('sitemap.xml').includes('blacknico.com'))
    assert.ok(assets.get('indicators/market-data/index.html').includes('http-equiv="refresh"'))
  }
})

test('live metadata follows navigation and language without adding SEO panels to the interface', {
  timeout: 90_000,
  skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const session = await browserSession()
  try {
    const page = await session.page(await session.context())
    await page.viewport(1365, 900)
    const result = await page.evaluate(`
      history.replaceState({}, '', '/tools/dca?utm_source=seo-check#results');
      const { toolsApi } = await import('/src/modules/tools/api.ts');
      const { marketCatalogApi, marketLiveApi, marketInsightApi } = await import('/src/modules/market/api.ts');
      toolsApi.getContract = async () => ({
        dca_defaults: { symbol: 'BTC/USDT', amount: 100, start_date: '', investment_time: '00:00', timezone: 'Asia/Shanghai', strategy: 'standard', strategy_params: { multiplier: 2 } },
        dca_multiplier_default: 2, dca_max_days: 3650,
        dca_strategies: ['standard', 'ema_deviation', 'rsi_dynamic', 'ahr999', 'fear_greed', 'value_averaging'],
      });
      marketCatalogApi.getSymbols = async () => [{ symbol: 'BTC/USDT', name: 'BTC/USDT', asset_class: 'crypto', currency: 'USDT', market: 'CRYPTO' }];
      marketLiveApi.getRealtime = async () => ({ current_price: 123, status: 'fresh', indicators: { rsi: 42 } });
      marketInsightApi.getIndicators = async () => [{ indicator_id: 'FEAR_GREED', current_value: 40 }];
      await import('/src/main.ts');
      const { default: router } = await import('/src/router/index.ts');
      const { default: i18n } = await import('/src/i18n/index.ts');
      await router.isReady();
      const wait = async condition => { for (let i = 0; i < 150; i++) { if (condition()) return; await new Promise(r => setTimeout(r, 100)); } throw Error('SEO interface did not settle: ' + document.body.innerText.slice(0, 300)); };
      await wait(() => document.querySelector('.dca-configuration form') && document.title.includes('定投'));
      const head = () => ({ title: document.title, description: document.querySelector('meta[name="description"]').content,
        canonical: document.querySelector('link[rel="canonical"]').href, robots: document.querySelector('meta[name="robots"]').content,
        locale: document.documentElement.lang, og: document.querySelector('meta[property="og:title"]').content,
        canonicalCount: document.querySelectorAll('link[rel="canonical"]').length,
        descriptionCount: document.querySelectorAll('meta[name="description"]').length,
        schema: document.querySelector('#opentrading-structured-data')?.textContent ?? null,
        panels: document.querySelectorAll('.app-page-guide,.tool-guide,.search-document').length,
        oldCopy: document.body.innerText.includes('历史价格与计算边界') });
      const dca = head();
      i18n.global.locale.value = 'en';
      await wait(() => document.title.includes('DCA Simulator'));
      const english = head();
      await router.push('/settings?personal=true'); await wait(() => document.title.includes('Settings'));
      const personal = head();
      i18n.global.locale.value = 'zh-CN'; await router.push('/tools/halving');
      await wait(() => document.title.includes('减半周期'));
      const halving = head();
      window.__seoNavigationMarker = 'preserved';
      document.querySelector('.app-sidebar-navigation a[href="/tools/dca"]').click();
      await wait(() => router.currentRoute.value.path === '/tools/dca' && document.title.includes('定投'));
      return { dca, english, personal, halving, routed: head(), marker: window.__seoNavigationMarker };
    `)
    assert.equal(result.dca.canonical, 'https://trade.blacknico.com/tools/dca')
    assert.ok(result.dca.robots.startsWith('index'))
    assert.equal(result.english.locale, 'en')
    assert.ok(result.personal.robots.startsWith('noindex'))
    assert.equal(result.personal.schema, null)
    assert.ok(result.halving.schema)
    assert.equal(result.marker, 'preserved')
    for (const head of [result.dca, result.english, result.personal, result.halving, result.routed]) {
      assert.equal(head.canonicalCount, 1); assert.equal(head.descriptionCount, 1)
      assert.equal(head.title, head.og)
      assert.equal(head.panels, 0); assert.equal(head.oldCopy, false)
    }
    if (process.env.OPENTRADING_TEST_ARTIFACTS) {
      await page.viewport(390, 844)
      const mobile = await page.evaluate(`
        await new Promise(r => setTimeout(r, 250));
        return { width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
          panels: document.querySelectorAll('.app-page-guide,.tool-guide').length, form: !!document.querySelector('.dca-configuration form') };
      `)
      assert.equal(mobile.content, mobile.width)
      assert.equal(mobile.panels, 0); assert.equal(mobile.form, true)
      await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'dca-clean-mobile.png'), await page.screenshot())
      await page.viewport(1365, 900)
      const root = await page.evaluate(`
        const { default: router } = await import('/src/router/index.ts'); await router.push('/');
        for (let i = 0; i < 100 && !document.querySelector('.cw-bottom-tabs'); i++) await new Promise(r => setTimeout(r, 100));
        return { title: document.title, ready: !!document.querySelector('.cw-bottom-tabs'),
          guide: !!document.querySelector('.tool-guide'), oldEntry: document.querySelector('.cw-bottom-tabs')?.innerText.includes('使用说明') };
      `)
      assert.ok(root.title.includes('Pine')); assert.equal(root.ready, true)
      assert.equal(root.guide, false); assert.equal(root.oldEntry, false)
      await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'chart-clean-desktop.png'), await page.screenshot())
    }
    await page.close()
  } finally { await session.close() }
})
