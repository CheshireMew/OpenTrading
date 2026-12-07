import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

test('account history syncs every five minutes, pauses safely, and accepts only verified local credentials', {
  timeout: 90_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const session = await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  const configured = { configured: true, apiKeyPreview: 'demo********last', apiSecretSet: true,
    markets: ['usdm'], historyDays: 30, readOnly: true, checkedAt: Date.now(), ipRestricted: false }
  let saved = null
  session.respond('/api/v1/binance-account', async request => {
    if (request.method === 'PUT') {
      let body = ''; for await (const part of request) body += part
      saved = JSON.parse(body)
      configured.historyDays = saved.historyDays ?? configured.historyDays
    }
    return configured
  })
  try {
    await page.viewport(1440, 900)
    await page.evaluate(`(await import('/src/composables/useTheme.ts')).useTheme().theme.value='dark'`)
    assert.deepEqual(await mountWorkspace(page), [])
    const shown = await page.evaluate(`
      window.accountTimers=new Map();let timerId=-1;
      const originalTimeout=window.setTimeout,originalClear=window.clearTimeout;
      window.setTimeout=(fn,delay,...args)=>{
        if(delay!==300000)return originalTimeout(fn,delay,...args);
        const id=timerId--;accountTimers.set(id,()=>fn(...args));return id;
      };
      window.clearTimeout=id=>{if(!accountTimers.delete(id))originalClear(id);};
      window.restoreAccountClock=()=>{window.setTimeout=originalTimeout;window.clearTimeout=originalClear;};
      window.advanceAccountClock=async()=>{for(const [id,run] of [...accountTimers]){accountTimers.delete(id);run();}await settle();};
      window.accountApi = (await import('/src/modules/system/api.ts')).systemApi;
      window.accountQueries = [];
      window.accountFailureStatus=null;
      accountApi.binanceTrades = async (symbol, days, refresh) => {
        accountQueries.push({symbol,days,refresh});
        if(accountFailureStatus){const {ApiRequestError}=await import('/src/api/request.ts');throw new ApiRequestError('fixture permission or connection failure',{status:accountFailureStatus});}
        const rows=renderer().sourceBars.length?renderer().sourceBars:renderer().drawingBars;
        const last=rows.at(-1),previous=rows.at(-2),base=symbol.startsWith('ETH')?200:100;
        return {symbol,start:rows[0].time,end:Date.now(),updatedAt:Date.now(),complete:true,warnings:[],sources:['usdm:BTCUSDC'],
          trades:[{id:'usdm:BTCUSDC:1',tradeId:'1',orderId:'1',market:'usdm',symbol:'BTCUSDC',time:previous.time+1000,price:base+.5,quantity:.002,side:'BUY',positionSide:'LONG',realizedPnl:0,settlementAsset:'USDC'},
                  {id:'usdm:BTCUSDC:2',tradeId:'2',orderId:'2',market:'usdm',symbol:'BTCUSDC',time:last.time+1000,price:base+1,quantity:.002,side:'SELL',positionSide:'LONG',realizedPnl:.001,settlementAsset:'USDC'}]};
      };
      document.querySelector('[data-my-trades]').click();
      await waitFor(()=>renderer().accountTrades.trades.length===2);await settle();
      const button=document.querySelector('[data-my-trades]'),canvas=workspace.active.host.querySelector('canvas[data-account-trades]');
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      let painted=0,first;
      for(let i=0;i<pixels.length;i+=4)if(pixels[i+3]){painted++;if(!first&&pixels[i+1]>100&&pixels[i+2]>50)first={x:i/4%canvas.width,y:Math.floor(i/4/canvas.width)}}
      const rect=canvas.getBoundingClientRect();
      return {pressed:button.getAttribute('aria-pressed'),label:button.textContent,markers:Number(canvas.dataset.markerCount),painted,
        rangeSelector:!!document.querySelector('.cw-account-days'),timers:accountTimers.size,
        beforeMA:button.compareDocumentPosition([...document.querySelectorAll('.cw-indicator-shortcuts button')].find(button=>button.textContent==='MA'))&Node.DOCUMENT_POSITION_FOLLOWING,
        point:first?{x:rect.left+first.x*rect.width/canvas.width,y:rect.top+first.y*rect.height/canvas.height}:null,queries:accountQueries,errors};
    `)
    assert.equal(shown.pressed, 'true')
    assert.equal(shown.label.trim(), '我的交易')
    assert.equal(shown.rangeSelector, false)
    assert.ok(shown.beforeMA)
    assert.equal(shown.markers, 2)
    assert.ok(shown.painted > 20)
    assert.deepEqual(shown.queries, [{ symbol: 'BTCUSDT', days: 30, refresh: true }])
    assert.equal(shown.timers, 1)
    assert.deepEqual(shown.errors, [])
    if (process.env.OPENTRADING_TEST_ARTIFACTS) {
      await mkdir(process.env.OPENTRADING_TEST_ARTIFACTS, { recursive: true })
      await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'account-trade-markers.png'), await page.screenshot())
    }
    assert.ok(shown.point)
    await page.mouse('mouseMoved', shown.point.x, shown.point.y)
    const tooltip = await page.evaluate(`await settle(); return {text:document.querySelector('.cw-account-tooltip')?.textContent ?? '',hit:renderer().accountTrades.hitAt?.(input.x,input.y)?.id,element:document.elementFromPoint(input.x,input.y)?.className}`, shown.point)
    assert.ok(tooltip.text.includes('BTCUSDC') && tooltip.text.includes('数量'), JSON.stringify({tooltip,point:shown.point}))

    const synced = await page.evaluate(`
      const before=accountQueries.length;await advanceAccountClock();
      await waitFor(()=>accountQueries.length===before+1&&accountTimers.size===1);
      const automatic=accountQueries.at(-1);
      document.querySelector('.cw-account-refresh').click();
      await waitFor(()=>accountQueries.length===before+2&&accountTimers.size===1);
      return {automatic,manual:accountQueries.at(-1),timers:accountTimers.size};
    `)
    assert.deepEqual(synced.automatic, { symbol: 'BTCUSDT', days: 30, refresh: true })
    assert.deepEqual(synced.manual, synced.automatic)
    assert.equal(synced.timers, 1)

    const visibility = await page.evaluate(`
      const before=accountQueries.length;
      Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));
      const hiddenTimers=accountTimers.size;await advanceAccountClock();const hiddenQueries=accountQueries.length;
      Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(()=>accountQueries.length===before+1&&accountTimers.size===1);
      delete document.hidden;
      return {hiddenTimers,stopped:hiddenQueries===before,resumed:accountQueries.length===before+1};
    `)
    assert.deepEqual(visibility, { hiddenTimers: 0, stopped: true, resumed: true })

    const rechecked = await page.evaluate(`
      accountFailureStatus=403;await advanceAccountClock();
      await waitFor(()=>accountTimers.size===0&&renderer().accountTrades.trades.length===0);
      const blocked={timers:accountTimers.size,markers:renderer().accountTrades.trades.length};
      accountFailureStatus=null;document.querySelector('.cw-account-refresh').click();
      await waitFor(()=>accountTimers.size===1&&renderer().accountTrades.trades.length===2);
      accountFailureStatus=502;await advanceAccountClock();await waitFor(()=>accountTimers.size===1);
      const retained=renderer().accountTrades.trades.length;
      accountFailureStatus=null;const before=accountQueries.length;await advanceAccountClock();
      await waitFor(()=>accountQueries.length===before+1&&accountTimers.size===1);
      return {blocked,retained,retried:accountQueries.length===before+1};
    `)
    assert.deepEqual(rechecked, { blocked: { timers: 0, markers: 0 }, retained: 2, retried: true })

    configured.historyDays = 7
    const changedRange = await page.evaluate(`
      window.dispatchEvent(new Event('opentrading:binance-account-changed'));
      await waitFor(()=>accountQueries.at(-1)?.days===7);await settle();return accountQueries.at(-1).days;
    `)
    assert.equal(changedRange, 7)

    const disabled = await page.evaluate(`
      document.querySelector('[data-my-trades]').click();await settle();
      const before=accountQueries.length;await advanceAccountClock();
      return {pressed:document.querySelector('[data-my-trades]').getAttribute('aria-pressed'),count:renderer().accountTrades.trades.length,painted:Number(workspace.active.host.querySelector('canvas[data-account-trades]').dataset.markerCount),timers:accountTimers.size,stopped:accountQueries.length===before};
    `)
    assert.deepEqual(disabled, { pressed: 'false', count: 0, painted: 0, timers: 0, stopped: true })

    const form = await page.evaluate(`
      app.unmount();restoreAccountClock();document.querySelector('#app').replaceChildren();
      const {createApp,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      window.consoleEvents=[];const original=console.error;console.error=(...args)=>{consoleEvents.push(JSON.stringify(args));};
      window.settingsApp=createApp((await import('/src/components/settings/BinanceAccountSettings.vue')).default).use(i18n);
      settingsApp.mount('#app');await waitFor(()=>document.querySelector('[name=binance-api-key]')&&!document.querySelector('[name=binance-api-key]').disabled);await nextTick();
      return {key:document.querySelector('[name=binance-api-key]').value,secret:document.querySelector('[name=binance-api-secret]').value,
        types:[...document.querySelectorAll('#settings-binance input[type=password]')].map(input=>input.type),text:document.querySelector('#settings-binance').textContent};
    `)
    assert.equal(form.key, '')
    assert.equal(form.secret, '')
    assert.deepEqual(form.types, ['password', 'password'])
    assert.ok(form.text.includes('只读权限已验证'))

    await page.evaluate(`
      const fill=(name,value)=>{const input=document.querySelector('[name='+name+']');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};
      fill('binance-api-key','browser-fixture-private-key');fill('binance-api-secret','browser-fixture-private-secret');await settle();
      const range=document.querySelector('[name=binance-history-days]');range.value='90';range.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      document.querySelector('#settings-binance form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(()=>document.querySelector('[name=binance-api-key]').value==='');await settle();
    `)
    assert.equal(saved.apiKey, 'browser-fixture-private-key')
    assert.equal(saved.apiSecret, 'browser-fixture-private-secret')
    assert.deepEqual(saved.markets, ['usdm'])
    assert.equal(saved.historyDays, 90)

    session.respond('/api/v1/binance-account/check', async () => { throw new Error('fixture permission verification failed') })
    const failedVerification = await page.evaluate(`
      const t=(await import('/src/i18n/index.ts')).default.global.t;
      [...document.querySelectorAll('#settings-binance button')].find(button=>button.textContent.includes(t('settings.binanceCheck'))).click();
      await waitFor(()=>document.querySelector('#settings-binance [role=status]').textContent.includes(t('settings.binanceUnchecked')));
      return document.querySelector('#settings-binance [role=status]').textContent;
    `)
    assert.ok(!failedVerification.includes('只读权限已验证'))

    // An Axios transport failure must not print its config.data containing credentials.
    session.respond('/api/v1/binance-account', async () => { throw new Error('fixture save failure') })
    const safe = await page.evaluate(`
      consoleEvents=[];
      const fill=(name,value)=>{const input=document.querySelector('[name='+name+']');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};
      fill('binance-api-key','browser-fixture-private-key');fill('binance-api-secret','browser-fixture-private-secret');await settle();
      document.querySelector('#settings-binance form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(()=>consoleEvents.length>0);await settle();
      const storage=JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(key=>[key,localStorage.getItem(key)])));
      const logs=consoleEvents.join(' ');
      return {storage,logs};
    `)
    for (const value of [safe.storage, safe.logs]) {
      assert.ok(!value.includes('browser-fixture-private-key'))
      assert.ok(!value.includes('browser-fixture-private-secret'))
    }
    session.respond('/api/v1/binance-account', async request => {
      let body = ''; for await (const part of request) body += part
      saved = JSON.parse(body)
      return { ...configured, configured: false, apiKeyPreview: '', apiSecretSet: false, readOnly: null }
    })
    const cleared = await page.evaluate(`
      const t=(await import('/src/i18n/index.ts')).default.global.t;
      for(const checkbox of document.querySelectorAll('#settings-binance input[type=checkbox]')){checkbox.checked=false;checkbox.dispatchEvent(new Event('change',{bubbles:true}));}
      await settle();
      const clearButton=()=>[...document.querySelectorAll('#settings-binance button')].find(button=>button.textContent===t('settings.clearKey'));
      clearButton().click();await waitFor(()=>!clearButton());await settle();
      const text=document.querySelector('#settings-binance').textContent;settingsApp.unmount();return {text,expected:t('settings.apiKeyUnset')};
    `)
    assert.equal(saved.apiKey, '')
    assert.equal(saved.apiSecret, '')
    assert.deepEqual(saved.markets, ['usdm'])
    assert.ok(cleared.text.includes(cleared.expected))
  } finally { await session.close() }
})
