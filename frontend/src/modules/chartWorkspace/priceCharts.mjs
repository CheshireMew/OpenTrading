/** Price-based chart data. Times are real source times, including duplicates.
 * Consumers must use the bar key / logical index instead of inventing timestamps. */
import {periodEnd,isTickTimeframe} from './intervals.mjs'

export const priceChartTypes=['renko','range','linebreak','kagi','pnf']
const clean=value=>Number(value.toPrecision(15))
const sign=value=>value>0?1:value<0?-1:0
const copyBar=bar=>({...bar,...(bar.segments?{segments:bar.segments.map(segment=>({...segment}))}:{})})
const positive=value=>Number.isFinite(value)&&value>0
const error=key=>{throw new Error(key)}

export function priceChartSettings(value={}){
  const settings={type:'renko',method:'traditional',source:'close',boxSize:1,tickSize:.01,atrLength:14,percentage:1,rangeTicks:10,reversal:3,lines:3,phantom:false,maxBars:100000,...value}
  if(!priceChartTypes.includes(settings.type)||!['traditional','atr','percentage'].includes(settings.method)||!['close','ohlc'].includes(settings.source))error('priceChartInvalidSettings')
  if(![settings.boxSize,settings.tickSize,settings.percentage].every(positive)||settings.percentage>100)error('priceChartInvalidSettings')
  for(const [key,max] of [['atrLength',10000],['rangeTicks',100000000],['reversal',10000],['lines',10000],['maxBars',200000]]){
    if(!Number.isSafeInteger(settings[key])||settings[key]<1||settings[key]>max)error('priceChartInvalidSettings')
  }
  if(typeof settings.phantom!=='boolean')error('priceChartInvalidSettings')
  if(settings.type==='range'){settings.source='ohlc';settings.method='traditional'}
  if(settings.type==='linebreak'){settings.source='close';settings.method='traditional'}
  return settings
}

function sourceBars(input,settings){
  let previous
  const ticks=isTickTimeframe(settings.timeframe)
  if(ticks&&settings.type!=='range')error('tickChartTypeUnavailable')
  return input.map((row,index)=>{
    const closing=row.closeTime??(settings.timeframe?periodEnd(row.time,settings.timeframe):row.time+1)
    const bar={...row,closeTime:closing,closed:row.closed!==false,volume:row.volume??0}
    if(!Number.isFinite(bar.time)||!Number.isFinite(closing)||(ticks?closing<bar.time:closing<=bar.time)||![bar.open,bar.high,bar.low,bar.close].every(positive)||!Number.isFinite(bar.volume)||bar.volume<0||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close))error('priceChartInvalidSource')
    if(ticks&&(!/^\d+$/.test(bar.firstTradeId)||!/^\d+$/.test(bar.lastTradeId)||!Number.isInteger(bar.tradeCount)||bar.tradeCount<1||BigInt(bar.lastTradeId)-BigInt(bar.firstTradeId)+1n!==BigInt(bar.tradeCount)||bar.key!==`tick:${bar.sessionStart}:${bar.firstTradeId}:${settings.timeframe.slice(0,-1)}`))error('priceChartInvalidSource')
    if(previous&&(ticks?bar.time<previous.time||BigInt(previous.lastTradeId)+1n!==BigInt(bar.firstTradeId)||previous.closed===false:bar.time<=previous.time||bar.time<previous.closeTime||previous.closed===false))error('priceChartSourceOrder')
    if(previous&&settings.timeframe&&!ticks&&previous.closeTime!==bar.time){
      let cursor=previous.closeTime
      for(const range of settings.nonTradingRanges??[]){if(range.start>cursor)break;cursor=Math.max(cursor,range.end);if(cursor>=bar.time)break}
      if(cursor<bar.time)error('priceChartSourceGap')
    }
    if(bar.closeOnly&&(settings.source==='ohlc'||settings.method==='atr'))error('priceChartNeedsOhlc')
    if(index<input.length-1&&!bar.closed)error('priceChartSourceOrder')
    previous=bar
    return bar
  })
}

