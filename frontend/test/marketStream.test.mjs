import assert from 'node:assert/strict'
import test from 'node:test'
import { chartLoader } from './helpers/chartModule.mjs'
import * as vue from 'vue'

const sharedModules = new Map()
function load(name, modules = {}) {
  return chartLoader({ '@/modules/personal/browserPaperStore': { paperStore: { accounts: async () => [], fundingChecked: async () => {} } }, ...modules }, sharedModules)(name)
}
const { createMarketStream } = load('marketStream', {})
const bar = time => ({ time, open: 100, high: 102, low: 99, close: 101, volume: 10 })

test('live cache replaces and appends without traversing history; old observations and global eviction stay correct', () => {
  const { MarketSeriesCache } = load('marketSeriesCache')
  const cache = new MarketSeriesCache(32000)
  cache.merge('a', Array.from({ length: 32000 }, (_, i) => bar(i)), 1, 100)
  cache.markExhausted('a')
  const entry = cache.entries.get('a'), previous = entry.bars
  previous.map = previous.sort = previous.slice = () => { throw new Error('live update traversed history') }
  const update = { ...bar(31999), close: 110 }
  assert.equal(cache.publish('a', update, 200).close, 110)
  update.close = 120
  assert.equal(cache.get('a', 31999).close, 110)
  assert.equal(cache.publish('a', bar(31999), 150).close, 110)
  assert.equal(cache.publish('a', bar(32000), 201).time, 32000)
  assert.equal(cache.get('a', 0), undefined)
  assert.equal(cache.exhausted('a'), false)
  delete previous.map; delete previous.sort; delete previous.slice
  for (let i = 32001; i < 36200; i++) cache.publish('a', bar(i), i)
  assert.equal(cache.read('a').length, 32000)
  assert.equal(cache.read('a')[0].time, 4200)
  cache.merge('a', [{ ...bar(36000), close: 1 }], 0, 101)
  assert.equal(cache.get('a', 36000).close, 101)
  cache.merge('b', [bar(1)])
  assert.equal(cache.read('a').length, 0)
  assert.equal(cache.read('b').length, 1)
})
function sockets(t) {
  const originalSocket = globalThis.WebSocket, originalLocation = globalThis.location, result = []
  class Socket {
    static OPEN = 1
    readyState = 0
    sent = []
    constructor() { result.push(this) }
    send(value) { this.sent.push(JSON.parse(value)) }
    close() { this.readyState = 3; this.onclose?.() }
    open() { this.readyState = 1; this.onopen() }
    emit(message) { this.onmessage({ data: JSON.stringify(message) }) }
  }
  globalThis.WebSocket = Socket; globalThis.location = { protocol: 'http:', host: 'localhost' }
  t.after(() => { globalThis.WebSocket = originalSocket; globalThis.location = originalLocation })
  return result
}

test('many chart consumers share one connection and one subscription per venue, symbol and period', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wires = sockets(t), stream = createMarketStream(), received = [], statuses = []
  const listener = id => ({ bar: message => received.push([id, message.bar.time]), status: message => statuses.push([id, message.status]), reset() {} })
  const releases = Array.from({ length: 30 }, (_, i) => stream.subscribe('binance:spot:BTCUSDT', '1h', listener(i)))
  const different = stream.subscribe('binance:usdm:BTCUSDT', '1h', listener('futures'))
  assert.equal(wires.length, 1)
  wires[0].open()
  assert.equal(wires[0].sent.filter(message => message.type === 'subscribe').length, 2)
  const spot = wires[0].sent.find(message => message.symbol === 'binance:spot:BTCUSDT')
  wires[0].emit({ ...spot, type: 'bar', sequence: 1, bar: bar(1) })
  assert.equal(received.length, 30)
  releases.shift()()
  assert.equal(wires[0].sent.filter(message => message.type === 'unsubscribe').length, 0)
  releases.forEach(release => release())
  assert.equal(wires[0].sent.filter(message => message.type === 'unsubscribe').length, 1)
  assert.equal(wires[0].readyState, 1)
  different()
  t.mock.timers.tick(250)
  assert.equal(wires[0].readyState, 3)
  assert.deepEqual(stream.inspect(), { channels: 0, listeners: 0, connected: false })
})

