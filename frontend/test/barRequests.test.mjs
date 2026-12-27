import test from 'node:test'
import assert from 'node:assert/strict'
import { chartLoader } from './helpers/chartModule.mjs'

const sharedModules = new Map()
function load(name, modules = {}) {
  return chartLoader({ ...modules }, sharedModules)(name)
}
const { createBarRequests } = load('barRequests')
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const info = { id: 'binance:spot:BTCUSDT', symbol: 'BTCUSDT', timeframes: ['1h'] }
const bar = i => ({ time: i * 3600000, closeTime: (i + 1) * 3600000, closed: true, open: 100, high: 102, low: 99, close: 101, volume: 1 })
const query = { symbol: info.id, timeframe: '1h', end: 1000 * 3600000, limit: 200 }
const response = { symbol: info, bars: [bar(1)] }

test('a gap cannot advance the repair cursor or poison the history cache', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(Date,'now',()=>bar(3).time)
  const market={...info,session:'24x7',market:'spot'}
  let calls=0
  const cache=createBarRequests(async()=>++calls===1?{symbol:{...market,metadata:{history:{missing:[[bar(2).time,bar(3).time]]}}},bars:[bar(1),bar(3)]}:{symbol:market,bars:[bar(1),bar(2),bar(3)]})
  await cache.load(query);await cache.load(query)
  assert.equal(calls,2)
  const statuses=[],plots=[]
  let complete=false, stream
  const {OpenTradingProvider}=load('provider',{'./api':{chartApi:{bars:async q=>({symbol:market,bars:q.start>bar(3).time?[]:complete?[bar(1),bar(2),bar(3)]:[bar(1),bar(3)]})}},
    './marketStream':{sharedMarketStream:{subscribe:(_symbol,_tf,handlers)=>{stream=handlers;return()=>{}}}},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{}})
  const p=new OpenTradingProvider((_,status)=>statuses.push(status));p.catalog=[market]
  t.after(()=>p.destroy())
  p.subscribe(info.id,'60',row=>plots.push(row.time))
  stream.bar({bar:bar(1)});stream.bar({bar:bar(3)})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(plots,[bar(1).time]);assert.equal(statuses.at(-1),'error')
  complete=true;t.mock.timers.tick(3100)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual([...new Set(plots)],[1,2,3].map(i=>bar(i).time))
  assert.notEqual(statuses.at(-1),'error')
})

test('large crypto ranges reuse only closed pages, preserve real gaps and always refresh the live edge',async t=>{
  const step=300000,now=18000*step+100
  t.mock.method(Date,'now',()=>now)
  const market={...info,market:'spot',session:'24x7',timeframes:['5m']}
  let calls=0,active=0,peak=0,price=130
  const source=Array.from({length:18001},(_,i)=>({...bar(i),time:i*step,closeTime:(i+1)*step,closed:i<18000}))
  source.splice(4510,1)
  const {OpenTradingProvider}=load('provider',{
    './api':{chartApi:{bars:async q=>{
      calls++;peak=Math.max(peak,++active);await Promise.resolve();active--
      const bars=source.filter(row=>row.time<=q.end).slice(-q.limit).map(row=>row.closed?{...row}:{...row,close:price})
      return {symbol:market,bars}
    }}},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{},
  })
  const provider=new OpenTradingProvider(()=>{});provider.catalog=[market]
  t.after(()=>provider.destroy())
  const fetch=async(end,n)=>{
    calls=0
    const rows=await provider.getBars(market.id,'5',{to:end,limit:n})
    assert.deepEqual(rows.map(r=>r.time),source.filter(r=>r.time<=end).slice(-n).map(r=>r.time))
    return rows
  }
  assert.equal((await fetch(now+step*5,10000)).at(-1).close,130)
  assert.equal(calls,10);assert.equal(peak,4)
  price=140
  assert.equal((await fetch(now+step*5,10000)).at(-1).close,140)
  assert.equal(calls,1)
  await fetch(now-500*step,10000);assert.equal(calls,1)
  await fetch(6300*step,4000)
  await fetch(6300*step,4000)
})

