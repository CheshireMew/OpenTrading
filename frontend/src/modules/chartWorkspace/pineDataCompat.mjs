import {pineRequestArguments} from './pineCurrencyCompat.mjs'

let loader
export function setPineDataLoader(value){loader=value}
export function pineDataKey(request){return '@pine-data:'+JSON.stringify(request)}
export function pineDataAt(points,time,previousTime,gaps=false){
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].time<=time)low=mid+1;else high=mid}
  const point=points[low-1]
  return !point||gaps&&point.time<=previousTime?NaN:point.value??NaN
}
function defaultLoader(context){
  return async request=>{
    if(!globalThis.location?.origin)throw new Error('Pine 外部数据加载器尚未就绪')
    const bars=context.marketData,query=new URLSearchParams({...request,start:String(bars[0].openTime),end:String(bars.at(-1).closeTime??Date.now())})
    const response=await fetch(globalThis.location.origin+'/api/v1/chart-workspace/pine-data?'+query)
    if(!response.ok){
      const detail=await response.json().catch(()=>({}))
      throw Object.assign(new Error(detail.detail??`Pine 外部数据加载失败：${response.status}`),{invalidSymbol:response.status===422})
    }
    return response.json()
  }
}
export function installPineDataCompat(context,clock=Date.now,closingTime=bar=>bar.closeTime){
  const dynamic=!loader,load=loader??defaultLoader(context),datasets=new Map(),pending=new Map(),warned=new Set(),loaded=new Map()
  for(const kind of ['financial','economic','dividends','splits','earnings'])context.pine.request[kind]=async(...args)=>{
    const names=kind==='financial'?['symbol','financial_id','period','gaps','ignore_invalid_symbol','currency']:kind==='economic'?['country_code','field','gaps','ignore_invalid_symbol']:
      ['ticker','field','gaps','lookahead','ignore_invalid_symbol',...(kind!=='splits'?['currency']:[])]
    const values=pineRequestArguments(context,args,names)
    if(kind==='earnings'&&values.lookahead===context.pine.barmerge.lookahead_on)throw new Error('盈利公告来源无法核实精确发布时间，当前仅支持 lookahead_off')
    const request={kind,symbol:String(values.symbol??values.country_code??values.ticker??''),field:String(values.financial_id??values.field??''),period:kind==='financial'?String(values.period??''):''}
    const key=pineDataKey(request)
    try{
      const latest=context.marketData.at(-1),through=latest.openTime??latest.time,previous=loaded.get(key)
      if(dynamic&&previous&&(datasets.get(key)?.invalid_symbol?clock()-previous.at>=3600000:through!==previous.through))datasets.delete(key)
      if(!datasets.has(key)){
        let promise=pending.get(key)
        if(!promise){promise=Promise.resolve(load(request));pending.set(key,promise)}
        try{
          const data=await promise
          if(!Array.isArray(data.points)||data.points.some((point,index)=>!Number.isFinite(point.time)||(point.value!==null&&!Number.isFinite(point.value))||index>0&&point.time<=data.points[index-1].time))throw new Error('Pine 外部数据包含无效或未排序的记录')
          datasets.set(key,data)
          loaded.set(key,{through,at:clock()})
          for(const message of data.warnings??[])if(!warned.has(message)){context.warnings.push({message});warned.add(message)}
        }finally{pending.delete(key)}
      }
      if(datasets.get(key).invalid_symbol)throw Object.assign(new Error(datasets.get(key).error??'无效的外部数据请求'),{invalidSymbol:true})
    }catch(error){
      if(error.invalidSymbol){
        datasets.set(key,{invalid_symbol:true,error:error.message,points:[]})
        if(!loaded.has(key)){const latest=context.marketData.at(-1);loaded.set(key,{through:latest.openTime??latest.time,at:clock()})}
        if(values.ignore_invalid_symbol)return NaN
      }
      throw error
    }
    const data=datasets.get(key),bar=context.marketData[context.idx],previous=context.marketData[context.idx-1]
    const gaps=values.gaps===context.pine.barmerge.gaps_on
    const open=bar.openTime??bar.time,end=closingTime(bar),now=clock(),at=Math.min(Number.isFinite(end)?end-1:open,now)
    const previousTime=previous?(closingTime(previous)??previous.openTime??previous.time)-1:open-1
    const lookahead=values.lookahead===context.pine.barmerge.lookahead_on
    const points=lookahead&&at<now?data.points.map(point=>({...point,time:point.session_time??point.time})):data.points
    let value=pineDataAt(points,at,previousTime,gaps)
    const target=String(values.currency??'')
    if(Number.isFinite(value)&&target&&data.currency&&target!==data.currency)value*=await context.pine.request.currency_rate(data.currency,target)
    return value
  }
}