test('a warm symbol switch reuses the connection while releasing its previous subscription immediately', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wires = sockets(t), stream = createMarketStream()
  const listener = { bar() {}, status() {}, reset() {} }
  const first = stream.subscribe('binance:spot:BTCUSDT', '5m', listener)
  wires[0].open(); first()
  assert.equal(wires[0].sent.at(-1).type, 'unsubscribe')
  t.mock.timers.tick(200)
  const second = stream.subscribe('binance:spot:QQQBUSDT', '5m', listener)
  t.mock.timers.tick(1000)
  assert.equal(wires.length, 1)
  assert.equal(wires[0].readyState, 1)
  assert.equal(wires[0].sent.at(-1).symbol, 'binance:spot:QQQBUSDT')
  second(); t.mock.timers.tick(250)
  assert.equal(wires[0].readyState, 3)
  assert.equal(stream.inspect().channels, 0)
})

test('a missing tick-channel envelope repairs before the next bar and rejects older duplicates',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const wires=sockets(t),stream=createMarketStream(),events=[]
  const release=stream.subscribe('binance:spot:BTCUSDT','10T',{bar:message=>events.push(message.bar.time),status(){},reset:()=>events.push('repair')})
  wires[0].open();const channel=wires[0].sent[0]
  wires[0].emit({...channel,type:'bar',sequence:1,bar:bar(1)})
  wires[0].emit({...channel,type:'bar',sequence:3,bar:bar(3)})
  wires[0].emit({...channel,type:'bar',sequence:2,bar:bar(2)})
  assert.deepEqual(events,[1,'repair',3]);release();t.mock.timers.tick(250)
})

test('capacity errors retry just the affected channel until its last listener leaves', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const wires=sockets(t), stream=createMarketStream()
  const release=stream.subscribe('BTC','1m',{bar(){},status(){},reset(){}})
  wires[0].open()
  const denied=()=>wires[0].emit({...wires[0].sent.at(-1),type:'status',status:'error',retryable:true})
  denied();t.mock.timers.tick(5000)
  assert.equal(wires[0].sent.length,2)
  assert.notEqual(wires[0].sent[0].generation,wires[0].sent[1].generation)
  denied();release();t.mock.timers.tick(5000)
  assert.equal(wires[0].sent.at(-1).type,'unsubscribe')
})

test('reconnect resubscribes once, rejects old generations and releases its retry after the last consumer', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wires = sockets(t), stream = createMarketStream(), received = [], resets = [], status = []
  const release = stream.subscribe('binance:spot:ETHUSDT', '15m', { bar: message => received.push(message.bar.time), status: message => status.push(message.status), reset: () => resets.push(true) })
  wires[0].open()
  const first = wires[0].sent[0]
  wires[0].emit({ ...first, type: 'bar', sequence: 1, bar: bar(1) })
  wires[0].emit({ ...first, type: 'bar', sequence: 1, bar: bar(9) })
  wires[0].close()
  assert.equal(status.at(-1), 'offline')
  t.mock.timers.tick(2000)
  wires[1].open()
  assert.equal(resets.length, 1)
  wires[1].emit({ ...first, type: 'bar', sequence: 2, bar: bar(8) })
  wires[1].emit({ ...wires[1].sent[0], type: 'bar', sequence: 1, bar: bar(2) })
  assert.deepEqual(received, [1, 2])
  wires[1].close(); release(); t.mock.timers.tick(60_000)
  assert.equal(wires.length, 2)
  assert.equal(stream.inspect().channels, 0)
})

test('providers pause and release their own chart listeners without stopping another provider or live-order quotes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wires = sockets(t), sharedMarketStream = createMarketStream(), plots = [], quotes = [], observed = []
  const { OpenTradingProvider } = load('provider', { './marketStream': { sharedMarketStream }, './api': {}, './locale': { cw: key => key }, './symbolIcons': {}, './symbolSearch': {} })
  const a = new OpenTradingProvider(() => {}, undefined, (id, quote) => observed.push([id, quote.price])), b = new OpenTradingProvider(() => {})
  t.after(() => { a.destroy(); b.destroy() })
  const offA = a.subscribe('binance:spot:BTCUSDT', '60', value => plots.push(['a', value.time]))
  const offB = b.subscribe('binance:spot:BTCUSDT', '60', value => plots.push(['b', value.time]))
  const offQuote = a.subscribeQuotes('binance:spot:BTCUSDT', '60', value => quotes.push(value.price))
  wires[0].open()
  const emit = time => wires[0].emit({ ...wires[0].sent[0], type: 'bar', sequence: time, bar: bar(time), live: true, observed_at: Date.now() })
  emit(1); a.setPaused(true); emit(2); b.destroy(); emit(3)
  assert.deepEqual(plots, [['a', 1], ['b', 1], ['b', 2]])
  assert.deepEqual(quotes, [101, 101, 101])
  assert.deepEqual(observed, Array.from({ length: 3 }, () => ['binance:spot:BTCUSDT', 101]))
  assert.equal(wires[0].sent.filter(item => item.type === 'subscribe').length, 1)
  offQuote(); offA(); offB(); a.destroy()
  t.mock.timers.tick(250)
  assert.equal(wires[0].readyState, 3)
})