test('a slow first page does not block later history and adjacent windows reuse stable URLs',async t=>{
  const step=300000,now=30000*step
  t.mock.method(Date,'now',()=>now)
  const market={...info,market:'spot',session:'24x7',timeframes:['5m']}
  const head=deferred(),calls=[]
  const cache=createBarRequests(async q=>{
    calls.push(q)
    if(calls.length===1)await head.promise
    const last=Math.floor(q.end/step)
    return {symbol:market,bars:Array.from({length:q.limit},(_,i)=>{
      const index=last-q.limit+1+i
      return {...bar(index),time:index*step,closeTime:(index+1)*step}
    })}
  })
  const {OpenTradingProvider}=load('provider',{
    './api':{chartApi:{bars:cache.load}},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{},
  })
  const read=async end=>{
    const provider=new OpenTradingProvider(()=>{});provider.catalog=[market]
    try{
      const rows=await provider.getBars(market.id,'5',{to:end*step,limit:6200})
      assert.equal(rows.length,6200)
      assert.ok(rows.every((row,i)=>row.time===(end-6199+i)*step))
    }finally{provider.destroy()}
  }
  const pending=read(20230)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,7)
  head.resolve();await pending
  await read(20229)
  assert.equal(calls.length,8,'a new provider should only need the changed leading partial page')
})

test('a continuous market uses one default page and starts older pages together on deeper charts',async t=>{
  const market={...info,market:'usdm',session:'24x7'}
  t.mock.method(Date,'now',()=>bar(6000).time+100)
  let peak=0,active=0
  const calls=[]
  const {OpenTradingProvider}=load('provider',{
    './api':{chartApi:{bars:async q=>{
      calls.push(q);peak=Math.max(peak,++active);await Promise.resolve();active--
      const last=Math.floor(q.end/3600000)
      return {symbol:market,bars:Array.from({length:q.limit},(_,i)=>bar(last-q.limit+1+i))}
    }}},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{},
  })
  for(const limit of [1000,5000]){
    const provider=new OpenTradingProvider(()=>{});provider.catalog=[market]
    const batches=[]
    try{
      calls.length=0
      const rows=await provider.getBarsProgressive(market.id,'60',{limit},batch=>batches.push(batch.length))
      assert.equal(calls.length,limit/1000)
      assert.deepEqual(batches,limit===1000?[1000]:[1000,5000])
      assert.equal(rows.length,limit)
      assert.ok(rows.every((row,i)=>row.time===bar(6001-limit+i).time))
    }finally{provider.destroy()}
  }
  assert.equal(peak,4)
})

test('Pine transport restores overlapping data, replacements and shortened plots without losing style changes',()=>{
  const {PineBarSender,PineBarReceiver,PinePlotTransfer}=load('pineTransfer')
  const sender=new PineBarSender(),receiver=new PineBarReceiver()
  const rows=Array.from({length:2000},(_,i)=>bar(i))
  for(const data of [rows.slice(200),rows.slice(0,1600),[bar(-1)],rows.slice(150)]){
    const message=structuredClone(sender.pack(data))
    assert.deepEqual(receiver.unpack(message.bars,message.spans),data)
  }
  const updated=rows.slice(150)
  updated[150]={...updated[150],close:555}
  updated[151]={...updated[151],closed:false}
  const message=structuredClone(sender.pack(updated))
  assert.equal(message.bars.length,2)
  assert.deepEqual(receiver.unpack(message.bars,message.spans),updated)
  const writer=new PinePlotTransfer(),reader=new PinePlotTransfer()
  for(const n of [610,610,609,651]){
    const points=rows.slice(0,n).map(({time},i)=>({time,value:i,color:i===n-1?'red':'blue'}))
    const model={series:[{id:'line',points},{id:'candles',bars:rows.slice(-2)}],labels:[{x:n}]}
    const packed=structuredClone(writer.pack(model))
    if(n===609)assert.equal(packed.model.series[0].points.length,1)
    assert.deepEqual(reader.unpack(packed.model,packed.prefixes),model)
  }
})

