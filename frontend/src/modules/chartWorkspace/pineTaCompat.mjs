// Pine's EMA starts at the first non-na sample. Keep one committed value per
// bar so several realtime executions never compound the same bar repeatedly.
// Reference: https://www.tradingview.com/pine-script-reference/v6/#fun_ta.ema
import {PINE_TA_SIGNATURES} from './pineTaSignatures.mjs'
const installed = Symbol.for('opentrading.pine.ta.v2')
const parameterNames=new WeakMap()
const missing = value => value == null || Number.isNaN(Number(value))
const scalar = (context, value) => context.get(typeof value === 'function' ? value() : value, 0)
function namedArgument(context,item){
  const value=item&&typeof item==='object'?scalar(context,item):item
  return value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype?value:null
}
function argumentsFor(context,args,method){
  const input=[...args],callId=typeof input.at(-1)==='string'?input.pop():undefined
  const bags=input.map(item=>namedArgument(context,item))
  for(const signature of PINE_TA_SIGNATURES[method]){
    const values=new Map();let position=0,valid=true
    for(let i=0;i<input.length;i++){
      const bag=bags[i]
      if(bag){
        for(const [name,value] of Object.entries(bag)){
          if(!signature.some(field=>field.name===name)||values.has(name)){valid=false;break}
          values.set(name,value)
        }
      }else{
        const name=signature[position++]?.name
        if(!name||values.has(name)){valid=false;break}
        values.set(name,input[i])
      }
      if(!valid)break
    }
    if(!valid||signature.some(field=>!field.optional&&!values.has(field.name)))continue
    return [...signature.map(field=>{
      const value=values.get(field.name)
      // Keyword values and TA expressions nested inside a ternary can arrive
      // as scalars. Preserve their history just like compiler parameter Series.
      return value!==undefined?context.pine.ta.param(value,undefined,'opentrading:ta-param:'+method+':'+callId+':'+field.name):value
    }),callId]
  }
  throw Error(method+': invalid, missing or duplicate arguments')
}

function period(context, value, name) {
  const length = Number(scalar(context, value))
  if (!Number.isInteger(length) || length < 1) throw Error(`${name}: length must be a positive integer`)
  return length
}
function state(context, key, initial=NaN) {
  context.taState ??= {}
  const identity = 'opentrading:ta:' + key
  let value = context.taState[identity]
  if (!value || context.idx < value.lastIdx) value = context.taState[identity] = { lastIdx: -1, previous: initial, current: initial }
  if (context.idx > value.lastIdx) { value.previous = value.current; value.lastIdx = context.idx }
  return value
}
function ema(context, key, value, length) {
  const item = state(context, key)
  item.current = missing(value) ? item.previous : missing(item.previous) ? Number(value) : Number(value) * (2 / (length + 1)) + item.previous * (1 - 2 / (length + 1))
  return item.current
}