test('paper sell limits fill from the current chart quote even when the order watches another period', async t => {
  const wires=sockets(t), sharedMarketStream=createMarketStream(), now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {OpenTradingProvider}=load('provider',{'./marketStream':{sharedMarketStream},'./api':{},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{}})
  const provider=new OpenTradingProvider(()=>{}),id='binance:spot:BTCUSDT'
  const model=load('replayModel'),sizing=load('replayQuantity')
  const {createWorkspacePaper}=load('workspacePaper',{'vue':vue,'./replayModel':model,'./replayQuantity':sizing,'./locale':{cw:key=>key},
    './api':{chartApi:{quotes:async()=>[{id,price:60750,updated_at:now-1000}]}}})
  const paper=createWorkspacePaper({workspace:vue.shallowRef({active:{}}),symbols:vue.ref([{id,timeframes:['1m','5m'],metadata:{mintick:.01}}]),symbolId:vue.ref(id),timeframe:vue.ref('5m'),
    subscribe:(symbol,tf,callback)=>provider.subscribeQuotes(symbol,tf,callback),latestQuote:symbol=>provider.latestQuote(symbol)})
  try {
    provider.subscribe(id,'5',()=>{});wires[0].open()
    assert.equal(await paper.place(-1,'limit',60756.7),true)
    assert.ok(paper.account.pending)
    const current=wires[0].sent.find(message=>message.type==='subscribe'&&message.timeframe==='5m')
    const emit=(sequence,live,observed_at,close)=>wires[0].emit({...current,type:'bar',sequence,live,observed_at,bar:{...bar(now),close}})
    emit(1,false,now,60800);emit(2,true,now-3600000,60800)
    assert.ok(paper.account.pending,'historical and stale bars cannot fill a live order')
    emit(3,true,now,60772.66)
    assert.equal(paper.account.pending,undefined)
    assert.equal(paper.account.position.price,60772.66)
    const older=wires[0].sent.find(message=>message.type==='subscribe'&&message.timeframe==='1m')
    wires[0].emit({...older,type:'bar',sequence:1,live:true,observed_at:now-500,bar:{...bar(now),close:60740}})
    assert.equal(paper.account.price,60772.66,'another period cannot rewind the latest quote')
    paper.account.close(now)
    assert.equal(await paper.place(-1,'limit',60756.7),true)
    assert.equal(paper.account.pending,undefined,'an older HTTP quote cannot delay an already marketable order')
    assert.equal(paper.account.position.price,60772.66)
    paper.account.close(now)
    assert.equal(await paper.place(1,'limit',60756.7),true)
    assert.ok(paper.account.pending,'the latest higher price must keep a buy limit pending')
    const offOther=provider.subscribe('binance:usdm:BTCUSDT','5',()=>{})
    const other=wires[0].sent.find(message=>message.type==='subscribe'&&message.symbol==='binance:usdm:BTCUSDT')
    wires[0].emit({...other,type:'bar',sequence:1,live:true,observed_at:now+1,bar:{...bar(now),close:60700}})
    assert.ok(paper.account.pending,'a futures quote cannot fill the spot order')
    emit(4,true,now+2,60740)
    assert.equal(paper.account.pending,undefined)
    assert.equal(paper.account.position.price,60740)
    offOther()
  } finally {paper.dispose();provider.destroy()}
})