export function priceChartBox(input,options){
  const settings=priceChartSettings(options)
  let value=settings.boxSize
  if(settings.type==='range')return clean(settings.tickSize*settings.rangeTicks)
  if(settings.type==='linebreak')return settings.tickSize
  const closed=input.filter(bar=>bar.closed!==false)
  if(settings.method==='percentage'){
    if(!closed.length)error('priceChartNeedsHistory')
    value=closed.at(-1).close*settings.percentage/100
  }else if(settings.method==='atr'){
    if(closed.length<settings.atrLength)error('priceChartNeedsHistory')
    let prior,atr=0,count=0
    for(const bar of closed){
      if(bar.closeOnly)error('priceChartNeedsOhlc')
      const range=prior===undefined?bar.high-bar.low:Math.max(bar.high-bar.low,Math.abs(bar.high-prior),Math.abs(bar.low-prior))
      if(count<settings.atrLength)atr+=range/settings.atrLength
      else atr+=(range-atr)/settings.atrLength
      prior=bar.close;count++
    }
    value=atr
  }
  if(!Number.isFinite(value)||value<0)error('priceChartInvalidSettings')
  return clean(Math.max(settings.tickSize,Math.round(value/settings.tickSize+1e-10)*settings.tickSize))
}

function state(settings,box){return {settings,box,bars:[],anchor:undefined,lastPrice:undefined,direction:0,pendingVolume:0,shoulder:undefined,waist:undefined,yang:false,counters:new Map(),touched:new Set()}}
function cloneState(before){
  const bars=before.bars.slice()
  if(bars.length)bars[bars.length-1]=copyBar(bars.at(-1))
  return {...before,bars,counters:new Map(before.counters),touched:new Set()}
}
function createBar(ctx,source,open,close,extra={}){
  if(ctx.bars.length>=ctx.settings.maxBars)error('priceChartTooManyBars')
  const identity=source.key?.startsWith('tick:')?source.key:source.time
  const ordinal=ctx.counters.get(identity)??0;ctx.counters.set(identity,ordinal+1)
  const bar={time:source.time,closeTime:source.closeTime,sourceTime:source.time,sourceEnd:source.closeTime,ordinal,
    key:`${ctx.settings.type}:${ctx.settings.source}:${ctx.box}:${ctx.settings.lines}:${ctx.settings.reversal}:${identity}:${ordinal}`,
    open,high:Math.max(open,close),low:Math.min(open,close),close,boxSize:ctx.box,volume:0,closed:false,projection:!source.closed,estimatedVolume:true,...extra}
  ctx.bars.push(bar);ctx.touched.add(ctx.bars.length-1)
  return bar
}
function touch(ctx,source,bar=ctx.bars.at(-1)){
  if(!bar)return
  bar.sourceEnd=source.closeTime;bar.closeTime=source.closeTime
  bar.projection||=!source.closed
  ctx.touched.add(ctx.bars.length-1)
}
function lock(ctx,source,bar=ctx.bars.at(-1)){
  if(!bar)return
  touch(ctx,source,bar);bar.closed=source.closed;bar.projection=!source.closed
}
function pendingVolume(ctx,source,first){
  ctx.pendingVolume+=source.volume
  const count=ctx.bars.length-first
  if(count){const share=ctx.pendingVolume/count;for(let i=first;i<ctx.bars.length;i++)ctx.bars[i].volume+=share;ctx.pendingVolume=0}
}
function spreadVolume(ctx,source){
  const traded=[...ctx.touched].filter(index=>!ctx.bars[index].phantom)
  if(!traded.length){ctx.pendingVolume+=source.volume;return}
  const share=(ctx.pendingVolume+source.volume)/traded.length
  for(const index of traded)ctx.bars[index].volume+=share
  ctx.pendingVolume=0
}
function path(bar){
  // OHLC cannot prove tick order; take the nearer extreme first, low first on ties.
  return Math.abs(bar.open-bar.high)<Math.abs(bar.open-bar.low)?[bar.open,bar.high,bar.low,bar.close]:[bar.open,bar.low,bar.high,bar.close]
}
const above=(value,target,box)=>value>=target-box*1e-10
const below=(value,target,box)=>value<=target+box*1e-10