export function installPineTaCompat(context) {
  const ta = context.pine.ta
  if (ta[installed]) return
  const names=new Set();parameterNames.set(context,names)
  const Series=context.data.close.constructor
  if(typeof Series.prototype.get!=='function')throw Error('Pine TA parameter Series changed')
  // Upstream keeps primitive TA parameters in legacy arrays, which are absent
  // from its rollback snapshot. Store real Series and replace the same slot on
  // every execution of a bar, including a call first reached on a live tick.
  ta.param=(source,index,name)=>{
    if(typeof source==='function')source=source()
    if(source instanceof Series)return index?new Series(source.data,source.offset+index):source
    if(Array.isArray(source))return new Series(source,index||0)
    names.add(name)
    let series=context.params[name]
    if(!(series instanceof Series))series=context.params[name]=new Series(Array.isArray(series)?series:[])
    const history=state(context,'param:'+name,0),length=history.previous+1
    series.data.length=length;series.data[length-1]=source;history.current=length
    return index?new Series(series.data,index):series
  }
  const originalMacd=ta.macd
  ta.macd=(...args)=>originalMacd(...argumentsFor(context,args,'ta.macd'))
  ta.ema = (...args) => {
    const [source,length,callId]=argumentsFor(context,args,'ta.ema')
    const n = period(context, length, 'ta.ema')
    return context.precision(ema(context, 'ema:' + (callId ?? n), scalar(context, source), n))
  }
  // MACD already calls the public ta.ema, including its independent signal EMA.
  // KC/KCW and TSI have separate upstream SMA-seeded implementations, so compose
  // their documented EMA equations here with unrounded intermediate values.
  function channels(source, length, multiplier, useTrueRange, callId, name) {
    if (typeof useTrueRange === 'string') { callId = useTrueRange; useTrueRange = true }
    const n = period(context, length, name), mult = Number(scalar(context, multiplier))
    const useRange = useTrueRange === undefined || Boolean(scalar(context, useTrueRange))
    const key = name + ':' + (callId ?? `${n}:${mult}:${useRange}`)
    const high = context.get(context.data.high, 0), low = context.get(context.data.low, 0), previous = context.get(context.data.close, 1)
    const span = useRange ? missing(previous) ? NaN : Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous)) : high - low
    const basis = ema(context, key + ':basis', scalar(context, source), n), range = ema(context, key + ':range', span, n)
    return [basis, basis + range * mult, basis - range * mult]
  }
  ta.kc = (...args) => [channels(...argumentsFor(context,args,'ta.kc'), 'ta.kc').map(value => context.precision(value))]
  ta.kcw = (...args) => {
    const [source,length,multiplier,useTrueRange,callId]=argumentsFor(context,args,'ta.kcw')
    const [basis, upper, lower] = channels(source, length, multiplier, useTrueRange, callId, 'ta.kcw')
    return context.precision((upper - lower) / basis)
  }
  ta.tsi = (...args) => {
    const [source,shortLength,longLength,callId]=argumentsFor(context,args,'ta.tsi')
    const short = period(context, shortLength, 'ta.tsi'), long = period(context, longLength, 'ta.tsi')
    const key = 'tsi:' + (callId ?? `${short}:${long}`), value = scalar(context, source), previous = state(context, key + ':source')
    previous.current = missing(value) ? NaN : Number(value)
    const change = previous.current - previous.previous
    const first = ema(context, key + ':change:long', change, long), firstAbs = ema(context, key + ':abs:long', Math.abs(change), long)
    const second = ema(context, key + ':change:short', first, short), secondAbs = ema(context, key + ':abs:short', firstAbs, short)
    return context.precision(secondAbs === 0 ? 0 : second / secondAbs)
  }
  installOverloads(context)
  const custom=new Set(['ema','macd','kc','kcw','tsi','alma','variance','stdev','vwap','tr','highest','highestbars','lowest','lowestbars','rci','pivot_point_levels'])
  for(const method of Object.keys(PINE_TA_SIGNATURES)){
    const name=method.slice(3),original=ta[name]
    if(custom.has(name))continue
    if(typeof original!=='function')throw Error('Pine TA runtime changed: '+method)
    ta[name]=new Proxy(original,{apply(target,receiver,args){
      return Reflect.apply(target,receiver,argumentsFor(context,args,method))
    }})
  }
  Object.defineProperty(ta, installed, { value: true })
}

// A TA call can run on one tick and be skipped on the next. Restore tentative
// states too, so a discarded call never becomes history when a new bar starts.
export function capturePineTaState(context){
  return new Map([context,...(context.lctx?.values()??[])].map(holder=>[holder,{
    state:holder.taState?structuredClone(holder.taState):undefined,
    params:new Set(Object.keys(holder.params??{})),
  }]))
}
export function restorePineTaState(context,snapshot){
  if(!snapshot)return
  for(const holder of [context,...(context.lctx?.values()??[])]){
    const saved=snapshot.get(holder)
    if(saved?.state)holder.taState=structuredClone(saved.state)
    else delete holder.taState
    for(const name of parameterNames.get(holder)??[])if(!saved?.params.has(name))delete holder.params[name]
  }
}