test('reconnecting the live feed repairs missing candles before releasing buffered chart updates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(Date, 'now', () => 4 * 3600000)
  const originalSocket = globalThis.WebSocket, originalLocation = globalThis.location
  const sockets = [], plots = [], quotes = [], calls = [], pending = deferred()
  class Socket {
    static OPEN = 1
    readyState = 0
    sent = []
    constructor() { sockets.push(this) }
    send(value) { this.sent.push(JSON.parse(value)) }
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket = Socket
  globalThis.location = { protocol: 'http:', host: 'localhost' }
  t.after(() => { globalThis.WebSocket = originalSocket; globalThis.location = originalLocation })
  const { OpenTradingProvider } = load('provider', {
    './marketStream': load('marketStream', {}),
    './api': { chartApi: { bars: async query => {
      calls.push(query)
      return query.start === undefined ? { symbol: info, bars: [bar(1)] }
        : query.start >= bar(4).time ? { symbol: info, bars: [] } : pending.promise
    } } }, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {},
  })
  const provider = new OpenTradingProvider(() => {}); provider.catalog = [info]
  t.after(() => provider.destroy())
  await provider.getBars(info.id, '60', { limit: 1 })
  provider.subscribe(info.id, '60', value => plots.push(value.time))
  provider.subscribeQuotes(info.id, '60', value => quotes.push(value.price))
  const open = socket => { socket.readyState = 1; socket.onopen() }
  const emit = (socket, index) => socket.onmessage({ data: JSON.stringify({ type: 'bar', symbol: info.id,
    timeframe: '1h', generation: socket.sent.at(-1).generation, sequence: index,
    bar: { ...bar(index), close: 100 + index }, live: true, observed_at: Date.now() }) })
  open(sockets[0]); emit(sockets[0], 1)
  sockets[0].readyState = 3; sockets[0].onclose()
  t.mock.timers.tick(2000); open(sockets[1])
  for (let i = 0; i < 10; i++) await Promise.resolve()
  emit(sockets[1], 4)
  assert.deepEqual(plots, [bar(1).time], 'the chart must wait for its missing historical candles')
  assert.deepEqual(quotes, [101, 104], 'live quotes remain independent from chart history recovery')
  assert.equal(calls.at(-1).start, bar(1).time)
  pending.resolve({ symbol: info, bars: [bar(1), bar(2), bar(3)] })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  assert.deepEqual([...new Set(plots)], [1, 2, 3, 4].map(index => bar(index).time))
})

test('identical requests share one transport and cancelling one consumer does not cancel the other', async () => {
  const waiting = deferred(), signals = []
  const cache = createBarRequests((_query, signal) => { signals.push(signal); return waiting.promise })
  const firstAbort = new AbortController(), secondAbort = new AbortController()
  const first = cache.load(query, firstAbort.signal), second = cache.load({ ...query }, secondAbort.signal)
  const cancelled = assert.rejects(first, { name: 'AbortError' })
  firstAbort.abort(); await cancelled
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  waiting.resolve(response)
  assert.equal(await second, response)
  assert.equal(await cache.load(query), response)
  assert.equal(signals.length, 1)
})

test('superseded requests abort their transport, and an abandoned answer cannot replace the new request', async () => {
  const requests = []
  const cache = createBarRequests((_query, signal) => { const request = { ...deferred(), signal }; requests.push(request); return request.promise })
  const controller = new AbortController(), stale = cache.load(query, controller.signal)
  const cancelled = assert.rejects(stale, { name: 'AbortError' })
  controller.abort(); await cancelled
  assert.equal(requests[0].signal.aborted, true)
  const current = cache.load(query)
  requests[1].resolve(response); await current
  requests[0].resolve({ ...response, bars: [] }); await Promise.resolve()
  assert.equal(await cache.load(query), response)
  const preAborted = new AbortController(); preAborted.abort()
  await assert.rejects(cache.load(query, preAborted.signal), { name: 'AbortError' })
  assert.equal(requests.length, 2)
})

