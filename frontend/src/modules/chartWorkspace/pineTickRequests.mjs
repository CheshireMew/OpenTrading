import {PineTS} from 'pinets'
import {backendTimeframe,velaTimeframe,isTickTimeframe,periodDuration} from './intervals.mjs'
import {pineRequestArguments,pineRawRequestArguments} from './pineCurrencyCompat.mjs'
import {runPineOrderedTicks} from './pineTickRuntime.mjs'
import {chartSeriesBars,chartSeriesForStyle} from './chartSeriesContext.mjs'

const base=symbol=>{
  const text=String(symbol??'').split(';')[0].replace(/^(?:opentrading|heimdall|replay\d*):/i,'').toUpperCase(),parts=text.split(':')
  return parts.length===3&&['SPOT','USDM'].includes(parts[1])?parts[0]+':'+parts[2]+(parts[1]==='USDM'?'.P':''):text
}
const canonical=symbol=>String(symbol??'').replace(/;standard$/,'')
const count=tf=>Number(String(tf).slice(0,-1))
const tickIds=bar=>/^\d+$/.test(bar?.firstTradeId)&&/^\d+$/.test(bar?.lastTradeId)
const tapeKinds=new WeakMap()
function tickRows(rows){
  const last=rows.at(-1)?.lastTradeId,known=tapeKinds.get(rows)
  if(known?.length===rows.length&&known.last===last)return known.ticks
  const ticks=rows.every(tickIds);tapeKinds.set(rows,{length:rows.length,last,ticks});return ticks
}
const open=bar=>bar.openTime??bar.time
const end=bar=>bar.closeTime??open(bar)
const upper=(rows,value,of)=>{let low=0,high=rows.length;while(low<high){const middle=(low+high)>>>1;if(of(rows[middle])<=value)low=middle+1;else high=middle}return low}
const lowerBound=(rows,value,of)=>{let low=0,high=rows.length;while(low<high){const middle=(low+high)>>>1;if(of(rows[middle])<value)low=middle+1;else high=middle}return low}
const resolve=value=>Array.isArray(value)?value.map(resolve):value?.data&&typeof value.get==='function'?resolve(value.get(0)):value&&typeof value==='object'&&'__value' in value?resolve(value.__value):value
const tuple=value=>Array.isArray(value)?[value]:value
const missing=value=>tuple(Array.isArray(value)?value.map(()=>NaN):NaN)
async function conversion(context,from,to){
  const native=String(from??'').toUpperCase(),currency=String(to??'').toUpperCase()
  const rate=currency&&currency!=='NONE'&&native&&currency!==native?await context.pine.request.currency_rate(native,currency):1
  const convert=value=>Array.isArray(value)?value.map(convert):typeof value==='number'?value*rate:value
  return convert
}
function array(context,values){const result=context.pine.array.new();for(const value of values)result.array.push(value);return result}
function arrays(context,values,shape){
  const columns=Array.isArray(shape)?shape.length:Array.isArray(values[0])?values[0].length:0
  return columns?[Array.from({length:columns},(_,index)=>array(context,values.map(value=>Array.isArray(value)?value[index]:NaN)))]:array(context,values)
}
function copied(value,seen=new Map(),budget){
  if(value==null||typeof value!=='object')return value
  if(seen.has(value))return seen.get(value)
  const fields=value._definition&&value._udt?Object.keys(value._definition):undefined
  if(budget){budget.items+=Array.isArray(value)?value.length:value instanceof Map?value.size*2:Array.isArray(value.array)?value.array.length:fields?.length??0;if(budget.items>5000000)throw Error('Pine 请求返回的集合历史过大，请限制 calc_bars_count 或返回计算结果')}
  if(Array.isArray(value)){const result=[];seen.set(value,result);for(const item of value)result.push(copied(item,seen,budget));return result}
  if(value instanceof Map){const result=new Map();seen.set(value,result);for(const [key,item] of value)result.set(copied(key,seen,budget),copied(item,seen,budget));return result}
  if(Array.isArray(value.array)&&typeof value.copy==='function'){const result=value.copy();seen.set(value,result);result.array.length=0;for(const item of value.array)result.array.push(copied(item,seen,budget));return result}
  if((Array.isArray(value.matrix)||value.map instanceof Map||fields)&&typeof value.copy==='function'){
    const result=value.copy();seen.set(value,result)
    if(fields)for(const field of fields)result[field]=copied(value[field],seen,budget)
    else if(value.map instanceof Map)result.map=copied(value.map,seen,budget)
    else result.matrix=copied(value.matrix,seen,budget)
    return result
  }
  if(['price','time','index'].every(key=>Object.hasOwn(value,key))){const result={...value};seen.set(value,result);return result}
  return value
}