function renkoPoint(ctx,source,price,gap=false){
  const box=ctx.box
  if(ctx.anchor===undefined){ctx.anchor=clean(Math.floor(price/box+1e-10)*box);ctx.lastPrice=price;return}
  let direction=sign(price-ctx.anchor),distance=Math.abs(price-ctx.anchor)
  if(!direction)return
  const reversal=ctx.direction&&direction!==ctx.direction
  if(distance<box*(reversal?2:1)-box*1e-10){ctx.lastPrice=price;return}
  let open=reversal?clean(ctx.anchor+direction*box):ctx.anchor
  const count=Math.max(0,Math.floor(Math.abs(price-open)/box+1e-10))
  if(count>ctx.settings.maxBars-ctx.bars.length)error('priceChartTooManyBars')
  for(let i=0;i<count;i++){
    const close=clean(open+direction*box)
    createBar(ctx,source,open,close,{closed:source.closed,gapBridge:gap});open=close
  }
  if(count){ctx.anchor=open;ctx.direction=direction}
  ctx.lastPrice=price
}

function renko(ctx,source){
  const first=ctx.bars.length
  if(ctx.settings.source==='close')renkoPoint(ctx,source,source.close)
  else for(const [index,price] of path(source).entries())renkoPoint(ctx,source,price,index===0&&ctx.lastPrice!==undefined&&price!==ctx.lastPrice)
  pendingVolume(ctx,source,first)
}

function rangePoint(ctx,source,price,gap=false){
  const box=ctx.box
  if(!ctx.bars.length){createBar(ctx,source,price,price);ctx.lastPrice=price;return}
  let bar=ctx.bars.at(-1)
  if(gap&&!ctx.settings.phantom&&(price>bar.low+box||price<bar.high-box)){
    lock(ctx,source,bar);bar=createBar(ctx,source,price,price)
  }
  const direction=sign(price-bar.close)
  if(direction){
    let boundary=direction===1?bar.low+box:bar.high-box
    const distance=direction*(price-boundary)
    if(distance>box*1e-10){
      const count=Math.ceil(distance/box-1e-10)
      if(count>ctx.settings.maxBars-ctx.bars.length)error('priceChartTooManyBars')
      for(let i=0;i<count;i++){
        bar.close=clean(boundary);bar.high=Math.max(bar.high,bar.close);bar.low=Math.min(bar.low,bar.close)
        lock(ctx,source,bar)
        if(gap)ctx.touched.delete(ctx.bars.length-1)
        bar=createBar(ctx,source,clean(boundary),clean(boundary),{phantom:gap})
        boundary+=direction*box
      }
    }
  }
  bar.close=price;bar.high=Math.max(bar.high,price);bar.low=Math.min(bar.low,price);bar.phantom=false;touch(ctx,source,bar)
  ctx.lastPrice=price
}
function range(ctx,source){
  for(const [index,price] of path(source).entries())rangePoint(ctx,source,price,index===0&&ctx.lastPrice!==undefined&&price!==ctx.lastPrice)
  spreadVolume(ctx,source)
}

function linebreak(ctx,source){
  const price=source.close,first=ctx.bars.length,last=ctx.bars.at(-1)
  if(ctx.anchor===undefined)ctx.anchor=price
  else if(!last){if(price!==ctx.anchor)createBar(ctx,source,ctx.anchor,price,{closed:source.closed})}
  else{
    const prior=ctx.bars.slice(-ctx.settings.lines),high=Math.max(...prior.map(bar=>bar.high)),low=Math.min(...prior.map(bar=>bar.low))
    const direction=price>high?1:price<low?-1:0
    if(direction)createBar(ctx,source,sign(last.close-last.open)===direction?last.close:last.open,price,{closed:source.closed})
  }
  pendingVolume(ctx,source,first)
}