test('historical cutoffs, venues and periods are isolated and the response cache is bounded by total bars', async () => {
  const calls = []
  const cache = createBarRequests(async item => { calls.push(item); return { symbol: info, bars: [bar(1), bar(2)] } }, { maxBars: 4 })
  await cache.load(query)
  await cache.load({ ...query, end: query.end - 1 })
  assert.equal(calls.length, 2, 'a replay cutoff must never reuse a response with later candles')
  await cache.load({ ...query, symbol: 'binance:usdm:BTCUSDT' })
  assert.equal(cache.peek(query), undefined, 'the oldest result must be evicted when the bar budget is exceeded')
  await cache.load({ ...query, timeframe: '4h' })
  assert.equal(calls.length, 4)
})

test('expired live data remains available as a preview while the fresh request replaces it', async t => {
  let clock = Date.UTC(2026, 10, 26, 12), count = 0
  t.mock.method(Date, 'now', () => clock)
  const cache = createBarRequests(async () => { count++; return response })
  const live = { ...query, end: clock }
  await cache.load(live)
  clock += 100
  await cache.load({ ...live, end: clock })
  assert.equal(count, 1)
  clock += 60000
  assert.equal(cache.peek({ ...live, end: clock }), response)
  await cache.load({ ...live, end: clock })
  assert.equal(count, 2)
})

test('empty historical responses can recover on retry instead of being cached as a long-lived end of history', async t => {
  let clock = Date.UTC(2026, 10, 26, 12), count = 0
  t.mock.method(Date, 'now', () => clock)
  const cache = createBarRequests(async () => { count++; return count === 1 ? { ...response, bars: [] } : response }, { historical: true })
  assert.equal((await cache.load(query)).bars.length, 0)
  clock += 2001
  assert.equal((await cache.load(query)).bars.length, 1)
  assert.equal(count, 2)
})

test('a prefetched market paints immediately and refreshes only its tail before filling older history', async t => {
  t.mock.method(Date, 'now', () => bar(999).time + 1000)
  const calls = [], older = deferred()
  const cache = createBarRequests(async query => {
    calls.push(query)
    if (query.start !== undefined) return { symbol: info, bars: [bar(999)] }
    if (query.limit === 200) return { symbol: info, bars: Array.from({ length: 200 }, (_, i) => bar(800 + i)) }
    return older.promise
  })
  const { OpenTradingProvider } = load('provider', {
    './api': { chartApi: { bars: cache.load, cachedBars: cache.peek } }, './locale': { cw: key => key },
    './symbolIcons': {}, './symbolSearch': {},
  })
  const provider = new OpenTradingProvider(() => {}); provider.catalog = [info]
  try {
    await provider.preload(info.id, '60', new AbortController().signal)
    const batches = []
    const loading = provider.getBarsProgressive(info.id, '60', { limit: 1000 }, batch => batches.push(batch))
    for (let i = 0; i < 30; i++) await Promise.resolve()
    assert.equal(batches[0].length, 200)
    assert.equal(calls.length, 3)
    assert.equal(calls[1].start, bar(999).time)
    assert.equal(calls[2].end, 800 * 3600000 - 1)
    assert.equal(calls[2].limit, 800)
    older.resolve({ symbol: info, bars: Array.from({ length: 800 }, (_, i) => bar(i)) })
    const full = await loading
    assert.equal(full.length, 1000)
    assert.equal(new Set(full.map(bar => bar.time)).size, 1000)
  } finally { provider.destroy() }
})

test('recent market history keeps live revisions when an earlier HTTP response arrives and bounds inactive series', () => {
  const { MarketSeriesCache } = load('marketSeriesCache')
  const cache = new MarketSeriesCache(4, 2), key = JSON.stringify([info.id, '1h'])
  cache.merge(key, [bar(1), bar(2)])
  const requestedAt = cache.version
  cache.publish(key, { ...bar(2), close: 105 })
  cache.publish(key, bar(3))
  cache.merge(key, [bar(0), bar(1), bar(2)], requestedAt)
  assert.deepEqual(cache.read(key).map(value => [value.time, value.close]), [
    [bar(0).time, 101], [bar(1).time, 101], [bar(2).time, 105], [bar(3).time, 101],
  ])
  cache.markExhausted(key)
  cache.publish(key, bar(4))
  assert.equal(cache.exhausted(key), false, 'trimming the oldest candle means the full listing history is no longer cached')
  cache.merge('other-period', [bar(1)])
  assert.equal(cache.read(key).length, 0, 'total retained bars must stay within the budget')
  cache.merge(key, [bar(3)])
  cache.read('other-period')
  cache.merge('other-market', [bar(2)])
  assert.equal(cache.read(key).length, 0, 'the least recently used series must also respect the entry budget')
})

