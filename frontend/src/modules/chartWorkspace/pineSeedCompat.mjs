import {PineTS} from 'pinets'
import {pineRequestArguments,pineRawRequestArguments} from './pineCurrencyCompat.mjs'

let loader
export function setPineSeedLoader(value){loader=value}
export const pineSeedKey=(source,symbol)=>'@seed:'+source+'/'+symbol
const resolve=value=>Array.isArray(value)?value.map(resolve):value?.data&&typeof value.get==='function'?value.get(0):value&&typeof value==='object'&&'__value' in value?value.__value:value
const tuple=value=>Array.isArray(value)?[value]:value
function defaultLoader(context){
  return async(source,symbol)=>{
    if(!globalThis.location?.origin)throw new Error('Pine Seeds 数据加载器尚未就绪')
    const end=context.marketData.at(-1).closeTime??Date.now()
    const response=await fetch(globalThis.location.origin+'/api/v1/chart-workspace/pine-seeds?'+new URLSearchParams({source,symbol,end:String(end)}))
    if(!response.ok){const body=await response.json().catch(()=>({}));throw Object.assign(new Error(body.detail??`Seeds 数据加载失败：${response.status}`),{invalidSymbol:response.status===422})}
    return response.json()
  }
}
export function installPineSeedCompat(context,clock=Date.now,closingTime=bar=>bar.closeTime){
  const dynamic=!loader,load=loader??defaultLoader(context),datasets=new Map(),computations=new Map(),warned=new Set(),loaded=new Map()
  // The chart adapter uses an inclusive last millisecond; workspace backtests
  // use an exclusive boundary. EOD values become available at that boundary.
  const endOf=bar=>{const end=closingTime(bar);return end%1000===999?end+1:end}
  context.pine.request.seed=async(...args)=>{
    const names=['source','symbol','expression','ignore_invalid_symbol','calc_bars_count'],values=pineRequestArguments(context,args,names),raw=pineRawRequestArguments(context,args,names)
    const source=String(values.source??''),symbol=String(values.symbol??''),expressionName=Array.isArray(raw.expression)?raw.expression[1]:undefined
    if(typeof expressionName!=='string')throw new Error('Seeds 表达式缺少计算上下文标记')
    const target=context.source?.__opentradingSeedTarget
    if(target?.expressionName===expressionName&&target.source===source&&target.symbol===symbol){
      target.outputs.set(context.marketData[context.idx].openTime,resolve(values.expression))
      throw target.stop
    }
    const count=values.calc_bars_count
    if(count!=null&&(!Number.isInteger(count)||count<1||count>200000))throw new Error('Seeds calc_bars_count 应为 1 至 200000 的整数')
    const key=pineSeedKey(source,symbol)
    try{
      const now=clock(),through=Math.floor(Math.min(endOf(context.marketData.at(-1)),now)/86400000),previous=loaded.get(key)
      if(!datasets.has(key)||dynamic&&previous&&(through>previous.through||now-previous.at>=3600000)){
        const changed=datasets.has(key)
        datasets.set(key,await load(source,symbol));loaded.set(key,{at:now,through});if(changed)computations.clear()
      }
      const data=datasets.get(key)
      if(data.invalid_symbol)throw Object.assign(new Error(data.error??'无效的 Seeds 品种'),{invalidSymbol:true})
      if(!Array.isArray(data.bars)||data.source!==source||data.symbol!==symbol)throw new Error('Seeds 源快照与请求不一致')
      for(const message of data.warnings??[])if(!warned.has(message)){warned.add(message);context.warnings.push({message})}
    }catch(error){
      if(error.invalidSymbol){
        datasets.set(key,{source,symbol,invalid_symbol:true,error:error.message})
        if(!loaded.has(key))loaded.set(key,{at:clock(),through:Math.floor(Math.min(endOf(context.marketData.at(-1)),clock())/86400000)})
        if(values.ignore_invalid_symbol)return NaN
      }
      throw error
    }
    const cacheKey=JSON.stringify([source,symbol,expressionName,count??null])
    if(!computations.has(cacheKey)){
      const data=datasets.get(key),sliceKey=expressionName.match(/p\d+$/)?.[0]??expressionName,slice=context._ltfTruncatedBodies?.[sliceKey]??context.__opentradingSeedFallback
      if(!slice)throw new Error('Pine 引擎缺少 Seeds 表达式切片，请重新应用依赖补丁')
      const bars=(count?data.bars.slice(-count):data.bars).map(bar=>({...bar,openTime:bar.time}))
      if(!bars.length){computations.set(cacheKey,{bars:[],values:[]})}
      else{
        const info={...data.metadata,ticker:symbol,tickerid:source.toUpperCase()+':'+symbol,prefix:source.toUpperCase()}
        const stop={},outputs=new Map(),depth=(context.source?.__opentradingSeedDepth??0)+1
        if(depth>40)throw new Error('Seeds 嵌套请求超过 40 层')
        const provider={configure(){},__opentradingSeedFallback:context.__opentradingSeedFallback,__opentradingSeedDepth:depth,__opentradingSeedSymbol:info,__opentradingSeedTarget:{source,symbol,expressionName,stop,outputs},
          getMarketData:async()=>bars,getSymbolInfo:async()=>info}
        const pine=new PineTS(provider,info.tickerid,'D',bars.length,bars[0].time,bars.at(-1).closeTime)
        pine.markAsSecondary();pine.setMaxLoops(500000)
        // Stop after the requested expression is recorded. A function slice
        // intentionally omits its return; executing the caller's destructuring
        // after that point would read an undefined function result.
        const evaluate=async secondary=>{try{await slice(secondary)}catch(error){if(error!==stop)throw error}}
        evaluate._ltfSlices=context._ltfTruncatedBodies
        const result=await pine.runPretranspiled(evaluate,context.inputs)
        computations.set(cacheKey,{bars:result.marketData,values:result.marketData.map(bar=>outputs.get(bar.openTime)??NaN)})
      }
    }
    const result=computations.get(cacheKey),bar=context.marketData[context.idx],at=Math.min(endOf(bar),clock()),open=bar.openTime??bar.time
    let low=0,high=result.bars.length
    while(low<high){const mid=(low+high)>>>1;if(result.bars[mid].closeTime<=at)low=mid+1;else high=mid}
    const index=low-1
    if(index<0||result.bars[index].closeTime<=open)return NaN
    return tuple(resolve(result.values[index]))
  }
}