/** Select by venue IDs within one tape and by actual timestamps across tapes. */
export function pineTickRequestIndices(main,rows,{sameSymbol=false,lower=false,lookahead=false,realtime=false,gaps=false}={}){
  if(!rows.length)return []
  const ids=sameSymbol&&tickIds(main)&&tickRows(rows)
  if(lower){
    const start=ids?BigInt(main.firstTradeId):open(main),finish=ids?BigInt(main.lastTradeId):end(main)
    const from=lowerBound(rows,start,bar=>ids?BigInt(bar.firstTradeId):open(bar))
    const result=[]
    for(let index=Math.max(0,from);index<rows.length;index++){
      const row=rows[index],left=ids?BigInt(row.firstTradeId):open(row),right=ids?BigInt(row.lastTradeId):end(row)
      if(ids?left>finish:left>finish||left===finish&&finish>start)break
      if(left>=start&&(ids?right<=finish:right<=finish&&(finish>start?left<finish:left===start))&&(realtime||row.closed!==false))result.push(index)
    }
    return result
  }
  const finish=ids?BigInt(main.lastTradeId):end(main),start=ids?BigInt(main.firstTradeId):open(main)
  if(lookahead||realtime&&!gaps){
    const index=upper(rows,start,bar=>ids?BigInt(bar.firstTradeId):open(bar))-1
    if(index>=0){const row=rows[index];if(ids?BigInt(row.lastTradeId)>=start:end(row)>=start)return [index]}
  }
  const index=upper(rows,finish,bar=>ids?BigInt(bar.lastTradeId):end(bar))-1
  for(let cursor=index;cursor>=0;cursor--)if(rows[cursor].closed!==false)return [cursor]
  return []
}