test('alternating markets paints the last streamed candle immediately and late history cannot rewind it', async t => {
  t.mock.method(Date, 'now', () => bar(1000).time + 1000)
  const other = { ...info, id: 'binance:spot:QQQBUSDT', symbol: 'QQQBUSDT' }
  const calls = [], listeners = new Map(), older = deferred(), tail = deferred(), batches = []
  let phase = 'cold'
  const { OpenTradingProvider } = load('provider', {
    './marketStream': { sharedMarketStream: { subscribe: (id, tf, listener) => {
      listeners.set(id, listener); return () => listeners.delete(id)
    } } },
    './api': { chartApi: { bars: async query => {
      calls.push(query)
      const symbol = query.symbol === info.id ? info : other
      if (query.start !== undefined) {
        if (query.end < bar(1000).time) return { symbol, bars: [bar(999)] }
        return phase === 'return' ? tail.promise : { symbol, bars: [bar(999), bar(1000)] }
      }
      if (symbol === other) return { symbol, bars: Array.from({ length: 1000 }, (_, i) => bar(i + 1)) }
      if (query.limit === 200) return { symbol, bars: Array.from({ length: 200 }, (_, i) => bar(800 + i)) }
      return older.promise
    } } }, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {},
  })
  const provider = new OpenTradingProvider(() => {}); provider.catalog = [info, other]
  try {
    const loading = provider.getBarsProgressive(info.id, '60', { limit: 1000 }, batch => batches.push(batch))
    for (let i = 0; i < 20; i++) await Promise.resolve()
    const release = provider.subscribe(info.id, '60', () => {})
    listeners.get(info.id).bar({ bar: { ...bar(999), close: 106 } })
    listeners.get(info.id).bar({ bar: { ...bar(1000), close: 107 } })
    older.resolve({ symbol: info, bars: Array.from({ length: 800 }, (_, i) => bar(i)) })
    const completed = await loading
    assert.equal(completed.at(-1).time, bar(1000).time)
    assert.equal(completed.at(-1).close, 107)
    assert.equal(completed.at(-2).close, 106)
    release()
    await provider.getBarsProgressive(other.id, '60', { limit: 200 }, () => {})
    const count = calls.length
    phase = 'return'
    const revisited = []
    const returning = provider.getBarsProgressive(info.id, '60', { limit: 1000 }, batch => revisited.push(batch))
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(revisited[0].length, 1000)
    assert.equal(revisited[0].at(-1).close, 107, 'the forming candle must survive a visit to another symbol')
    assert.equal(calls.length, count + 1)
    assert.equal(calls.at(-1).start, bar(1000).time, 'a warm switch requests only the missing tail')
    tail.resolve({ symbol: info, bars: [{ ...bar(1000), close: 108 }] })
    assert.equal((await returning).at(-1).close, 108)
    const historical = await provider.getBarsProgressive(info.id, '60', { from: bar(999).time, to: bar(999).time + 1000, limit: 1 }, () => {})
    assert.equal(calls.at(-1).end, bar(999).time + 1000, 'an explicit historical cutoff must not use the latest preview')
    assert.ok(historical.length > 0 && historical.every(value => value.time <= bar(999).time + 1000))
  } finally { provider.destroy() }
})

