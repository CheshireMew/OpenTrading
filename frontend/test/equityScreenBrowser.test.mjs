import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'

function installFixtures(browser) {
  const tickers = ['AAPL', 'NVDA', 'SPY', ...Array.from({ length: 15 }, (_, i) => 'TEST' + i)]
  const items = tickers.map(ticker => ({
    ticker, name: ticker + ' Corporation', name_zh: ticker === 'AAPL' ? '苹果' : '', logo_url: null, market: 'US',
    asset_type: ticker === 'SPY' ? 'etf' : 'stock', platforms: ['binance'], trading_types: ['spot'],
    offerings: [{ platform: 'binance', symbol: ticker + 'BUSDT', trading_type: 'spot', source_id: 'binance_bstocks',
      product: 'bStocks', quote: 'USDT', status: 'TRADING', url: 'https://www.binance.com/' }],
  }))
  const tokens = tickers.map(ticker => ({
    ticker, chart_id: 'binance:spot:' + ticker + 'BUSDT', symbol: ticker + 'BUSDT', shares_per_token: 1, source_id: 'binance_bstocks',
  }))
  tokens.push({ ticker: 'NVDA', chart_id: 'web3:bsc:0x' + 'a'.repeat(40), symbol: 'NVDAon', shares_per_token: 1.01, source_id: 'binance_alpha' })
  const calls = { quotes: [], reports: [], bars: [], revised: false }
  browser.respond('/api/v1/equities/catalog', { items, tokens, sources: [], updated_at: new Date().toISOString(), complete: true })
  browser.respond('/api/v1/chart-workspace/defaults/watchlists', [{ id: 'favorites', name: 'Favorites', version: 1, data: { symbols: [tokens[0].chart_id] } }])
  browser.respond('/api/v1/chart-workspace/defaults/scripts', [{
    id: 'saved', name: 'Saved condition', version: 1,
    data: { source: '//@version=6\nindicator("Saved")\nalertcondition(close == 101, "AAPL", "Yes")' },
  }])
  browser.respond('/api/v1/equities/screener', request => {
    const params = new URL(request.url, browser.origin).searchParams
    const keys = params.get('symbols').split(',')
    const timeframe = params.get('timeframe')
    const step = { '15m': 900000, '1h': 3600000 }[timeframe]
    const close = Number(params.get('close_time')) || Math.floor(Date.now() / step) * step
    const rich = params.get('bars') === 'true'
    calls[rich ? 'bars' : 'quotes'].push({ keys, cutoff: params.get('close_time'), close })
    return {
      timeframe, close_time: close,
      items: keys.map(key => {
        const active = !key.startsWith('web3:')
        const price = key.includes('AAPL') ? 101 : 102
        const end = active ? close : close - step
        const rvol = key.includes('NVDA') ? 3 : 1
        return {
          chart_id: key, price, status: active ? 'ok' : 'stale', close_time: end, last_trade_time: end, count: 120,
          history_id: key + end + (rich && calls.revised ? '-revision' : ''),
          gaps: active ? 0 : 1, change: 0, rvol, atr: 2, atr_pct: 200 / price, sma20: price, sma60: price, sma120: price,
          mintick: .01, mincontract: .001,
          bars: rich ? Array.from({ length: 120 }, (_, i) => [end - step * (120 - i), price, price + 1, price - 1, price, i === 119 ? 10 * rvol : 10]) : null,
        }
      }),
    }
  })
  browser.respond('/api/v1/equities/financials', request => {
    const keys = new URL(request.url, browser.origin).searchParams.get('tickers').split(',')
    calls.reports.push(...keys)
    return { items: keys.map(ticker => ({
      ticker, status: 'ok', earnings_per_share: 5, book_per_share: 10, gross_margin: 33,
      roe: 15, liabilities_pct: 45, current_ratio: 2, filed: '2026-05-01', period_end: '2026-03-31', source: 'https://data.sec.gov/test',
    })) }
  })
  return calls
}