function kagiExtend(ctx,source,bar,price){
  const previous=bar.close,threshold=ctx.direction===1?ctx.shoulder:ctx.waist
  const change=threshold!==undefined&&(ctx.direction===1?!ctx.yang&&price>threshold:ctx.yang&&price<threshold)
  if(change){
    const segment=bar.segments.at(-1)
    if((threshold-previous)*ctx.direction>0)segment.to=threshold
    else segment.to=previous
    ctx.yang=!ctx.yang
    bar.segments.push({from:(threshold-previous)*ctx.direction>0?threshold:previous,to:price,yang:ctx.yang})
  }else bar.segments.at(-1).to=price
  bar.close=price;bar.high=Math.max(bar.high,price);bar.low=Math.min(bar.low,price);bar.yang=ctx.yang;touch(ctx,source,bar)
}
function kagiPoint(ctx,source,price){
  if(ctx.anchor===undefined){ctx.anchor=price;return}
  let bar=ctx.bars.at(-1)
  if(!bar){
    if(price===ctx.anchor)return
    ctx.direction=sign(price-ctx.anchor);ctx.yang=ctx.direction===1
    createBar(ctx,source,ctx.anchor,price,{yang:ctx.yang,segments:[{from:ctx.anchor,to:price,yang:ctx.yang}]});return
  }
  const movement=(price-bar.close)*ctx.direction
  if(movement>0)kagiExtend(ctx,source,bar,price)
  else if(-movement>=ctx.box-ctx.box*1e-10){
    if(ctx.direction===1)ctx.shoulder=bar.close;else ctx.waist=bar.close
    lock(ctx,source,bar);ctx.direction=-ctx.direction
    bar=createBar(ctx,source,bar.close,bar.close,{yang:ctx.yang,segments:[{from:bar.close,to:bar.close,yang:ctx.yang}]})
    kagiExtend(ctx,source,bar,price)
  }else touch(ctx,source,bar)
}
function kagi(ctx,source){
  for(const price of ctx.settings.source==='close'?[source.close]:path(source))kagiPoint(ctx,source,price)
  spreadVolume(ctx,source)
}

function pnfPoint(ctx,source,price){
  const box=ctx.box
  if(ctx.anchor===undefined){ctx.anchor=Math.floor(price/box+1e-10);return false}
  const bar=ctx.bars.at(-1)
  if(!bar){
    const direction=sign(price-ctx.anchor*box),level=direction===1?Math.floor(price/box+1e-10):Math.ceil(price/box-1e-10)
    if(direction&&direction*(level-ctx.anchor)>=1){ctx.direction=direction;createBar(ctx,source,clean(ctx.anchor*box),clean(level*box),{boxes:Math.abs(level-ctx.anchor)+1});return true}
    return false
  }
  const current=Math.round(bar.close/box),level=ctx.direction===1?Math.floor(price/box+1e-10):Math.ceil(price/box-1e-10)
  if((level-current)*ctx.direction>=1){bar.close=clean(level*box);bar.high=Math.max(bar.high,bar.close);bar.low=Math.min(bar.low,bar.close);bar.boxes=Math.round(Math.abs(bar.close-bar.open)/box)+1;touch(ctx,source,bar);return true}
  const reverse=ctx.direction===1?Math.ceil(price/box-1e-10):Math.floor(price/box+1e-10)
  if((current-reverse)*ctx.direction>=ctx.settings.reversal){
    lock(ctx,source,bar);ctx.direction=-ctx.direction
    createBar(ctx,source,clean((current+ctx.direction)*box),clean(reverse*box),{boxes:Math.abs(reverse-current)});return true
  }
  touch(ctx,source,bar);return false
}
function pnf(ctx,source){
  if(ctx.settings.source==='close')pnfPoint(ctx,source,source.close)
  else{
    if(ctx.anchor===undefined)pnfPoint(ctx,source,source.open)
    // High/low P&F extends its existing column before considering a reversal.
    const first=ctx.direction===-1?source.low:source.high,other=ctx.direction===-1?source.high:source.low
    if(!pnfPoint(ctx,source,first))pnfPoint(ctx,source,other)
  }
  spreadVolume(ctx,source)
}