function installOverloads(context){
  const ta=context.pine.ta
  const rciLengths=new Map()
  ta.rci=(...args)=>{
    const [source,length,callId]=argumentsFor(context,args,'ta.rci'),n=period(context,length,'ta.rci')
    const key=callId??n,previous=rciLengths.get(key)
    if(previous!==undefined&&previous!==n)throw Error('ta.rci: length must be a simple integer')
    rciLengths.set(key,n)
    if(n<2||context.idx<n-1)return NaN
    const samples=[]
    for(let i=0;i<n;i++){
      const value=context.get(source,i)
      if(missing(value))return NaN
      samples.push({value:Number(value),time:n-1-i})
    }
    samples.sort((a,b)=>a.value-b.value)
    const center=(n-1)/2;let covariance=0,variance=0
    for(let start=0;start<n;){
      let end=start+1;while(end<n&&samples[end].value===samples[start].value)end++
      const rank=(start+end-1)/2-center
      for(let i=start;i<end;i++){covariance+=rank*(samples[i].time-center);variance+=rank*rank}
      start=end
    }
    return context.precision(variance===0?NaN:Math.max(-100,Math.min(100,100*covariance/Math.sqrt(variance*n*(n*n-1)/12))))
  }
  ta.pivot_point_levels=(...args)=>{
    const [type,anchor,developing,callId]=argumentsFor(context,args,'ta.pivot_point_levels'),method=scalar(context,type),dynamic=developing!==undefined&&Boolean(scalar(context,developing))
    if(!['Traditional','Fibonacci','Woodie','Classic','DM','Camarilla'].includes(method))throw Error('ta.pivot_point_levels: invalid pivot type')
    if(method==='Woodie'&&dynamic)throw Error('ta.pivot_point_levels: Woodie does not support developing=true')
    const item=state(context,'pivot_point_levels:'+(callId??'default'),{period:null,through:-1,levels:Array(11).fill(NaN)})
    const before=item.previous
    let period=before.period?{...before.period}:null,levels=before.levels
    const sample=index=>({open:context.get(context.data.open,index),high:context.get(context.data.high,index),low:context.get(context.data.low,index),close:context.get(context.data.close,index)})
    const accumulate=(previous,bar)=>previous?{open:previous.open,high:Math.max(previous.high,bar.high),low:Math.min(previous.low,bar.low),close:bar.close}:{...bar}
    // A function first reached after bar zero still has the chart's actual
    // OHLC history. Only the currently observed anchor can reset its window.
    for(let index=before.through+1;index<context.idx;index++)period=accumulate(period,sample(context.idx-index))
    const bar=sample(0)
    if(Boolean(scalar(context,anchor))){levels=pivotLevels(method,period,bar.open);period=null}
    period=accumulate(period,bar)
    item.current={period,through:context.idx,levels}
    const result=(dynamic?pivotLevels(method,period,period.open):levels).map(value=>context.precision(value))
    return context.pine.array.from(...result)
  }
  for(const name of ['highest','highestbars','lowest','lowestbars']){
    const original=ta[name]
    ta[name]=(...args)=>{
      const values=argumentsFor(context,args,'ta.'+name)
      if(values.length===2)values.unshift(context.data[name.startsWith('highest')?'high':'low'])
      return original(...values)
    }
  }
  ta.alma=(...args)=>{
    const [source,length,offset,sigma,floor]=argumentsFor(context,args,'ta.alma'),n=period(context,length,'ta.alma')
    let center=Number(scalar(context,offset))*(n-1)
    if(floor!==undefined&&scalar(context,floor))center=Math.floor(center)
    const width=n/Number(scalar(context,sigma));let total=0,weighted=0
    if(context.idx<n-1)return NaN
    for(let i=0;i<n;i++){
      const sample=context.get(source,n-1-i),weight=Math.exp(-((i-center)**2)/(2*width**2))
      if(missing(sample))return NaN
      total+=weight;weighted+=Number(sample)*weight
    }
    return context.precision(weighted/total)
  }
  const variance=(source,length,biased,name,callId)=>{
    const n=period(context,length,name),item=state(context,name+':'+callId,{window:[],length:n,idx:-1})
    let window=[]
    if(item.previous.idx!==context.idx-1||item.previous.length<n){
      for(let i=0;i<=context.idx&&window.length<n;i++){const value=context.get(source,i);if(!missing(value))window.push(Number(value))}
    }else{
      window=[...item.previous.window];const value=scalar(context,source)
      if(!missing(value))window.unshift(Number(value))
      window.length=Math.min(window.length,n)
    }
    item.current={window,length:n,idx:context.idx}
    let count=0,mean=0,m2=0
    for(const value of window){const delta=value-mean;mean+=delta/++count;m2+=delta*(value-mean)}
    return count<n?NaN:m2/(biased===undefined||scalar(context,biased)?n:n-1)
  }
  for(const name of ['variance','stdev'])ta[name]=(...args)=>{
    const [source,length,biased,callId]=argumentsFor(context,args,'ta.'+name),value=variance(source,length,biased,'ta.'+name,callId)
    return context.precision(name==='stdev'?Math.sqrt(Math.max(0,value)):value)
  }
  ta.tr=(...args)=>{
    const input=[...args];if(typeof input.at(-1)==='string')input.pop()
    const [handleNa]=input.length?argumentsFor(context,args,'ta.tr'):[false]
    const high=context.get(context.data.high,0),low=context.get(context.data.low,0),close=context.get(context.data.close,1)
    return context.precision(missing(close)?scalar(context,handleNa)?high-low:NaN:Math.max(high-low,Math.abs(high-close),Math.abs(low-close)))
  }
  let dateFormat,formatTimezone
  ta.vwap=(...args)=>{
    const raw=[...args];if(typeof raw.at(-1)==='string')raw.pop()
    const values=raw.length?argumentsFor(context,args,'ta.vwap'):[context.data.hlc3,undefined]
    const callId=values.at(-1),[source,anchor,multiplier]=values.slice(0,-1),anchored=values.length>2,bands=values.length>3
    const item=state(context,'vwap:'+(callId??'builtin'),{started:false,weight:0,mean:0,m2:0,session:null})
    let current={...item.previous}
    const time=context.get(context.data.openTime,0),timezone=context.pine.syminfo.timezone||'UTC'
    if(!anchored&&formatTimezone!==timezone){dateFormat=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});formatTimezone=timezone}
    const session=anchored?null:dateFormat.format(new Date(time))
    const reset=anchored?Boolean(scalar(context,anchor)):current.session!==session
    if(reset)current={started:true,weight:0,mean:0,m2:0,session}
    if(current.started){
      const price=scalar(context,source),volume=context.get(context.data.volume,0)
      if(!missing(price)&&!missing(volume)&&volume>0){
        const weight=current.weight+volume,delta=Number(price)-current.mean
        const mean=current.mean+delta*volume/weight
        current.m2+=volume*delta*(Number(price)-mean);current.mean=mean;current.weight=weight
      }
    }
    item.current=current
    const basis=current.started&&current.weight>0?current.mean:NaN
    if(!bands)return context.precision(basis)
    const spread=Math.sqrt(Math.max(0,current.m2/current.weight))*Number(scalar(context,multiplier))
    return [[basis,basis+spread,basis-spread].map(value=>context.precision(value))]
  }
}