test('live long and short protection fills from chart ticks or the retained background quote feed', async t => {
  const wires=sockets(t),sharedMarketStream=createMarketStream(),now=Date.now(),id='binance:spot:BTCUSDT'
  t.mock.method(Date,'now',()=>now)
  const info={id,timeframes:['1m','5m'],session:'24x7',metadata:{mintick:.01}}
  const {OpenTradingProvider}=load('provider',{'./marketStream':{sharedMarketStream},'./api':{chartApi:{bars:async()=>({symbol:info,bars:[]})}},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{}})
  const provider=new OpenTradingProvider(()=>{});provider.catalog=[info]
  const {createWorkspacePaper}=load('workspacePaper',{'vue':vue,'./replayModel':load('replayModel'),'./replayQuantity':load('replayQuantity'),'./locale':{cw:key=>key},
    './api':{chartApi:{quotes:async()=>[{id,price:100,updated_at:now-1000}]}}})
  const paper=createWorkspacePaper({workspace:vue.shallowRef({active:{}}),symbols:vue.ref([info]),symbolId:vue.ref(id),timeframe:vue.ref('5m'),
    subscribe:(symbol,tf,callback)=>provider.subscribeQuotes(symbol,tf,callback),latestQuote:symbol=>provider.latestQuote(symbol)})
  let sequence=0
  const emit=(tf,price,live=true,stale=false)=>{
    const subscription=wires[0].sent.findLast(row=>row.type==='subscribe'&&row.timeframe===tf)
    wires[0].emit({...subscription,type:'bar',sequence:++sequence,live,observed_at:stale?now-3600000:now+sequence,bar:{...bar(now),close:price}})
  }
  try {
    provider.subscribe(id,'5',()=>{});wires[0].open();paper.amount.value=200
    for(const side of [1,-1])for(const kind of ['tp','sl'])for(const partial of [false,true])for(const paused of [false,true]){
      provider.setPaused(false);emit('5m',100)
      assert.equal(await paper.place(side,'market',100),true)
      const price=100+side*(kind==='tp'?10:-10),before=paper.account.trades.length
      paper.account.addExit(price,Date.now(),partial?.5:undefined)
      provider.setPaused(paused);const tf=paused?'1m':'5m'
      emit(tf,price,false);emit(tf,price,true,true)
      assert.equal(paper.account.trades.length,before,'history and stale ticks cannot trigger protection')
      emit(tf,price)
      const fill=paper.account.trades.at(-1),label=JSON.stringify({side,kind,partial,paused})
      assert.equal(paper.account.trades.length,before+1,label);assert.equal(fill.reason,kind,label)
      assert.equal(fill.exit,price,label);assert.equal(fill.quantity,partial?.5:2,label)
      assert.equal(paper.account.position?.quantity,partial?1.5:undefined,label)
      if(paper.account.position)paper.account.close(now+sequence)
    }
  } finally {paper.dispose();provider.destroy()}
})

test('chart or quote display failures cannot prevent the remaining order consumers receiving a live price', t => {
  const wires=sockets(t),sharedMarketStream=createMarketStream(),prices=[],failures=[]
  t.mock.method(console,'error',(...args)=>failures.push(args))
  const {OpenTradingProvider}=load('provider',{'./marketStream':{sharedMarketStream},'./api':{},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{}})
  const provider=new OpenTradingProvider(()=>{},undefined,()=>{throw Error('watchlist display failed')})
  try {
    provider.subscribe('binance:spot:BTCUSDT','5',()=>{throw Error('chart display failed')})
    provider.subscribeQuotes('binance:spot:BTCUSDT','1',()=>{throw Error('one quote consumer failed')})
    provider.subscribeQuotes('binance:spot:BTCUSDT','1',quote=>prices.push(quote.price))
    wires[0].open();const subscription=wires[0].sent.find(row=>row.timeframe==='5m')
    wires[0].emit({...subscription,type:'bar',sequence:1,live:true,observed_at:Date.now(),bar:bar(1)})
    assert.deepEqual(prices,[101])
    assert.equal(failures.length,3)
  } finally {provider.destroy()}
})

test('joining a live channel repairs its history, rejects corrupt bars and supports an explicit feed retry', t => {
  const wires=sockets(t), stream=createMarketStream(), resets=[], received=[]
  const listener=id=>({bar:message=>received.push([id,message.bar.time]),status(){},reset:()=>resets.push(id)})
  const first=stream.subscribe('web3:solana:CaseSensitiveToken','15m',listener('first'))
  wires[0].open()
  const second=stream.subscribe('web3:solana:CaseSensitiveToken','15m',listener('second'))
  assert.deepEqual(resets,['second'])
  const subscription=wires[0].sent[0]
  wires[0].emit({...subscription,type:'bar',sequence:1,bar:{...bar(1),close:null}})
  assert.equal(received.length,0)
  stream.refresh(subscription.symbol,subscription.timeframe)
  assert.deepEqual(resets,['second','first','second'])
  const renewed=wires[0].sent.at(-1)
  assert.notEqual(renewed.generation,subscription.generation)
  wires[0].emit({...subscription,type:'bar',sequence:2,bar:bar(2)})
  wires[0].emit({...renewed,type:'bar',sequence:1,bar:bar(3)})
  assert.deepEqual(received,[['first',3],['second',3]])
  second();first()
})