const builders={renko,range,linebreak,kagi,pnf}
function consume(ctx,source){ctx.touched=new Set();builders[ctx.settings.type](ctx,source)}
function result(ctx,source){
  return {type:ctx.settings.type,bars:ctx.bars,boxSize:ctx.box,sourceCount:source.length,pendingVolume:ctx.pendingVolume,
    estimatedVolume:true,estimatedPath:ctx.settings.source==='ohlc'&&!source.every(bar=>bar.tradeCount===1),repaints:ctx.settings.method!=='traditional'&&!['range','linebreak'].includes(ctx.settings.type)}
}
function derive(source,settings,box){
  const ctx=state(settings,box);let beforeLast=cloneState(ctx)
  for(let i=0;i<source.length;i++){if(i===source.length-1)beforeLast=cloneState(ctx);consume(ctx,source[i])}
  return {ctx,beforeLast,result:result(ctx,source)}
}
export function buildPriceChart(input,options){
  const settings=priceChartSettings(options),source=sourceBars(input,settings)
  if(!source.length)return result(state(settings,settings.tickSize),source)
  return derive(source,settings,priceChartBox(source,settings)).result
}

/** Replacing the forming source bar rolls back its projections and cumulative volume.
 * Only a box-size change rebuilds history; unchanged-size updates reuse its prefix. */
export class PriceChartSeries{
  constructor(options){this.settings=priceChartSettings(options);this.raw=[];this.current=undefined;this.beforeLast=undefined;this.value=buildPriceChart([],this.settings)}
  replace(input){
    try{
      const source=sourceBars(input,this.settings)
      if(!source.length){this.raw=[];this.current=undefined;this.beforeLast=undefined;this.pendingRaw=undefined;this.error=undefined;return this.value=buildPriceChart([],this.settings)}
      const next=derive(source,this.settings,priceChartBox(source,this.settings))
      this.raw=source;this.current=next.ctx;this.beforeLast=next.beforeLast;this.pendingRaw=undefined;this.error=undefined;return this.value=next.result
    }catch(cause){this.pendingRaw=input.map(bar=>({...bar}));this.error=cause.message;throw cause}
  }
  configure(options){const settings=priceChartSettings({...this.settings,...options}),previous=this.settings;this.settings=settings;try{return this.replace(this.pendingRaw??this.raw)}catch(cause){this.settings=previous;throw cause}}
  update(bar){
    const input=this.pendingRaw??this.raw,previous=input.at(-1)
    if(previous&&bar.time<previous.time)error('priceChartSourceOrder')
    const same=isTickTimeframe(this.settings.timeframe)?previous?.key===bar.key:previous?.time===bar.time,raw=same?[...input.slice(0,-1),bar]:[...input,bar]
    if(this.pendingRaw)return this.replace(raw)
    let source
    try{source=sourceBars(raw,this.settings)}catch(cause){this.pendingRaw=raw;this.error=cause.message;throw cause}
    if(!this.current)return this.replace(source)
    const box=priceChartBox(source,this.settings)
    if(box!==this.current.box)return this.replace(source)
    const nextBefore=same?this.beforeLast:cloneState(this.current),ctx=cloneState(nextBefore)
    try{consume(ctx,source.at(-1))}catch(cause){this.pendingRaw=source;this.error=cause.message;throw cause}
    this.raw=source;this.beforeLast=nextBefore;this.current=ctx;return this.value=result(ctx,source)
  }
}