// Public formulas, including the distinct Traditional and Classic outer levels.
// https://www.tradingview.com/support/solutions/43000521824-pivot-points-standard/
function pivotLevels(type,bar,currentOpen){
  const out=Array(11).fill(NaN)
  if(!bar||[bar.open,bar.high,bar.low,bar.close,currentOpen].some(value=>!Number.isFinite(value)))return out
  const {open:o,high:h,low:l,close:c}=bar,span=h-l
  let p=(h+l+c)/3
  if(type==='DM'){
    const x=c===o?h+l+2*c:c>o?2*h+l+c:h+2*l+c
    out[0]=x/4;out[1]=x/2-l;out[2]=x/2-h;return out
  }
  if(type==='Woodie')p=(h+l+2*currentOpen)/4
  out[0]=p
  const pair=(level,upper,lower)=>{out[level*2-1]=upper;out[level*2]=lower}
  if(type==='Fibonacci'){
    for(const [index,ratio] of [.382,.618,1].entries())pair(index+1,p+ratio*span,p-ratio*span)
  }else if(type==='Camarilla'){
    for(const [index,divisor] of [12,6,4,2].entries())pair(index+1,c+1.1*span/divisor,c-1.1*span/divisor)
    const r5=l===0?NaN:h/l*c;pair(5,r5,2*c-r5)
  }else{
    pair(1,2*p-l,2*p-h);pair(2,p+span,p-span)
    if(type==='Classic'){pair(3,p+2*span,p-2*span);pair(4,p+3*span,p-3*span)}
    else if(type==='Woodie'){const r3=h+2*(p-l),s3=l-2*(h-p);pair(3,r3,s3);pair(4,r3+span,s3-span)}
    else for(let level=3;level<=5;level++)pair(level,(level-1)*p+h-(level-1)*l,(level-1)*p-((level-1)*h-l))
  }
  return out
}