test('feed status and history errors are isolated by symbol and timeframe', () => {
  const channels = new Map(), events = []
  const {OpenTradingProvider}=load('provider',{'./marketStream':{sharedMarketStream:{subscribe:(id,tf,listener)=>{
    channels.set(tf,listener);return()=>{}
  }}},'./api':{},'./locale':{cw:key=>key},'./symbolIcons':{},'./symbolSearch':{}})
  const provider=new OpenTradingProvider((id,status,error,tf)=>events.push([tf,status]))
  try {
    provider.subscribe('binance:spot:BTCUSDT','60',()=>{})
    provider.subscribe('binance:spot:BTCUSDT','5',()=>{})
    channels.get('5m').status({symbol:'binance:spot:BTCUSDT',timeframe:'5m',status:'offline'})
    channels.get('1h').status({symbol:'binance:spot:BTCUSDT',timeframe:'1h',status:'live'})
    assert.equal(provider.statuses.get(JSON.stringify(['binance:spot:BTCUSDT','5m'])).status,'offline')
    assert.equal(provider.statuses.get(JSON.stringify(['binance:spot:BTCUSDT','1h'])).status,'live')
    assert.deepEqual(events,[['5m','offline'],['1h','live']])
  } finally {provider.destroy()}
})

test('a stalled upgrade times out and a manual retry replaces it while retaining every channel', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wires = sockets(t), stream = createMarketStream(), statuses = []
  const listener = { bar() {}, reset() {}, status: message => statuses.push(message.status) }
  const first = stream.subscribe('binance:spot:BTCUSDT', '5m', listener)
  const second = stream.subscribe('binance:spot:QQQBUSDT', '5m', listener)
  t.mock.timers.tick(12_000)
  assert.equal(wires[0].readyState, 3)
  assert.deepEqual(statuses, ['offline', 'offline'])
  t.mock.timers.tick(2000)
  assert.equal(wires.length, 2)
  stream.refresh('binance:spot:BTCUSDT', '5m')
  assert.equal(wires[1].readyState, 3)
  assert.equal(wires.length, 3)
  wires[2].open()
  assert.equal(wires[2].sent.filter(item => item.type === 'subscribe').length, 2)
  first(); second(); t.mock.timers.tick(250)
  t.mock.timers.tick(60_000)
  assert.equal(wires.length, 3)
})

test('catalog reads are shared and bounded while failed and empty symbols remain retryable', async () => {
  const {createSymbolRequests}=load('symbolRequests'),calls=[]
  let fail=true
  const symbols=createSymbolRequests(async (id,wait)=>{calls.push([id,wait]);await Promise.resolve();
    if(id==='missing')return [];if(id==='failure'&&fail)throw Error('unavailable');return [{id}]})
  const values=await Promise.all(Array.from({length:40},()=>symbols('binance:spot:ETHUSDT')))
  assert.equal(calls.length,1);assert.equal(values.length,40)
  await symbols('binance:spot:ETHUSDT');assert.equal(calls.length,1)
  await symbols('binance:spot:ETHUSDT',{waitForRefresh:true});assert.equal(calls.length,2)
  await symbols('binance:usdm:ETHUSDT');assert.equal(calls.length,3)
  await symbols('missing');await symbols('missing');assert.equal(calls.length,5)
  await assert.rejects(symbols('failure'));fail=false;await symbols('failure');assert.equal(calls.length,7)
  for(let i=0;i<140;i++)await symbols('token'+i)
  await symbols('binance:spot:ETHUSDT');assert.equal(calls.at(-1)[0],'binance:spot:ETHUSDT');assert.equal(calls.length,148)
})

test('page subscription limit waits for a freed slot including a release crossing the rejection', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const wires = sockets(t), stream = createMarketStream(), listener = {bar(){}, status(){}, reset(){}}
  const first = stream.subscribe('A','1m',listener)
  const second = stream.subscribe('B','1m',listener)
  const third = stream.subscribe('C','1m',listener)
  const wire = wires[0]
  wire.open()
  const deny = msg => wire.emit({...msg, type:'status', status:'error', code:'subscription_limit', retryable:false})
  deny(wire.sent[1])
  t.mock.timers.tick(30000)
  assert.equal(wire.sent.length,3)
  first()
  assert.deepEqual(wire.sent.slice(-2).map(m=>[m.type,m.symbol]), [['unsubscribe','A'],['subscribe','B']])
  second()
  deny(wire.sent[2])
  assert.equal(wire.sent.at(-1).symbol,'C')
  assert.notEqual(wire.sent.at(-1).generation,wire.sent[2].generation)
  deny(wire.sent.at(-1))
  third()
  assert.equal(stream.inspect().channels,0)
  assert.equal(wire.sent.length,7)
})
