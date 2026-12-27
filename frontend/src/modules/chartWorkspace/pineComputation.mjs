import { equityAliasFor } from '../chartData/equityAlias.mjs'
// Shared by the local Node runtime and the public website's browser worker.
import { PineTS, Indicator } from 'pinets'
import { checkPine, codeOnly, PINE_ENGINE_VERSION } from './pineCompatibility.mjs'
import { setPineMagnifier, buildPineMagnifier } from './pineBrokerCompat.mjs'
import { setPineCurrencyLoader, currencyRateAt, pineCurrencyTime, nominalCurrencyData } from './pineCurrencyCompat.mjs'
import {setPineDataLoader,pineDataKey} from './pineDataCompat.mjs'
import {setPineSeedLoader,pineSeedKey} from './pineSeedCompat.mjs'
import {setPineFootprintLoader} from './pineFootprintCompat.mjs'
import {loadFootprintSources,footprintHttpReader} from './footprintSources.mjs'
import {setPineLibrarySources,linkPineLibraries} from './pineLibraries.mjs'
import {analyzeStrategy} from './strategyAnalysis.mjs'
import {validatePineHistoryPage} from './pineHistory.mjs'
import {createPineProfiler} from './pineProfiler.mjs'
import {inputBudget} from './pineInput.mjs'
import {backendTimeframe,periodEnd,periodDuration,hasTradingSessions,isTickTimeframe} from './intervals.mjs'
import {loadPineTickBars} from './tickData.mjs'
import {normalizeChartSeries,chartSeriesForStyle,chartSeriesBars,syntheticChartTypes} from './chartSeriesContext.mjs'
import { installPineRuntimeCompat, setPineSymbolCatalog, setPineReplayTime, setPinePrimaryBars, PINE_ADAPTER_VERSION } from './pineRuntimeCompat.mjs'
installPineRuntimeCompat()