const setup = `
  const {createApp, createPinia, createRouter, createMemoryHistory, nextTick} = await import('/test/helpers/vuePage.ts')
  const i18n = (await import('/src/i18n/index.ts')).default
  i18n.global.locale.value = 'zh-CN'
  await import('/src/style.css')
  ;(await import('/src/composables/useTheme.ts')).useTheme().theme.value = 'dark'
  window.errors = []
  window.addEventListener('error', e => errors.push(e.message))
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  const Page = (await import('/src/views/indicators/EquityMarket.vue')).default
  document.getElementById('app').style.container = 'app-content / inline-size'
  window.router = createRouter({history: createMemoryHistory(), routes: [
    { name: 'EquityMarket', path: '/indicators/equities', component: Page },
    { name: 'Dashboard', path: '/', component: Page },
  ]})
  await router.push('/indicators/equities')
  window.app = createApp(Page).use(createPinia()).use(i18n).use(router)
  app.config.errorHandler = error => errors.push(String(error))
  app.mount('#app')
  window.el = selector => document.querySelector(selector)
  window.all = selector => [...document.querySelectorAll(selector)]
  window.count = () => all('.es-table tbody tr').length
  window.set = (node, value, type = 'change') => { node.value = value; node.dispatchEvent(new Event(type, { bubbles: true })) }
  window.wait = async predicate => {
    const deadline = Date.now() + 12000
    while (!predicate()) {
      if (Date.now() > deadline || errors.length) throw Error(String(predicate) + ' ' + errors.join() + ' ' + document.body.innerText.slice(0, 750))
      await new Promise(r => setTimeout(r, 30))
    }
    await nextTick()
  }
  await wait(() => el('.eq-list-item'))
  all('.eq-market-tabs a')[1].click()
  await wait(() => count() === 18 && el('option[value="favorites"]'))
  return { first: el('.es-ticker strong').textContent, width: document.documentElement.scrollWidth, errors }
`