test('a reused HTTP tail and an older server snapshot cannot rewind a streamed candle on revisit or repair', async t => {
  const now = Date.now(), stamp = Math.floor(now / 3600000) * 3600000
  const other = { ...info, id: 'binance:spot:QQQBUSDT' }, listeners = new Map(), calls = []
  const candle = close => ({ ...bar(0), time: stamp, closeTime: stamp + 3600000, closed: false, high: 120, close })
  const cache = createBarRequests(async query => {
    calls.push(query)
    return { symbol: info, bars: [candle(101)], observed_at: now - 1000 }
  })
  const { OpenTradingProvider } = load('provider', {
    './api': { chartApi: { bars: cache.load, cachedBars: cache.peek } }, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {},
    './marketStream': { sharedMarketStream: { subscribe(id, tf, listener) { listeners.set(id, listener); return () => listeners.delete(id) } } },
  })
  const provider = new OpenTradingProvider(() => {}); provider.catalog = [info, other]
  const read = id => provider.getBarsProgressive(id, '60', { limit: 1 }, () => {})
  try {
    await read(info.id); await read(info.id)
    const plotted = [], off = provider.subscribe(info.id, '60', bar => plotted.push(bar.close))
    listeners.get(info.id).bar({ symbol: info.id, timeframe: '1h', live: true, observed_at: now, bar: candle(110) })
    await read(other.id)
    const count = calls.length
    assert.equal((await read(info.id)).at(-1).close, 110)
    assert.equal(calls.length, count, 'this revisit actually reused the cached transport')
    listeners.get(info.id).reset()
    for (let i = 0; i < 30; i++) await Promise.resolve()
    assert.equal(plotted.at(-1), 110, 'reconnect repair also retains the newer live observation')
    // A fresh browser request can still hit a stale server/proxy response.
    listeners.get(info.id).bar({ symbol: info.id, timeframe: '1h', live: false, observed_at: now - 1000, bar: candle(102) })
    assert.equal(plotted.at(-1), 110)
    off()
  } finally { provider.destroy() }
})

test('a failed background history page rejects while retaining the already delivered preview', async () => {
  const batches = [], failure = new Error('upstream unavailable')
  const { OpenTradingProvider } = load('provider', {
    './api': { chartApi: { bars: async query => {
      if (query.limit !== 200) throw failure
      return { symbol: info, bars: Array.from({ length: 200 }, (_, i) => bar(800 + i)) }
    } } }, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {},
  })
  const provider = new OpenTradingProvider(() => {}); provider.catalog = [info]
  try {
    await assert.rejects(provider.getBarsProgressive(info.id, '60', { limit: 1000 }, batch => batches.push(batch)), failure)
    assert.equal(batches.at(-1).length, 200)
  } finally { provider.destroy() }
})

test('chart timeframes preserve startup priority and round-trip custom replay periods', () => {
  const { timeframes, velaTimeframe, initialChartTimeframe } = load('marketIdentity')
  assert.equal(initialChartTimeframe(['1d', '1h', '1m']), '60')
  assert.equal(initialChartTimeframe(['1d', '1w', '4h']), '240')
  assert.equal(initialChartTimeframe(['1w']), 'W')
  for (const timeframe of ['7m', '3h', '3d', '2w', '3M', '10T', '12s']) {
    assert.equal(timeframes[velaTimeframe(timeframe)], timeframe)
  }
})

test('an aborted history request cannot publish a late batch or overwrite the symbol catalog', async t => {
  const response = deferred(), started = deferred(), abort = new AbortController()
  const { OpenTradingProvider } = load('provider', {
    './api': { chartApi: { bars: () => { started.resolve(); return response.promise } } },
    './marketStream': {}, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {},
  })
  const provider = new OpenTradingProvider(() => {})
  provider.catalog = [{ ...info, name: 'current' }]
  t.after(() => provider.destroy())
  const batches = []
  const result = provider.getBarsProgressive(info.id, '60', { to: bar(2).time, limit: 1 },
    bars => batches.push(bars), { signal: abort.signal })
  await started.promise
  abort.abort()
  response.resolve({ symbol: { ...info, name: 'obsolete' }, bars: [bar(1)] })
  assert.deepEqual(await result, [])
  assert.deepEqual(batches, [])
  assert.equal(provider.catalog[0].name, 'current')
})
