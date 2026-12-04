import {backendTimeframe,isTickTimeframe,periodDuration} from './intervals.mjs'
import {classifyFootprintBars,estimatedFootprint} from './footprint.mjs'
import {loadPineTickBars} from './tickData.mjs'

export const footprintSourceBar=bar=>({...bar,time:bar.time??bar.openTime,open:bar.rawOpen??bar.open,high:bar.rawHigh??bar.high,low:bar.rawLow??bar.low,close:bar.rawClose??bar.close})
export function footprintSourceTimeframes(info,timeframe){
  const tf=backendTimeframe(timeframe)
  if(isTickTimeframe(tf))return ['1T']
  const duration=periodDuration(tf),bases=duration>=7*86400000?['1h']:duration>=86400000?['1m','1h']:['1s','1m','1h']
  return [...new Set([...bases.filter(base=>(info.timeframes??[]).includes(base)&&periodDuration(base)<duration),tf])]
}
/** Raw source snapshots, shared by scripts and alerts. Only unavailable finer
 * transports fall back; a network failure must never silently alter the result. */
export async function loadFootprintSources(info,timeframe,parents,read,{cutoff=Infinity,maxBars=200000}={}){
  const tf=backendTimeframe(timeframe),bars=parents.map(footprintSourceBar),sources=[]
  if(!bars.length)return sources
  for(const sourceTf of footprintSourceTimeframes(info,tf)){
    if(sourceTf===tf&&!isTickTimeframe(tf)){sources.push({timeframe:tf,bars});continue}
    const tick=isTickTimeframe(sourceTf),last=bars.at(-1),to=Math.min(cutoff,last.closeTime),from=tick?undefined:Math.max(0,bars[0].time-periodDuration(sourceTf),to-maxBars*periodDuration(sourceTf))
    try{
      const rows=await read(sourceTf,{from,to:tick?undefined:to-1,limit:maxBars,footprint:true,...(tick?{through:last.lastTradeId,boundary:'asof'}:{})})
      sources.push({timeframe:sourceTf,bars:rows.slice(-maxBars).map(footprintSourceBar)})
    }catch(error){if(![404,422].includes(error.status))throw error;sources.push({timeframe:sourceTf,bars:[],unavailable:true})}
  }
  return sources
}
export function prepareFootprintSources(sources){
  return sources.map(source=>{
    const tick=isTickTimeframe(source.timeframe)
    for(const [index,bar] of source.bars.entries()){
      if(!Number.isFinite(bar.time)||!Number.isFinite(bar.closeTime)||bar.closeTime<bar.time||!tick&&bar.closeTime===bar.time)throw Error('footprintInvalidSource')
      const previous=source.bars[index-1]
      if(tick){
        if(!/^\d+$/.test(bar.firstTradeId)||!/^\d+$/.test(bar.lastTradeId)||BigInt(bar.lastTradeId)<BigInt(bar.firstTradeId)||previous&&BigInt(previous.lastTradeId)+1n!==BigInt(bar.firstTradeId))throw Error('footprintSourceGap')
      }else if(previous&&bar.time<previous.closeTime)throw Error('footprintSourceGap')
    }
    return {...source,bars:classifyFootprintBars(source.bars)}
  })
}
export function footprintHttpReader(api,info,{signal,fetcher=fetch}={}){
  const json=async(url,options)=>{const response=await fetcher(url,{...options,signal});if(!response.ok){const body=await response.json().catch(()=>({}));throw Object.assign(Error(body.detail??`足迹细周期数据加载失败：${response.status}`),{status:response.status})}return response.json()}
  return async(tf,range)=>{
    if(isTickTimeframe(tf))return loadPineTickBars(query=>json(api+'/tick-bars?'+new URLSearchParams(Object.entries(query).map(([k,v])=>[k,String(v)]))),info.id,tf,range,signal)
    const bars=[];let cursor=range.from
    while(cursor<=range.to&&bars.length<range.limit){
      const data=await json(api+'/bars?'+new URLSearchParams({symbol:info.id,timeframe:tf,start:String(cursor),end:String(range.to),limit:String(Math.min(1000,range.limit-bars.length))}))
      if(data.symbol?.id!==info.id||backendTimeframe(data.timeframe)!==tf)throw Error('footprintInvalidSource')
      const next=data.bars.filter(bar=>bar.time>=cursor&&bar.time<=range.to)
      if(!next.length)break
      bars.push(...next);const end=next.at(-1).closeTime;if(!(end>cursor))throw Error('footprintSourceGap');cursor=end
      if(next.length<1000)break
    }
    return bars
  }
}
function lowerBound(rows,value,select){let low=0,high=rows.length;while(low<high){const mid=(low+high)>>>1;if(select(rows[mid])<value)low=mid+1;else high=mid}return low}
export function sourceFootprint(parent,sources,rowSize,settings={},cutoff=Infinity,{confirmedOnly=false}={}){
  const bar=footprintSourceBar(parent)
  if(bar.closeOnly||!(bar.volume>0))return undefined
  let partial
  for(const source of sources){
    const tick=isTickTimeframe(source.timeframe)
    if(tick&&(!bar.firstTradeId||!bar.lastTradeId))continue
    const start=tick?lowerBound(source.bars,BigInt(bar.firstTradeId),row=>BigInt(row.firstTradeId)):lowerBound(source.bars,bar.time,row=>row.time)
    const selected=[]
    for(let i=start;i<source.bars.length;i++){
      const row=source.bars[i]
      if(tick?BigInt(row.lastTradeId)>BigInt(bar.lastTradeId):row.time>=bar.closeTime)break
      if(row.time>=cutoff||(confirmedOnly||bar.closed!==false||row.closed!==false)&&row.closeTime>cutoff)continue
      selected.push(row)
    }
    if(!selected.some(row=>row.buyVolume+row.sellVolume>0))continue
    const result=estimatedFootprint(bar,selected,rowSize,settings,source.timeframe)
    partial??=result
    if(result.complete||bar.closed===false)return result
  }
  return partial
}