test('stock screens share closed bars with a real browser Pine worker, respect prefilters and keep directory state', {
  timeout: 90000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const browser = await browserSession()
  const calls = installFixtures(browser)
  try {
    const page = await browser.page(await browser.context(), { evaluateTimeout: 45000 })
    await page.viewport(1340, 840)
    const initial = await page.evaluate(setup)
    assert.deepEqual(initial, { first: 'NVDA', width: 1340, errors: [] })
    assert.equal(calls.quotes.length, 2)
    assert.equal(Number(calls.quotes[1].cutoff), calls.quotes[0].close)
    assert.equal(calls.bars.length + calls.reports.length, 0)
    const filtered = await page.evaluate(`
      const include = el('.es-status input')
      include.click()
      await wait(() => count() === 19)
      include.click()
      const list = el('option[value="favorites"]').parentElement
      set(list, 'favorites')
      await wait(() => count() === 1 && el('.es-ticker strong').textContent === 'AAPL')
      set(list, '')
      el('.es-add').click()
      await wait(() => el('.es-inline-editor'))
      el('.es-inline-editor button[type=submit]').click()
      await wait(() => count() === 1 && el('.es-ticker strong').textContent === 'NVDA')
      el('.es-preset-controls button').click()
      await wait(() => el('.es-inline-editor input'))
      set(el('.es-inline-editor input'), 'High volume', 'input')
      await wait(() => !el('.es-inline-editor button').disabled)
      el('.es-inline-editor button').click()
      await wait(() => el('option[value="saved-0"]'))
      all('.es-views button')[2].click()
      await wait(() => el('.es-table tbody a[href^="https://data.sec.gov"]'))
      return el('.es-table tbody').innerText
    `)
    assert.match(filtered, /20\.40/)
    assert.deepEqual(calls.reports, ['NVDA'])
    calls.revised = true
    await page.evaluate(`
      all('.eq-market-tabs a')[2].click()
      await wait(() => el('.es-run') && !el('.es-run').disabled)
      el('.es-run').click()
      await wait(() => el('.es-pine [role=alert]')?.textContent.includes('快照不一致'))
      if (el('.es-pine-results strong')) throw Error('Revised history produced a false signal')
    `)
    calls.revised = false
    const scan = await page.evaluate(`
      await wait(() => el('.es-run') && !el('.es-run').disabled)
      el('.es-run').click()
      await wait(() => el('.es-pine-results strong'))
      const sample = [count(), el('.es-pine-results strong')?.textContent, el('.es-table td.es-ticker a')?.getAttribute('href')]
      set(el('.es-pine-results input[type=number]'), '1', 'input')
      await wait(() => count() === 0)
      set(el('.es-pine-results select'), 'plot:RVOL')
      await wait(() => count() === 1)
      return sample
    `)
    assert.equal(scan[0], 1)
    assert.match(scan[1], /1 \/ 1/)
    assert.match(decodeURIComponent(scan[2]), /symbol=binance:spot:NVDABUSDT&timeframe=15m/)
    assert.deepEqual(calls.bars[0].keys, ['binance:spot:NVDABUSDT'])
    assert.equal(calls.bars.length, 2)
    await page.viewport(390, 830)
    const last = await page.evaluate(`
      await wait(() => el('.es-toggle').offsetWidth && !el('.es-conditions').offsetWidth)
      el('.es-toggle').click()
      await wait(() => el('.es-chip button:last-child').offsetWidth)
      el('.es-chip button:last-child').click()
      el('.es-toggle').click()
      all('.es-views button')[0].click()
      await wait(() => count() === 18 && !el('.es-pine-results') && el('option[value="saved"]'))
      el('.es-status input').click()
      await wait(() => count() === 19)
      const labels = all('.es-old .es-token')
      if (!labels.some(l => l.textContent.includes('本周期无成交')) ||
          labels.some(l => !l.clientWidth || l.scrollWidth > l.clientWidth)) throw Error('Mobile inactive label clipped')
      el('.es-status input').click()
      await wait(() => count() === 18)
      set(el('.es-pine select'), 'saved')
      await wait(() => !el('.es-run').disabled)
      el('.es-run').click()
      await wait(() => el('.es-pine-results strong') && count() === 1)
      const hit = el('.es-ticker strong').textContent
      const width = document.documentElement.scrollWidth
      set(el('.es-pine select'), '')
      await wait(() => el('.es-editor textarea'))
      set(el('.es-editor textarea'), 'indicator("No version")', 'input')
      await wait(() => !el('.es-run').disabled)
      el('.es-run').click()
      await wait(() => el('.es-pine [role=alert]') && !el('.es-pine-results'))
      set(el('.es-editor textarea'), '//@version=6\\nindicator("My values")\\nplot(close - 101, "Change")', 'input')
      await wait(() => !el('.es-run').disabled)
      el('.es-run').click()
      await wait(() => el('.es-progress'))
      el('.es-run').click()
      await wait(() => !el('.es-progress') && !el('.es-pine-results'))
      el('.es-run').click()
      await wait(() => el('.es-pine-results strong') && count() === 17)
      set(el('.es-toolbar input[type=search]'), '苹果', 'input')
      await wait(() => count() === 1 && !el('.es-pine-results'))
      all('.es-frame button')[2].click()
      await wait(() => !el('.es-refresh button').disabled && count() === 1)
      set(el('.es-toolbar input[type=search]'), '', 'input')
      await wait(() => !el('.es-pine-results') && count() === 18)
      all('.eq-market-tabs a')[0].click()
      await wait(() => el('#eq-search-input'))
      all('.eq-market-tabs a')[1].click()
      await wait(() => count() === 18)
      el('.es-toggle').click()
      await wait(() => el('.es-preset-controls select').offsetWidth)
      set(el('.es-preset-controls select'), 'saved-0')
      await wait(() => count() === 1 && el('.es-ticker strong').textContent === 'NVDA')
      app.unmount()
      return { hit, width, errors }
    `)
    assert.deepEqual(last, { hit: 'AAPL', width: 390, errors: [] })
    assert.deepEqual(calls.quotes[2].keys, ['binance:spot:AAPLBUSDT'])
    await page.close()
  } finally { await browser.close() }
})
