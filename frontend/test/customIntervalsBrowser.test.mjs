import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('grouped interval stars control the only shortcut bar, retain choices on reload and filter source capabilities',browser,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context();let page=await session.page(context)
  try{
    await page.viewport(1440,900);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {periodStart,periodEnd,backendTimeframe}=await import('/src/modules/chartWorkspace/intervals.mjs');
      for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot'){
        symbol.timeframes=[...new Set(['1s',...symbol.timeframes])];symbol.metadata.custom_timeframes={s:299,m:1440,h:24,d:365,w:52,M:12};symbol.metadata.tick_timeframes=['1T','10T','100T','1000T'];
      }
      chartApi.bars=async query=>{
        queries.push({...query});const symbol=catalog.find(item=>item.id===query.symbol),end=query.end??Date.now(),forward=query.start!=null,rows=[];
        let time=query.start??periodStart(end,query.timeframe);
        for(let i=0;i<(query.limit??200);i++){
          if(forward&&time>end)break;
          const closeTime=periodEnd(time,query.timeframe);rows.push({time,closeTime,open:100,high:103,low:99,close:102,volume:20,closed:closeTime<=Date.now()});
          time=forward?closeTime:periodStart(time-1,query.timeframe);
        }
        return {symbol,timeframe:query.timeframe,source:'fixture',bars:rows.sort((a,b)=>a.time-b.time)};
      };
      await settle();const details=document.querySelector('.cw-periods details');details.querySelector('summary').click();await settle();
      const menu=details.querySelector('.cw-period-menu'),row=tf=>menu.querySelector('.cw-period-row[data-timeframe="'+tf+'"]');
      const groups=[...menu.querySelectorAll('[data-period-unit]')].map(group=>group.dataset.periodUnit);
      const available=[...menu.querySelectorAll('.cw-period-row')].map(row=>row.dataset.timeframe);
      const bounds=menu.getBoundingClientRect(),bounded=bounds.left>=8&&bounds.right<=innerWidth-8&&bounds.top>=8&&bounds.bottom<=innerHeight-8&&menu.scrollHeight>menu.clientHeight;
      const minutes=menu.querySelector('[data-period-unit="m"] .cw-period-heading');minutes.click();await settle();const collapsed=!row('3m').checkVisibility();minutes.click();await settle();
      const quick=()=>[...document.querySelectorAll('.cw-period-favorites button')].map(button=>button.dataset.timeframe);
      const initial=quick();row('1m').querySelector('[data-period-favorite]').click();await waitFor(()=>!quick().includes('1m'));
      row('3m').querySelector('[data-period-favorite]').click();await waitFor(()=>quick().includes('3m'));
      const changed=quick(),onlyOneBar=document.querySelectorAll('.cw-header .cw-periods').length===1;
      row('3m').querySelector('.cw-period-option').click();await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='3m');await workspace.active.chart.historyComplete();await settle();
      const selected={period:backendTimeframe(workspace.active.timeframe),duration:renderer().drawingBars.at(-1).closeTime-renderer().drawingBars.at(-1).time,
        active:document.querySelector('.cw-period-favorites button[data-timeframe="3m"]').getAttribute('aria-pressed'),titlePeriods:[...workspace.active.host.querySelector('.cw-cell-timeframe').options].map(option=>option.value)};
      await setup.chart.setPeriod('60');await workspace.active.chart.historyComplete();
      const stored=JSON.parse(localStorage.getItem('opentrading.chart.periods'));
      await setup.chart.selectSymbol(catalog[2].id);await workspace.active.chart.historyComplete();await settle();
      details.querySelector('summary').click();await settle();
      const restricted=[...details.querySelectorAll('.cw-period-row')].map(row=>row.dataset.timeframe);
      return {groups,available,bounded,collapsed,initial,changed,onlyOneBar,selected,stored,restricted,errors};
    `)
    assert.deepEqual(result.groups,['T','s','m','h','d','w','M'])
    for(const tf of ['1T','45s','2m','3m','10m','45m','2h','3h','6h','8h','12h','2d','3d','2w','3M','6M','12M'])assert.ok(result.available.includes(tf),tf)
    assert.equal(result.bounded,true);assert.equal(result.collapsed,true);assert.equal(result.onlyOneBar,true)
    assert.ok(result.initial.includes('1m')&&!result.initial.includes('3m'));assert.ok(!result.changed.includes('1m')&&result.changed.includes('3m'))
    assert.equal(result.selected.period,'3m');assert.equal(result.selected.duration,180000);assert.equal(result.selected.active,'true')
    for(const tf of ['3','45','120','720','3D','3M'])assert.ok(result.selected.titlePeriods.includes(tf),tf)
    assert.deepEqual(result.restricted,['1d','1w','1M']);assert.deepEqual(result.stored.favorites,result.changed);assert.deepEqual(result.errors,[])
    await page.evaluate('app.unmount()');await page.close();page=await session.page(context);assert.deepEqual(await mountWorkspace(page),[])
    const restored=await page.evaluate(`
      for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot')symbol.metadata.custom_timeframes={m:1440,h:24,d:365,w:52,M:12};await settle();
      return [...document.querySelectorAll('.cw-period-favorites button')].map(button=>button.dataset.timeframe);
    `)
    assert.deepEqual(restored,result.changed)
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('custom menu, favorites and numeric keyboard selection share chart and replay periods',browser,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context();let page=await session.page(context)
  try{
    await page.viewport(1440,900);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {periodStart,periodEnd,backendTimeframe}=await import('/src/modules/chartWorkspace/intervals.mjs');
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      for(const symbol of setup.symbols)symbol.metadata.custom_timeframes=symbol.market==='fx'?{d:365,w:52,M:12}:{m:1440,h:24,d:365,w:52,M:12};
      const data=async query=>{
        queries.push({...query});const symbol=catalog.find(symbol=>symbol.id===query.symbol),limit=query.limit??200,end=query.end??Date.now(),rows=[];
        let cursor=query.start??periodStart(end,query.timeframe);const forward=query.start!=null;
        for(let i=0;i<limit;i++){
          if(forward&&cursor>end)break;
          const closing=periodEnd(cursor,query.timeframe);rows.push({time:cursor,closeTime:closing,open:100,high:103,low:99,close:102,volume:20,closed:closing<=Date.now()});
          cursor=forward?closing:periodStart(cursor-1,query.timeframe);
        }
        return {symbol,timeframe:query.timeframe,source:'fixture',bars:rows.sort((a,b)=>a.time-b.time)};
      };
      chartApi.bars=data;chartApi.replayBars=async query=>{const page=await data(query);page.bars=page.bars.filter(bar=>bar.closeTime<=query.end);return page};
      await settle();const details=document.querySelector('.cw-periods details');details.open=true;details.dispatchEvent(new Event('toggle'));await settle();
      details.querySelector('[data-add-custom-period]').click();await settle();const form=details.querySelector('form');form.querySelector('input').value='7';form.querySelector('input').dispatchEvent(new Event('input',{bubbles:true}));form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='7m');await workspace.active.chart.historyComplete();await settle();
      const selected=renderer().drawingBars.slice(-4).map(bar=>({time:bar.time,closeTime:bar.closeTime}));
      details.open=true;details.dispatchEvent(new Event('toggle'));await settle();const row=[...details.querySelectorAll('.cw-period-row')].find(row=>row.firstElementChild.textContent.trim()===cw('periodUnit_m',{count:7}));row.querySelectorAll('button')[1].click();
      await waitFor(()=>document.querySelector('.cw-period-favorites button[data-timeframe="7m"]'));details.open=false;details.dispatchEvent(new Event('toggle'));
      const favorite=document.querySelector('.cw-period-favorites button[data-timeframe="7m"]').textContent.trim(),stored=JSON.parse(localStorage.getItem('opentrading.chart.periods'));
      await keyboardPeriod('120');await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='2h');await workspace.active.chart.historyComplete();
      const replay=setup.chart.replay;await replay.start(replayStart+22*60000);replay.account.place(1,'market',replay.account.price,1,replay.now.value);const before=replay.now.value;
      await keyboardPeriod('7');await waitFor(()=>!replay.loading.value&&replay.timeframe.value==='7m');
      const retained=replay.account.position.quantity,at=replay.now.value;await replay.step();
      const visible=replay.visibleBars.at(-1),actual=replay.now.value;
      await replay.exit();
      return {selected,favorite,stored,before,at,retained,actual,visible:{time:visible.time,closeTime:visible.closeTime},errors};
    `)
    const defaultFavorites=['1m','5m','15m','30m','1h','4h','1d','1w','1M']
    assert.equal(result.favorite,'7分');assert.deepEqual(result.stored.custom,['7m']);assert.deepEqual(result.stored.favorites,[...defaultFavorites,'7m'])
    assert.equal(result.before,result.at);assert.equal(result.retained,1);assert.equal(result.actual,result.before+60000)
    assert.ok(result.visible.time<=result.actual&&result.visible.closeTime>=result.actual,JSON.stringify(result))
    assert.ok(result.selected.every(bar=>bar.closeTime>bar.time));assert.deepEqual(result.errors,[])
    await page.close();page=await session.page(context);assert.deepEqual(await mountWorkspace(page),[])
    const restored=await page.evaluate(`const {periodSettings}=await import('/src/modules/chartWorkspace/customPeriods.ts');return JSON.parse(JSON.stringify(periodSettings.value));`)
    assert.deepEqual(restored.custom,['7m']);assert.deepEqual(restored.favorites,[...defaultFavorites,'7m'])
  }finally{await page.close()}
})