export function installPineTickRequests(context,clock=Date.now){
  const computations=new Map(),datasets=new Map(),prefixes=new Map()
  const fetchRows=async(symbol,tf,range)=>{
    if(context.source?.__opentradingSeries)return context.source.__opentradingSeries(symbol,tf,range)
    return context.source.getMarketData(symbol,tf,range.limit,range.from,range.to,range)
  }
  const dataKey=()=>`${context.dataVersion??0}:${context.marketData.length}:${context.marketData.at(-1)?.lastTradeId??end(context.marketData.at(-1))}`
  async function dataset(symbol,tf,limit,lower,requested){
    const key=JSON.stringify([base(symbol),tf,requested??null,lower]),version=dataKey(),known=datasets.get(key)
    if(known?.version===version)return known.bars
    const latest=context.marketData.at(-1),same=base(symbol)===base(context.tickerId),ticks=isTickTimeframe(tf),primaryTicks=isTickTimeframe(velaTimeframe(context.timeframe))
    const range={limit}
    const live=latest.closed===false||context.__opentradingTickLiveFrom!=null&&context.marketData.length-1>=context.__opentradingTickLiveFrom
    // All prices needed for a same-tape developing higher candle are already
    // in the primary stream. Keep its REST history and extend it below by ID.
    if(known?.bars.length&&live&&same&&ticks&&primaryTicks&&count(tf)>count(velaTimeframe(context.timeframe))){known.version=version;return known.bars}
    if(ticks){
      range.boundary=lower?(live?'asof':'closed'):'containing'
      if(same&&tickIds(latest))range.through=latest.lastTradeId
      else range.to=end(latest)-(primaryTicks?0:1)
      if(known?.bars.length)range.since=known.bars.at(-1).firstTradeId
    }else{
      range.to=end(latest)
      if(known?.bars.length){
        const previous=open(known.bars.at(-1)),to=end(latest)
        const distance=tf.endsWith('M')?((new Date(to).getUTCFullYear()-new Date(previous).getUTCFullYear())*12+new Date(to).getUTCMonth()-new Date(previous).getUTCMonth())/count(backendTimeframe(tf)):(to-previous)/periodDuration(tf)
        range.limit=Math.min(limit,Math.max(2,Math.ceil(distance)+2))
      }
    }
    const page=(await fetchRows(base(symbol),tf,range)).map(bar=>({...bar,time:bar.time??bar.openTime,openTime:open(bar)}))
    let bars=page
    if(known?.bars.length&&page.length){
      const old=known.bars.at(-1)
      if(ticks&&BigInt(page[0].firstTradeId)>BigInt(old.lastTradeId)+1n)throw Error('新增逐笔请求数据超过历史上限，无法跳过缺失的成交')
      bars=[...new Map([...known.bars,...page].map(bar=>[bar.key??open(bar),bar])).values()].sort((a,b)=>ticks?(BigInt(a.firstTradeId)<BigInt(b.firstTradeId)?-1:1):open(a)-open(b)).slice(-limit)
    }else if(known?.bars.length&&!page.length)bars=known.bars
    datasets.set(key,{version,bars});return bars
  }
  async function asofHigher(rows,symbol,tf,main,limit){
    let group=rows[upper(rows,BigInt(main.firstTradeId),bar=>BigInt(bar.firstTradeId))-1]
    if(!group||group.sessionStart!==main.sessionStart||BigInt(group.firstTradeId)+BigInt(count(tf))<=BigInt(main.firstTradeId)){
      const reference=rows.findLast(row=>row.sessionStart===main.sessionStart)
      if(reference){
        const first=BigInt(reference.firstTradeId)+(BigInt(main.firstTradeId)-BigInt(reference.firstTradeId))/BigInt(count(tf))*BigInt(count(tf))
        group={...reference,key:`tick:${main.sessionStart}:${first}:${count(tf)}`,firstTradeId:String(first),lastTradeId:main.lastTradeId,closed:false}
      }else{
        const fresh=await fetchRows(base(symbol),tf,{limit:2,through:main.lastTradeId,boundary:'asof'})
        group=fresh.findLast(row=>row.sessionStart===main.sessionStart&&BigInt(row.firstTradeId)<=BigInt(main.firstTradeId))
      }
    }
    if(!group)return []
    let raw=context.marketData
    if([raw[0]?.rawOpen,raw[0]?.rawHigh,raw[0]?.rawLow,raw[0]?.rawClose].every(Number.isFinite)){
      const version=dataKey(),key='@raw-local'
      if(datasets.get(key)?.version!==version)datasets.set(key,{version,bars:raw.map(bar=>({...bar,open:bar.rawOpen,high:bar.rawHigh,low:bar.rawLow,close:bar.rawClose}))})
      raw=datasets.get(key).bars
    }
    else if(!['','standard'].includes(String(context.tickerId).split(';')[1]??'')){
      const version=dataKey(),key='@raw-primary'
      if(datasets.get(key)?.version!==version){const bars=await fetchRows(base(context.tickerId),velaTimeframe(context.timeframe),{limit:context.marketData.length,through:context.marketData.at(-1).lastTradeId,boundary:'asof',cached:true});datasets.set(key,{version,bars})}
      raw=datasets.get(key).bars
    }
    const pieces=raw.slice(lowerBound(raw,BigInt(group.firstTradeId),row=>BigInt(row.firstTradeId)),upper(raw,BigInt(main.lastTradeId),row=>BigInt(row.lastTradeId)))
    if(!pieces.length)return []
    let current
    if(pieces[0].firstTradeId!==group.firstTradeId){
      const through=String(BigInt(pieces[0].firstTradeId)-1n),key=`${base(symbol)}|${tf}|${through}`
      if(!prefixes.has(key))prefixes.set(key,await fetchRows(base(symbol),tf,{limit:2,through,boundary:'asof'}))
      const prefix=prefixes.get(key).at(-1)
      if(!prefix||prefix.firstTradeId!==group.firstTradeId)return []
      current={...prefix}
    }
    for(const piece of pieces){
      if(!current)current={...piece,key:group.key}
      else{
        if(BigInt(current.lastTradeId)+1n!==BigInt(piece.firstTradeId))throw Error('逐笔高周期计算缺少实际成交')
        current={...current,high:Math.max(current.high,piece.high),low:Math.min(current.low,piece.low),close:piece.close,volume:current.volume+piece.volume,buyVolume:current.buyVolume+piece.buyVolume,sellVolume:current.sellVolume+piece.sellVolume,lastTradeId:piece.lastTradeId,closeTime:piece.closeTime,tradeCount:current.tradeCount+piece.tradeCount}
      }
    }
    current.key=group.key;current.closed=current.tradeCount===count(tf)||group.closed&&current.lastTradeId===group.lastTradeId&&clock()>=group.sessionEnd
    Object.assign(current,{rawOpen:current.open,rawHigh:current.high,rawLow:current.low,rawClose:current.close})
    const known=lowerBound(rows,BigInt(current.firstTradeId),row=>BigInt(row.firstTradeId))
    if(rows[known]?.key!==current.key)rows.splice(known,0,{...current})
    else if(BigInt(rows[known].lastTradeId)<=BigInt(current.lastTradeId))rows[known]={...current}
    if(rows.length>limit)rows.splice(0,rows.length-limit)
    return [...rows.filter(row=>BigInt(row.firstTradeId)<BigInt(group.firstTradeId)),current]
  }
  for(const method of ['security','security_lower_tf']){
    const original=context.pine.request[method].bind(context.pine.request)
    context.pine.request[method]=async(...args)=>{
      const names=method==='security'?['symbol','timeframe','expression','gaps','lookahead','ignore_invalid_symbol','currency','calc_bars_count']:['symbol','timeframe','expression','ignore_invalid_symbol','currency','ignore_invalid_timeframe','calc_bars_count']
      const values=pineRequestArguments(context,args,names),raw=pineRawRequestArguments(context,args,names),expressionName=Array.isArray(raw.expression)?raw.expression[1]:undefined
      const target=context.source?.__opentradingTickRequestTarget
      if(target?.method===method&&target.expressionName===expressionName){
        const previous=target.sizes[context.idx]??0,budget={items:target.items-previous},before=budget.items
        target.outputs[context.idx]=copied(resolve(values.expression),new Map(),budget);target.sizes[context.idx]=budget.items-before;target.items=budget.items
        throw target.stop
      }
      const tf=velaTimeframe(values.timeframe||context.timeframe),current=velaTimeframe(context.timeframe),symbol=canonical(values.symbol||context.tickerId)
      if(!isTickTimeframe(tf)&&!isTickTimeframe(current)&&!target)return original(...args)
      const requested=values.calc_bars_count
      if(requested!=null&&(!Number.isInteger(requested)||requested<1||requested>200000))throw Error('calc_bars_count 应为 1 至 200000 的整数')
      const same=base(symbol)===base(context.tickerId),own=canonical(symbol)===canonical(context.tickerId)&&tf===current
      if(own&&method==='security')return original(...args)
      if(own&&method==='security_lower_tf'){
        const shape=resolve(values.expression),convert=await conversion(context,context.pine.syminfo.currency,values.currency)
        return arrays(context,[convert(copied(shape))],shape)
      }
      const lower=isTickTimeframe(tf)?!isTickTimeframe(current)||count(tf)<count(current):!isTickTimeframe(current)&&periodDuration(tf)<periodDuration(current)
      if(method==='security_lower_tf'&&!lower&&tf!==current){if(values.ignore_invalid_timeframe)return NaN;throw Error(`请求周期 ${tf} 不小于图表周期 ${current}`)}
      if(typeof expressionName!=='string')throw Error('逐笔请求缺少表达式上下文标记')
      const first=context.marketData[0],last=context.marketData.at(-1)
      const coverage=same&&isTickTimeframe(tf)&&tickIds(first)&&tickIds(last)?Math.ceil(Number(BigInt(last.lastTradeId)-BigInt(first.firstTradeId)+1n)/count(tf))+2:context.marketData.length
      const limit=Math.min(200000,requested??(lower&&isTickTimeframe(tf)?200000:Math.max(context.limit??context.marketData.length,coverage)))
      const key=JSON.stringify([method,symbol,tf,expressionName,requested??null]),version=dataKey()
      let calculation=computations.get(key)
      if(!calculation){const outputs=[];calculation={cacheKey:{},outputs,version:null,capture:{method,expressionName,stop:{},outputs,sizes:[],items:0}};computations.set(key,calculation)}
      if(calculation.invalidSymbol){
        if(!values.ignore_invalid_symbol)throw calculation.invalidSymbol
        return method==='security_lower_tf'?arrays(context,[],resolve(values.expression)):missing(resolve(values.expression))
      }
      const main=context.marketData[context.idx],realtime=context.pine.barstate.isrealtime,lookahead=values.lookahead===context.pine.barmerge.lookahead_on,gaps=values.gaps===context.pine.barmerge.gaps_on
      let rows,info
      try{
        rows=await dataset(symbol,tf,limit,lower,requested)
        if(realtime&&same&&isTickTimeframe(tf)&&isTickTimeframe(current)&&count(tf)>count(current)&&tickIds(main)&&tickRows(rows))rows=await asofHigher(rows,symbol,tf,main,limit)
        if(!rows.length)return method==='security_lower_tf'?arrays(context,[],resolve(values.expression)):missing(resolve(values.expression))
        const observer=`${version}:${rows.length}:${rows.at(-1).lastTradeId??end(rows.at(-1))}`
        if(calculation.version!==observer){
          info=await context.source.getSymbolInfo(symbol)
          const modifier=String(symbol).split(';')[1],market=context.source.__opentradingChartSettings?.()
          if(modifier&&modifier!=='standard')rows=chartSeriesBars(rows,chartSeriesForStyle(modifier,modifier===market?.chartStyle?market.chartTypeSettings:undefined),{metadata:info,session:info.session,market:info.type},backendTimeframe(tf)).map(bar=>({...bar,openTime:open(bar)}))
          const sliceKey=expressionName.match(/p\d+$/)?.[0]??expressionName,slice=context._ltfTruncatedBodies?.[sliceKey]??context.__opentradingSeedFallback
          if(!slice||!context.__opentradingSliceRunner)throw Error('逐笔请求缺少 Pine 表达式切片')
          const chain=context.source.__opentradingTickRequestChain??[]
          if(chain.includes(key)||chain.length>=40)throw Error('Pine 数据请求存在循环依赖或嵌套超过 40 层')
          const capture=calculation.capture,stop=capture.stop
          const provider=Object.assign(Object.create(context.source),{configure(){},__opentradingTickRequestTarget:capture,__opentradingTickRequestChain:[...chain,key],getMarketData:async()=>rows.map(bar=>({...bar})),getSymbolInfo:(...args)=>context.source.getSymbolInfo(...args)})
          const execute=context.__opentradingSliceRunner(slice)
          const evaluate=async secondary=>{try{await execute(secondary)}catch(error){if(error!==stop)throw error}}
          evaluate._ltfSlices=context._ltfTruncatedBodies
          const result=await runPineOrderedTicks({cacheKey:calculation.cacheKey,klines:rows,source:provider,timeframe:tf,ordered:true,inputs:context.inputs,executionKey:observer},async configure=>{
            capture.outputs.length=0
            capture.sizes.length=0;capture.items=0
            const pine=new PineTS(provider,symbol,tf,rows.length,open(rows[0]),end(rows.at(-1)))
            pine.markAsSecondary();pine.setMaxLoops(500000);await pine.ready();configure(pine)
            return {pine,ctx:await pine.runPretranspiled(evaluate,context.inputs)}
          })
          calculation.rows=result.ctx.marketData;calculation.version=observer;calculation.currency=info.currency
        }
      }catch(error){if(values.ignore_invalid_symbol&&(error.invalidSymbol||error.status===422)){calculation.invalidSymbol=error;return method==='security_lower_tf'?arrays(context,[],resolve(values.expression)):missing(resolve(values.expression))}throw error}
      const selected=pineTickRequestIndices(main,calculation.rows,{sameSymbol:same,lower,lookahead,realtime,gaps})
      const convert=await conversion(context,calculation.currency,values.currency)
      if(method==='security_lower_tf')return arrays(context,selected.map(index=>convert(copied(calculation.outputs[index]))),resolve(values.expression))
      const index=lower&&selected.length?(lookahead&&!realtime?selected[0]:selected.at(-1)):selected[0]
      if(index===undefined)return missing(resolve(values.expression))
      const row=calculation.rows[index],identity=row.key??open(row)
      if(gaps){
        if(row.closed===false)return missing(resolve(values.expression))
        if(calculation.lastIdentity===identity&&calculation.identityFirstMain!==context.idx)return missing(resolve(values.expression))
        calculation.identityFirstMain=context.idx;calculation.lastIdentity=identity
      }
      return tuple(convert(copied(calculation.outputs[index]??NaN)))
    }
  }
}