export async function runPineComputation(input, { write = () => {}, hash, runtimeVersion = 'browser', reportOnly = true, captureOrders = !reportOnly }) {
  setPineReplayTime(input.clock)
  setPineLibrarySources(input.libraries??input.request.libraries??{})
  checkPine(input.source)
  const librarySnapshot=linkPineLibraries(input.source).snapshot
  write('libraries.json',librarySnapshot)
  const indicator = new Indicator(input.source, input.request.inputs)
  indicator.prepare()
  for (const [key, value] of Object.entries(input.request.props ?? {})) indicator.prop[key] = value
  const declaration = indicator.getDeclarationType()
  const meta = {kind:declaration, inputs:indicator.getInputsMeta(), props:indicator.getPropsMeta().map(p => ({...p, value:indicator.prop[p.name]}))}
  write('metadata.json', meta)
  if (input.prepareOnly) return { metadata: meta }
  if (declaration !== 'strategy'&&!input.profileOnly&&!input.alertOnly&&!input.valuesOnly) throw new Error('策略测试器仅运行 strategy()；指标请添加到图表')
  if (declaration==='strategy'&&(input.symbol.close_only||input.bars.some(bar=>bar.closeOnly))) throw new Error('只有收盘价的数据不能用于成交模拟')
  if(input.alertOnly&&declaration==='strategy')captureOrders=true
  const currency = indicator.prop.currency
  const accountCurrency = currency && currency !== 'NONE' ? currency : input.symbol.currency
  const allSeries = input.series ?? {}
  const primaryKey = `${input.request.symbol}|${input.request.timeframe}`
  allSeries[primaryKey] = {symbol:input.symbol, bars:input.rawBars??input.bars}
  const budget = inputBudget(input.input_budget)
  for (const item of Object.values(allSeries)) if (item.bars) budget.add(item.bars)
  const syncSymbols = () => setPineSymbolCatalog(Object.values(allSeries).filter(item=>item.symbol).map(item => item.symbol))
  syncSymbols()
  const chart=normalizeChartSeries(input.chart),chartStyle=chart?.type??input.chartStyle
  const baseTicker = `${input.symbol.exchange.toUpperCase()}:${input.symbol.symbol}${input.symbol.market === 'usdm' ? '.P' : ''}`
  const pineTicker=syntheticChartTypes.includes(chartStyle)?baseTicker+';'+chartStyle:baseTicker
  setPinePrimaryBars(pineTicker,input.request.timeframe,input.bars,chartStyle)
  const boundary=(time,tf)=>periodEnd(time,tf)
  let catalog
  const exhaustedTicks=new Set()
  const resolve = async ticker => {
    ticker=String(ticker).split(';')[0]
    const normalized = ticker.replace(/^(?:opentrading|heimdall):/i,'')
    const equityAlias = equityAliasFor(normalized)
    const uniqueEquity=items=>{
      const matches=items.filter(s=>['stock','etf'].includes(s.market)&&s.symbol.toLowerCase()===normalized.toLowerCase())
      return matches.length===1?matches[0]:undefined
    }
    if (normalized === input.request.symbol || ticker === input.symbol.symbol || ticker === baseTicker || equityAlias(input.symbol)) return input.request.symbol
    if(input.frozen){
      const plain=ticker.replace(/^(?:opentrading|heimdall):/i,'')
      const candidates=Object.values(allSeries).filter(item=>item.symbol).map(item=>item.symbol)
      const found=candidates.find(s=>s.id===plain)||candidates.find(equityAlias)||candidates.find(s=>`${s.exchange.toUpperCase()}:${s.symbol}${s.market==='usdm'?'.P':''}`===plain)||uniqueEquity(candidates)
      if(found)return found.id
      throw new Error(`原快照没有品种 ${ticker}`)
    }
    catalog ??= await fetch(input.api + '/symbols').then(r => r.json())
    let found = catalog.find(s => s.id === normalized)??catalog.find(equityAlias)??uniqueEquity(catalog)
    if (!found) {
      const parts = normalized.split(':')
      found = catalog.find(s => s.symbol === parts.at(-1).replace(/\.P$/, '') &&
        s.exchange.toLowerCase() === (parts.length > 1 ? parts[0].toLowerCase() : input.symbol.exchange.toLowerCase()) &&
        (normalized.endsWith('.P') ? s.market === 'usdm' : s.market !== 'usdm'))
    }
    if((!found||found.metadata?.symbol_verified===false)&&/^(?:yahoo:(?:stock|etf):|(?:NASDAQ|NYSE|AMEX|NYSEARCA|BATS|SSE|SZSE|HKEX|XETRA):)|\.US$/i.test(normalized)){
      const response=await fetch(input.api+'/symbols?'+new URLSearchParams({symbol:found?.id??normalized}))
      if(!response.ok)throw Object.assign(new Error(`数据源不支持 ${ticker}: ${response.status}`),{invalidSymbol:response.status===422})
      catalog=await response.json();found=catalog.find(s=>s.id===normalized)??catalog.find(equityAlias)
    }
    if (!found) throw Object.assign(new Error(`数据源不支持 ${ticker}`),{invalidSymbol:true})
    return found.id
  }
  const series = async (ticker, timeframe, requestedLimit) => {
    const symbol = await resolve(ticker), tf = backendTimeframe(timeframe)
    const key = `${symbol}|${tf}`
    const tickLimit=Math.min(200000,requestedLimit??200000),previous=allSeries[key]
    const extendTicks=isTickTimeframe(tf)&&previous?.bars.length<tickLimit&&!exhaustedTicks.has(key)&&!input.frozen
    if (!previous||extendTicks) {
      if (input.frozen) throw new Error(`原快照没有 ${key} 数据，无法使用原快照重跑`)
      const bars = []
      let cursor = input.request.start, info
      if(isTickTimeframe(tf)){
        const existing=previous?.bars??[],needed=tickLimit-existing.length
        const older=await loadPineTickBars(async query=>{
          const response=await fetch(input.api+'/tick-bars?'+new URLSearchParams(Object.entries(query).map(([key,value])=>[key,String(value)])))
          if(!response.ok)throw Object.assign(new Error(`无法加载 ${key}: ${response.status}`),{invalidSymbol:response.status===422,status:response.status})
          const data=await response.json();info=data.symbol;return data
        },symbol,tf,{...(existing.length?{beforeKey:existing[0].key}:{to:input.request.end-1}),limit:needed})
        budget.add(older)
        bars.push(...older,...existing);info??=previous?.symbol
        if(older.length<needed)exhaustedTicks.add(key)
      }else while (cursor <= input.request.end) {
        const query = new URLSearchParams({symbol,timeframe:tf,start:String(cursor),end:String(input.request.end),limit:'1000'})
        const indexMagnifier = !!indicator.prop.use_bar_magnifier && symbol === input.request.symbol && hasTradingSessions(input.symbol)
        const response = await fetch(input.api + (indexMagnifier?'/replay/bars?':'/bars?') + query)
        if (!response.ok) throw new Error(`无法加载 ${key}: ${response.status}`)
        let data = await response.json()
        if(hasTradingSessions(data.symbol)&&!data.replay_coverage){
          const verified=await fetch(input.api+'/replay/bars?'+query)
          if(!verified.ok)throw new Error(`无法核实 ${key} 交易日历：${verified.status}`)
          data=await verified.json()
        }
        info = data.symbol
        const {bars:next,nextStart}=validatePineHistoryPage(data,{start:cursor,end:input.request.end,previous:bars.at(-1),requireOhlc:indexMagnifier})
        budget.add(next)
        bars.push(...next)
        if (indicator.prop.use_bar_magnifier && bars.length > 200000) throw new Error('Bar Magnifier 更细周期数据超过 200000 根，请缩短日期区间')
        if (!next.length && nextStart > cursor && nextStart <= input.request.end) { cursor=nextStart; continue }
        if (!next.length || next.at(-1).closeTime > input.request.end) break
        cursor = next.at(-1).closeTime
      }
      if (!bars.length) throw new Error(`没有 ${key} 的历史数据`)
      if(!isTickTimeframe(tf)&&!hasTradingSessions(info)&&!['alpha','web3'].includes(info.market)){
        if(bars[0].time>=boundary(input.request.start,tf))throw new Error(`${key} 开始区间数据不完整`)
        if(boundary(bars.at(-1).closeTime,tf)<=input.request.end)throw new Error(`${key} 结束区间数据不完整`)
        if(bars.some(b=>b.low>Math.min(b.open,b.close)||Math.max(b.open,b.close)>b.high||b.volume<0))throw new Error(`${key} OHLCV 数据无效`)
      }
      allSeries[key] = {symbol:info,bars}
      syncSymbols()
      write('series.json',allSeries)
    }
    return allSeries[key]
  }
  const loadCurrency = async(from,to)=>{
    const key=`@currency:${from}/${to}`
    if(!allSeries[key]){
      const constant=nominalCurrencyData(from,to)
      if(constant){allSeries[key]=constant;write('series.json',allSeries);return constant}
      if(input.frozen)throw new Error(`原快照没有 ${from}/${to} 历史汇率，无法使用原快照重跑`)
      const query=new URLSearchParams({from,to,start:String(input.request.start),end:String(input.request.end)})
      const response=await fetch(input.api+'/currency-rates?'+query)
      if(!response.ok)throw Object.assign(new Error(`无法加载 ${from}/${to} 历史汇率：${response.status}`),{invalidCurrency:response.status===422})
      allSeries[key]={kind:'currency-rates',...await response.json()};write('series.json',allSeries)
    }
    return allSeries[key]
  }
  setPineCurrencyLoader(loadCurrency)
  setPineFootprintLoader(async({context,parents,timeframe,cutoff})=>{
    const symbol=await resolve(context.tickerId),tf=backendTimeframe(timeframe),key='@footprint:'+symbol+'|'+tf
    if(!allSeries[key]){
      if(input.frozen)throw Error(`原快照没有 ${symbol}/${tf} 足迹细周期数据，无法使用原快照重跑`)
      const info=symbol===input.symbol.id?input.symbol:Object.values(allSeries).find(item=>item.symbol?.id===symbol)?.symbol??catalog?.find(item=>item.id===symbol)
      if(!info)throw Error('足迹品种元数据缺失')
      const sources=await loadFootprintSources(info,tf,parents,footprintHttpReader(input.api,info),{cutoff})
      allSeries[key]={kind:'footprint-source',symbol:info,timeframe:tf,sources};write('series.json',allSeries)
    }
    return allSeries[key].sources
  })
  setPineSeedLoader(async(source,symbol)=>{
    const key=pineSeedKey(source,symbol)
    if(!allSeries[key]){
      if(input.frozen)throw new Error(`原快照没有 Seeds ${source}/${symbol} 数据，无法使用原快照重跑`)
      if(!input.api)throw new Error('Pine Seeds 数据服务尚未就绪')
      const response=await fetch(input.api+'/pine-seeds?'+new URLSearchParams({source,symbol,end:String(input.request.end)}))
      const data=await response.json().catch(()=>({}))
      if(!response.ok){
        if(response.status===422){allSeries[key]={kind:'pine-seed',data:{source,symbol,invalid_symbol:true,error:data.detail}};write('series.json',allSeries);return allSeries[key].data}
        throw new Error(data.detail??`Seeds 数据加载失败：${response.status}`)
      }
      allSeries[key]={kind:'pine-seed',data};write('series.json',allSeries)
    }
    return allSeries[key].data
  })
  setPineDataLoader(async request=>{
    const key=pineDataKey(request)
    if(!allSeries[key]){
      if(input.frozen)throw new Error(`原快照没有 ${request.symbol}/${request.field}/${request.period} 外部数据，无法使用原快照重跑`)
      if(!input.api)throw new Error('Pine 外部数据服务尚未就绪')
      const query=new URLSearchParams({...request,start:String(input.request.start),end:String(input.request.end)})
      const response=await fetch(input.api+'/pine-data?'+query)
      if(!response.ok){
        const body=await response.json().catch(()=>({}))
        if(response.status===422){
          const data={...request,invalid_symbol:true,error:body.detail??'无效的外部数据请求',points:[],sources:[],warnings:[],currency:'',unit:''}
          allSeries[key]={kind:'pine-external',data};write('series.json',allSeries);return data
        }
        throw Object.assign(new Error(body.detail??`Pine 外部数据加载失败：${response.status}`),{invalidSymbol:response.status===422})
      }
      allSeries[key]={kind:'pine-external',data:await response.json()};write('series.json',allSeries)
    }
    return allSeries[key].data
  })
  const nominal=unit=>['USDT','USDC'].includes(unit)?'USD':unit
  if(nominal(accountCurrency)!==nominal(input.symbol.currency)){
    const rates=await loadCurrency(input.symbol.currency,accountCurrency)
    for(const bar of input.bars)currencyRateAt(rates,pineCurrencyTime(bar,input.request.timeframe))
  }
  let magnifierTimeframe = null
  setPineMagnifier(undefined)
  if (indicator.prop.use_bar_magnifier) {
    if(syntheticChartTypes.includes(chartStyle)&&chartStyle!=='heikinashi')throw Error('非时间图表的策略计算不支持 Bar Magnifier，请关闭该选项。')
    if (indicator.prop.calc_on_order_fills) throw new Error('Bar Magnifier 暂不支持同时启用 calc_on_order_fills；请关闭成交后重算')
    const duration = tf => periodDuration(tf)
    const chartDuration = duration(input.request.timeframe), span = input.request.end-input.request.start
    magnifierTimeframe = ['1s','1m','5m','15m','30m','1h','4h','1d'].find(tf => input.symbol.timeframes.includes(tf) && duration(tf) < chartDuration && span/duration(tf) <= 200000)
    if (!magnifierTimeframe) throw new Error('Bar Magnifier 需要已接入的更细周期，且区间不超过 200000 根细周期 K 线')
    const lower = await series(pineTicker,magnifierTimeframe)
    setPineMagnifier(buildPineMagnifier(pineTicker,input.request.timeframe,input.bars,lower.bars,input.symbol))
  }
  const provider = {
    configure() {},
    __opentradingSeries(ticker,tf,range){return this.getMarketData(ticker,tf,range.limit,range.from,range.to)},
    __opentradingChartSettings:()=>({chartStyle,chartTypeSettings:chart}),
    async getMarketData(ticker,tf,limit,start,end) {
      const primary=ticker===pineTicker&&backendTimeframe(tf)===backendTimeframe(input.request.timeframe)
      let data=primary?{symbol:input.symbol,bars:input.bars}:await series(ticker,tf,limit)
      if(!primary){const modifier=String(ticker).split(';')[1];if(syntheticChartTypes.includes(modifier))data={...data,bars:chartSeriesBars(data.bars,modifier===chartStyle&&chart?chart:chartSeriesForStyle(modifier),data.symbol,backendTimeframe(tf))}}
      let bars = data.bars.filter(b => (start == null || b.time>=start) && (end == null || b.time<=end))
      if (limit && start == null) bars = bars.slice(-limit)
      return bars.map(b => ({...b,openTime:b.time,quoteAssetVolume:0,numberOfTrades:0,takerBuyBaseAssetVolume:0,takerBuyQuoteAssetVolume:0,ignore:0}))
    },
    async getSymbolInfo(ticker) {
      const key = await resolve(ticker)
      const info = key === input.request.symbol ? input.symbol : Object.values(allSeries).find(item=>item.symbol?.id===key)?.symbol??catalog?.find(item=>item.id===key)??(await series(ticker,input.request.timeframe)).symbol
      const modifier=String(ticker).split(';')[1]
      return {...info.metadata,ticker:info.symbol,tickerid:key+(syntheticChartTypes.includes(modifier)?';'+modifier:''),prefix:info.exchange,currency:info.currency,
        timezone:info.timezone,session:info.session,type:({usdm:'futures',index:'index',fx:'forex',commodity:'futures',stock:'stock',etf:'fund'})[info.market]??'crypto',description:info.name}
    }
  }
  const pine = new PineTS(provider,pineTicker,input.request.timeframe,input.bars.length,input.request.start,input.request.end)
  const profiler=input.profileOnly?createPineProfiler():null
  pine.setMaxLoops(500000)
  const orders = new Set(), equity = [], observed = new WeakSet(),cancelled=new WeakSet()
  let equityPeak=null
  // Keep only active orders in the per-bar scan. The complete ledger can
  // be much larger than the set of orders still waiting for a fill.
  let pending = new Set()
  const remember = context => {
    if (!captureOrders || !context.strategy) return
    const current = new Set(context.strategy.pending_orders)
    for (const order of context.strategy._opentradingRiskOrders ?? []) current.add(order)
    for (const order of current) { orders.add(order); pending.add(order) }
    for (const order of pending) {
      if (order.status === 'filled' && !Object.hasOwn(order, '_opentradingFillBarIndex')) {
        Object.defineProperty(order, '_opentradingFillBarIndex', {value:context.idx})
      }
    }
    pending = current
  }
  const prepared = indicator.prepare(), original = prepared.fn
  prepared.fn = async context => {
    if(input.alertOnly){
      context.__opentradingAlertAfter=input.alertAfter??Number.MAX_SAFE_INTEGER
      context._alertMode=context.marketData[context.idx]?.closeTime>context.__opentradingAlertAfter?'all':'realtime'
    }
    if(captureOrders&&!observed.has(context)){
      observed.add(context)
      // Capture at the public strategy calls as well as bar boundaries: an order
      // can be placed and cancelled within one execution of the same candle.
      for(const method of ['entry','order','exit','close','close_all','cancel','cancel_all']){
        const call=context.pine.strategy[method]
        context.pine.strategy[method]=function(...args){
          remember(context)
          const before=method.startsWith('cancel')?[...(context.strategy?.pending_orders??[])]:[]
          const value=call.apply(this,args)
          for(const order of before)if(!(context.strategy?.pending_orders??[]).includes(order)&&order.status==='pending')cancelled.add(order)
          remember(context);return value
        }
      }
    }
    remember(context)
    const value = profiler?await profiler.evaluate(context,()=>original(context)):await original(context)
    if (context.strategy) {
      remember(context)
      const state = context.strategy
      if(!input.alertOnly&&!input.profileOnly){
        equityPeak=Math.max(equityPeak??state.config.initial_capital,state.equity)
        equity.push({time:context.marketData[context.idx]?.openTime,equity:state.equity,netprofit:state.netprofit,openprofit:state.openprofit,
          drawdown:equityPeak-state.equity,drawdown_percent:equityPeak>0?(equityPeak-state.equity)/equityPeak*100:null})
      }
    }
    return value
  }
  let context
  for await (const page of pine.run(indicator,undefined,2000)) {
    context = page.fullContext ?? page
    write('progress.json',{runId:input.runId,progress:{phase:'computing',mode:'measured',completed:page.idx+1,total:input.bars.length,unit:'candles'}})
  }
  const state = context.strategy
  if(profiler)return {profile:profiler.finish(input.bars.length),metadata:meta,warnings:context.warnings,source_hash:await hash(input.source),strategy:state?{equity:state.equity,netprofit:state.netprofit,closed_trades:state.closedtrades.length,open_trades:state.opentrades.length}:undefined}
  const unsupported=context.warnings.filter(w=>/not (implemented|supported)|unsupported/i.test(w.message))
  if(unsupported.length)throw new Error('脚本使用了引擎尚未支持的功能：'+unsupported.map(w=>w.message).join('; '))
  if(input.valuesOnly){
    const plots = Object.fromEntries(Object.entries(context.plots).filter(([,plot])=>Array.isArray(plot.data))
      .map(([key,plot])=>[key,plot.data.map(({time,value})=>({time,value:Number.isFinite(value)?value:null}))]))
    return {plots,metadata:meta,warnings:context.warnings,engine:PINE_ENGINE_VERSION,adapter:PINE_ADAPTER_VERSION}
  }
  // A screener observes the last closed bar only. Never inherit a previous
  // plotted value if the final point is na or the script skipped that bar.
  const screen = input.screenOnly ? {
    lastPlots: Object.fromEntries(Object.entries(context.plots).filter(([key,plot])=>
      !/^__(labels|lines|boxes|linefills|polylines|tables)__$/.test(key)&&Array.isArray(plot.data))
      .map(([key,plot])=>{
        const point=plot.data.at(-1)
        return [key,point?.time===input.bars.at(-1).time&&Number.isFinite(point.value)?point.value:null]
      })),
    position: state?.position_size,
  } : {}
  if(input.alertOnly&&declaration!=='strategy')return {...screen,alerts:context.alerts,fills:[],warnings:context.warnings,metadata:meta,engine:PINE_ENGINE_VERSION,adapter:PINE_ADAPTER_VERSION}
  if (!state) throw new Error('脚本没有生成策略状态')
  const nominalCurrencies=[...new Set(Object.values(allSeries).filter(value=>value.kind==='currency-rates').flatMap(value=>value.nominal_currencies??[]))]
  if(nominalCurrencies.length)context.warnings.push({message:'USDT/USDC 采用美元名义汇率，未模拟脱锚价差。'})
  if (/barmerge\s*\.\s*lookahead_on/.test(codeOnly(input.source))) context.warnings.push({message:'lookahead_on 已启用；未偏移的高周期表达式可能读取未来数据，回测结果会受影响。'})
  const rawOrders = [...orders].map(o => ({...o,requested_qty:o._opentradingRequestedQty??o.qty,...Number.isInteger(o._opentradingFillBarIndex)?{fill_bar_index:o._opentradingFillBarIndex}:{},...cancelled.has(o)?{status:'cancelled'}:{}}))
  const trades = state.closedtrades
  const ledger=[...trades,...state.opentrades]
  // PineTS computes only the final buy/hold value at end-of-run. Build its
  // complete curve from the first actual entry and the frozen OHLC/rate data.
  const firstEntry=input.alertOnly?null:ledger.reduce((first,trade)=>!first||trade.entry_time<first.entry_time?trade:first,null)
  const byTime=input.alertOnly?null:new Map(input.bars.map(bar=>[bar.time,bar]))
  const fx=allSeries[`@currency:${input.symbol.currency}/${accountCurrency}`]
  const rateAt=bar=>fx?currencyRateAt(fx,pineCurrencyTime(bar,input.request.timeframe)):1
  const entryBar=firstEntry?input.bars[firstEntry.entry_bar_index]:undefined
  const entryRate=entryBar?rateAt(entryBar):1
  for(const row of equity){
    const bar=byTime.get(row.time)
    row.buy_hold_equity=firstEntry&&bar&&row.time>=firstEntry.entry_time&&firstEntry.entry_price>0
      ?state.config.initial_capital*bar.close/firstEntry.entry_price*rateAt(bar)/entryRate:state.config.initial_capital
  }
  const byFill = (rows, side) => {
    const index = new Map()
    for (const row of rows) {
      const key = JSON.stringify([row[side + '_id'], row[side + '_time']])
      const group = index.get(key)
      if (group) group.push(row)
      else index.set(key, [row])
    }
    return index
  }
  const entriesByFill = byFill(rawOrders.length ? ledger : [], 'entry')
  const exitsByFill = byFill(rawOrders.length ? trades : [], 'exit')
  const fills=rawOrders.filter(o=>o.status==='filled').map(order=>{
    const key = JSON.stringify([order.id, order.fill_time])
    const entries = entriesByFill.get(key) ?? []
    const exits = exitsByFill.get(key) ?? []
    const quantity=[...entries,...exits].reduce((sum,t)=>sum+Math.abs(t.size),0)
    const direction=order.direction||(exits.length?-Math.sign(exits[0].size):0)
    return {...order,requested_qty:order.requested_qty??order.qty,qty:quantity||order.qty,direction}
  })
  if(input.alertOnly)return {...screen,alerts:context.alerts,fills,warnings:context.warnings,metadata:meta,engine:PINE_ENGINE_VERSION,adapter:PINE_ADAPTER_VERSION}
  const summary = Object.fromEntries(Object.entries(state).filter(([k,v]) => !k.startsWith('_') && (typeof v === 'number' || typeof v === 'string')))
  summary.config = state.config
  summary.win_rate = trades.length ? state.wintrades/trades.length*100 : 0
  summary.profit_factor = state.grossloss ? state.grossprofit/Math.abs(state.grossloss) : null
  summary.commission = [...trades,...state.opentrades].reduce((n,t) => n+(t.commission??0),0)
  summary.buy_and_hold_pnl=firstEntry?equity.at(-1).buy_hold_equity-state.config.initial_capital:null
  summary.buy_and_hold_per_gain=firstEntry&&state.config.initial_capital>0?summary.buy_and_hold_pnl/state.config.initial_capital*100:null
  summary.strategy_outperformance=firstEntry?state.netprofit-summary.buy_and_hold_pnl:null
  summary.analysis=analyzeStrategy({trades,equity,initialCapital:state.config.initial_capital,currency:state.account_currency??accountCurrency,timeZone:input.symbol.timezone})
  write('series.json',allSeries)
  const result = {summary,equity,trades,open_trades:state.opentrades,orders:rawOrders,
    fills,warnings:context.warnings,
    provenance:{engine:'PineTS',version:PINE_ENGINE_VERSION,adapter:PINE_ADAPTER_VERSION,engine_snapshot:input.engine_snapshot??null,node_version:runtimeVersion,source_hash:await hash(input.source),data_hash:await hash(allSeries),
      source_bundle_hash:await hash({source:input.source,libraries:librarySnapshot}),libraries:await Promise.all(Object.entries(librarySnapshot).map(async([id,source])=>({id,source_hash:await hash(source)}))),
      quote_currency:input.symbol.currency,account_currency:state.account_currency,timezone:input.symbol.timezone,magnifier_timeframe:magnifierTimeframe,
      benchmark:{method:'first-entry-full-capital',entry_time:firstEntry?.entry_time??null,entry_price:firstEntry?.entry_price??null,currency_conversion:'asset-value-previous-daily-UTC',commission:0},
      external_data:Object.values(allSeries).filter(value=>value.kind==='pine-external').map(({data})=>({kind:data.kind,symbol:data.symbol,field:data.field,period:data.period,
        currency:data.currency,unit:data.unit,sources:data.sources,points:data.points.length,warnings:data.warnings})),
      seeds:Object.values(allSeries).filter(value=>value.kind==='pine-seed').map(({data})=>({source:data.source,symbol:data.symbol,sources:data.sources??[],bars:data.bars?.length??0,invalid_symbol:data.invalid_symbol??false})),
      currency_conversion:{method:'previous-daily-UTC',sources:Object.values(allSeries).filter(value=>value.kind==='currency-rates').flatMap(value=>value.sources??[]),
        nominal_currencies:nominalCurrencies},bars:input.bars.length,
      first_bar:input.bars[0].time,last_bar:input.bars.at(-1).time}}

  write('progress.json',{runId:input.runId,progress:{phase:'saving',mode:'indeterminate',completed:null,total:null,unit:null}})
  return result
}