test('calendar-month charts, mixed-source synchronization and trade location keep custom intervals',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {periodStart,periodEnd,backendTimeframe}=await import('/src/modules/chartWorkspace/intervals.mjs');
      for(const symbol of setup.symbols)symbol.metadata.custom_timeframes=symbol.market==='fx'?{d:365,w:52,M:12}:{m:1440,h:24,d:365,w:52,M:12};
      chartApi.bars=async query=>{
        queries.push({...query});const symbol=catalog.find(symbol=>symbol.id===query.symbol),end=query.end??Date.now(),forward=query.start!=null,rows=[];
        let time=query.start??periodStart(end,query.timeframe);
        for(let i=0;i<(query.limit??200);i++){
          if(forward&&time>end)break;
          const closeTime=periodEnd(time,query.timeframe);rows.push({time,closeTime,open:100,high:103,low:99,close:102,volume:10,closed:closeTime<=Date.now()});
          time=forward?closeTime:periodStart(time-1,query.timeframe);
        }
        return {symbol,timeframe:query.timeframe,source:'fixture',bars:rows.sort((a,b)=>a.time-b.time)};
      };
      await setup.chart.setPeriod('3M');await workspace.active.chart.historyComplete();await settle();
      const months=renderer().priceBars.slice(-3).map(bar=>({time:bar.time,closeTime:bar.closeTime}));
      await setup.chart.setLayout('2h');const first=workspace.cells()[0],second=workspace.cells()[1];
      await setup.chart.setPeriod('3M',second.id);
      await setup.chart.selectSymbol(catalog[2].id,second.id);workspace.setActiveCell(first.id);await settle();
      const dailyPeriod=backendTimeframe(second.timeframe);setup.chart.setSync('timeframe',true);await settle();
      await setup.chart.setPeriod('7');const preserved=workspace.cells().map(cell=>backendTimeframe(cell.timeframe));
      const badFetch=queries.some(query=>query.symbol===catalog[2].id&&query.timeframe==='7m');
      setup.chart.setSync('timeframe',false);await setup.chart.setLayout('1');
      const run={id:'custom-report',recording:'report',status:'completed',created_at:Date.now(),summary:{},request:{symbol:catalog[0].id,timeframe:'7m',start:replayStart-86400000,end:replayStart+86400000}};
      await setup.chart.locateTrade({time:replayStart,run});await settle();
      return {months,dailyPeriod,preserved,badFetch,located:backendTimeframe(workspace.active.timeframe),snapshot:setup.snapshotRun,range:workspace.active.chart.getVisibleRange(),time:replayStart,errors};
    `)
    assert.ok(result.months.length>0)
    assert.ok(result.months.every(bar=>new Date(bar.time).getUTCMonth()%3===0&&new Date(bar.time).getUTCDate()===1))
    assert.equal(result.dailyPeriod,'3M');assert.deepEqual(result.preserved,['3M','3M']);assert.equal(result.badFetch,false)
    assert.equal(result.located,'7m');assert.equal(result.snapshot,'custom-report');assert.ok(result.range.from<result.time&&result.range.to>result.time)
    assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('second charts use real second bars in the menu, Pine worker, synchronized replay and restored session',browser,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context();let page=await session.page(context)
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {periodStart,periodEnd,backendTimeframe,supportsTimeframe}=await import('/src/modules/chartWorkspace/intervals.mjs');
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const {chartDateText}=await import('/src/modules/chartWorkspace/canvasLocale.ts');
      for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot'){
        if(!symbol.timeframes.includes('1s'))symbol.timeframes.unshift('1s');symbol.metadata.custom_timeframes={s:299,m:1440,h:24,d:365,w:52,M:12};
      }
      const data=async query=>{
        queries.push({...query});const symbol=catalog.find(s=>s.id===query.symbol),end=query.end??Date.now(),forward=query.start!=null,rows=[];
        if(!supportsTimeframe(symbol,query.timeframe))throw Error('Unsupported source interval');
        let time=query.start??periodStart(end-1,query.timeframe);
        for(let i=0;i<(query.limit??200);i++){
          if(forward&&time>=end)break;
          const closeTime=periodEnd(time,query.timeframe),close=100+time%60000/1000;
          rows.push({time,closeTime,open:close-.5,high:close+1,low:close-1,close,volume:2,closed:closeTime<=Date.now()});
          time=forward?closeTime:periodStart(time-1,query.timeframe);
        }
        return {symbol,timeframe:query.timeframe,source:'fixture:real-seconds',bars:rows.sort((a,b)=>a.time-b.time)};
      };
      chartApi.bars=data;chartApi.replayBars=async query=>{const result=await data(query);result.bars=result.bars.filter(bar=>bar.closeTime<=query.end);return result};
      const details=document.querySelector('.cw-periods details');details.open=true;details.dispatchEvent(new Event('toggle'));await settle();
      const secondRow=[...details.querySelectorAll('.cw-period-row')].find(row=>row.firstElementChild.textContent.trim()===cw('periodUnit_s',{count:1}));if(!secondRow)throw Error('Second menu absent');secondRow.firstElementChild.click();
      await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='1s');await workspace.active.chart.historyComplete();await settle();
      const chart=workspace.active.chart,labels=[],canvases=[...workspace.active.host.querySelectorAll('canvas')];
      const original=canvases.map(canvas=>{const ctx=canvas.getContext('2d');if(!ctx)return;const fill=ctx.fillText;ctx.fillText=function(text,...args){labels.push(text);return fill.call(this,text,...args)};return()=>ctx.fillText=fill});
      chart.setVisibleRange({from:renderer().drawingBars.at(-30).time,to:renderer().drawingBars.at(-1).time+2000});await settle();original.forEach(restore=>restore?.());
      const duration=renderer().coords.barInterval,bars=JSON.parse(JSON.stringify(renderer().drawingBars.slice(-4)));
      const failures=[];chart.on('error',error=>failures.push(String(error.message??error)));
      chart.on('indicator:error',({error})=>failures.push(String(error.message??error)));
      const handle=chart.addIndicator(['//@version=6','indicator("Second clock")','plot(timeframe.isseconds?1:0,"Seconds")','plot(time_close,"End")'].join(String.fromCharCode(10)),{language:'pine'});
      const series=()=>chart.renderer.get('opentrading.exportSeries').filter(row=>row.id.startsWith(handle.id+':'));
      await waitFor(()=>series().some(row=>row.title.endsWith('/ End')&&row.points.length)||failures.length);if(failures.length)throw Error(failures.join(';'));
      const indicator=series().map(row=>({title:row.title,value:row.points.at(-1).value}));handle.remove();
      details.open=true;details.dispatchEvent(new Event('toggle'));await settle();details.querySelector('[data-add-custom-period]').click();await settle();const form=details.querySelector('form'),select=form.querySelector('select');select.value='s';select.dispatchEvent(new Event('change',{bubbles:true}));form.querySelector('input').value='299';form.querySelector('input').dispatchEvent(new Event('input',{bubbles:true}));form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='299s');await workspace.active.chart.historyComplete();
      details.open=true;details.dispatchEvent(new Event('toggle'));await settle();const custom=[...details.querySelectorAll('.cw-period-row')].find(row=>row.firstElementChild.textContent.trim()==='299 秒');custom.querySelectorAll('button')[1].click();await waitFor(()=>document.querySelector('.cw-period-favorites button[data-timeframe="299s"]'));details.open=false;details.dispatchEvent(new Event('toggle'));
      await keyboardPeriod('7S');await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='7s');await workspace.active.chart.historyComplete();
      const lowerOptions=renderer().userDrawings.popup.lowerTimeframeOptions().map(row=>row.value),projector=renderer().drawingProjector(),windowFrom=renderer().drawingBars.at(-4).time,windowTo=renderer().drawingBars.at(-1).time;
      await waitFor(()=>projector.seriesInRange('auto',windowFrom,windowTo).state==='ready');const lower=projector.seriesInRange('auto',windowFrom,windowTo);
      await setup.chart.setLayout('2h');const [first,peer]=workspace.cells();await setup.chart.setPeriod('15S',peer.id);workspace.setActiveCell(first.id);
      const replay=setup.chart.replay;await replay.start(replayStart+17000,false,{exact:true});if(replay.error.value)throw Error(replay.error.value);await replay.setSynchronized(true);if(replay.error.value)throw Error(replay.error.value);
      await setup.chart.journal.ready;replay.amount.value=100;if(!replay.place(1,'market'))throw Error(replay.error.value);
      const before=replay.now.value;await replay.step();const stepped=replay.now.value,peerBars=JSON.parse(JSON.stringify((await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer.forHost(peer.host).sourceBars));
      replay.stepInterval.value='7s';await replay.step();if(replay.error.value)throw Error(replay.error.value);
      const at=replay.now.value,price=replay.account.price,saved=setup.chart.snapshot();await setup.chart.journal.flush();await replay.exit();setup.chart.restore({state:JSON.parse(JSON.stringify(saved))});
      await waitFor(()=>replay.active.value&&!replay.loading.value);await settle();if(replay.error.value)throw Error(replay.error.value);
      const restored={time:replay.now.value,price:replay.account.price,position:replay.account.position?.quantity,step:replay.stepInterval.value,base:replay.sourceStep.value};
      const stored=JSON.parse(localStorage.getItem('opentrading.chart.periods')),blocked=supportsTimeframe(catalog[2],'1S');await replay.exit();
      return {duration,bars,labels,indicator,lowerOptions,lower:{timeframe:lower.timeframe,bars:lower.bars.map(bar=>({time:bar.time,closeTime:bar.closeTime}))},before,stepped,at,price,restored,peerBars,stored,blocked,localized:chartDateText("Wed 1 Jan '25 00:00:07"),queries:queries.filter(query=>query.timeframe==='1s').length,errors,failures};
    `)
    assert.equal(result.duration,1000);assert.ok(result.bars.every(bar=>bar.closeTime-bar.time===1000));assert.ok(result.labels.some(label=>/\d{2}:\d{2}:\d{2}/.test(label)),JSON.stringify(result.labels))
    assert.equal(result.indicator.find(row=>row.title.endsWith('/ Seconds')).value,1)
    assert.equal(result.indicator.find(row=>row.title.endsWith('/ End')).value,result.bars.at(-1).closeTime)
    assert.deepEqual(result.lowerOptions,['auto','1S']);assert.equal(result.lower.timeframe,'1S');assert.ok(result.lower.bars.length&&result.lower.bars.every(bar=>bar.closeTime-bar.time===1000))
    assert.equal(result.stepped,result.before+1000);assert.ok(result.at>result.stepped&&result.at-result.stepped<=7000)
    assert.ok(result.peerBars.every(bar=>bar.time<result.stepped));assert.equal(result.peerBars.at(-1).close,100+(result.stepped-1000)%60000/1000)
    assert.equal(result.restored.time,result.at);assert.equal(result.restored.price,result.price);assert.equal(result.restored.step,'7s');assert.equal(result.restored.base,'1s');assert.ok(result.restored.position>0)
    assert.ok(result.queries>0);assert.equal(result.blocked,false);assert.deepEqual(result.stored.custom,['299s']);assert.deepEqual(result.stored.favorites,['1m','5m','15m','30m','1h','4h','1d','1w','1M','299s'])
    assert.equal(result.localized,'25年1月1日 周三 00:00:07');assert.deepEqual(result.errors,[]);assert.deepEqual(result.failures,[])
  }finally{await page.close()}
})
