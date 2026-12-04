// Daily FX is a host dataset, shared by Pine functions and all broker money
// calculations. Native syminfo.pointvalue remains in the quote currency.
const DAY=86400000,states=new WeakMap()
export const pineCurrencyCodes=Object.freeze('AED ARS AUD BDT BHD BRL BTC CAD CHF CLP CNY COP CZK DKK EGP ETH EUR GBP HKD HUF IDR ILS INR ISK JPY KES KRW KWD LKR MAD MXN MYR NGN NOK NZD PEN PHP PKR PLN QAR RON RSD RUB SAR SEK SGD THB TND TRY TWD USD USDT USDC VES VND ZAR'.split(' '))
let loader
export function setPineCurrencyLoader(value){loader=value}
const unwrap=(context,value)=>context.get(value,0)
const requestValue=(context,value)=>Array.isArray(value)&&value.length===2&&typeof value[1]==='string'&&Object.hasOwn(context.params,value[1])?value[0]:unwrap(context,value)
export function pineRawRequestArguments(context,args,names){
  const extract=value=>requestValue(context,value)
  const last=extract(args.at(-1)),isNamed=last&&typeof last==='object'&&!Array.isArray(last)&&[Object.prototype,null].includes(Object.getPrototypeOf(last))&&Object.keys(last).some(key=>names.includes(key)),named=isNamed?last:{}
  return Object.fromEntries(names.map((name,index)=>[name,named[name]??(isNamed&&index===args.length-1?undefined:args[index])]))
}
export function pineRequestArguments(context,args,names){
  return Object.fromEntries(Object.entries(pineRawRequestArguments(context,args,names)).map(([name,value])=>[name,requestValue(context,value)]))
}
const normalize=value=>String(value??'').trim().toUpperCase()
const nominal=value=>['USDT','USDC'].includes(value)?'USD':value
export function nominalCurrencyData(from,to){
  if(from===to||nominal(from)!==nominal(to))return undefined
  return {kind:'currency-rates',from_currency:from,to_currency:to,rates:[{time:-8640000000000000,rate:1}],sources:[],
    nominal_currencies:[...new Set([from,to].filter(value=>['USDT','USDC'].includes(value)))].sort()}
}
export function pineCurrencyTime(bar,timeframe,now=Infinity){
  const tf=String(timeframe),large=/W|M|w/.test(tf)||/^(\d+)[dD]$/.test(tf)&&parseInt(tf)>1||/^(\d+)[hH]$/.test(tf)&&parseInt(tf)>24||/^\d+$/.test(tf)&&Number(tf)>1440
  const closed=bar.closed!==false&&Number.isFinite(bar.closeTime)&&bar.closeTime<=now
  const at=large?(closed?bar.closeTime-1:now):(bar.openTime??bar.time)
  if(!Number.isFinite(at))throw new Error('缺少汇率换算对应的 K 线时间')
  return Math.floor(at/DAY)*DAY
}
function dailyTime(context){
  const state=states.get(context),bar=context.marketData[context.idx]
  return pineCurrencyTime({...bar,openTime:Number(unwrap(context,context.data.openTime)),closeTime:state.closingTime?.(bar)??bar.closeTime},context.timeframe,state.clock())
}
export function currencyRateAt(dataset,time){
  const rows=dataset.rates??[]
  let low=0,high=rows.length
  while(low<high){const middle=(low+high)>>>1;if(rows[middle].time<=time)low=middle+1;else high=middle}
  const point=rows[low-1]
  if(!point||!(point.rate>0)||!Number.isFinite(point.rate)||
      (point.expires_at!=null?time>point.expires_at:dataset.sources?.length>0&&time-point.time>7*DAY))
    throw new Error(`缺少 ${dataset.from_currency}/${dataset.to_currency} 在 ${new Date(time).toISOString().slice(0,10)} 可用的历史汇率`)
  return point.rate
}
function defaultLoader(context){
  return async(from,to)=>{
    const constant=nominalCurrencyData(from,to);if(constant)return constant
    if(!globalThis.location?.origin)throw new Error('Pine 历史汇率加载器尚未就绪')
    const first=context.marketData[0],last=context.marketData.at(-1)
    const query=new URLSearchParams({from,to,start:String(first.openTime??first.time),end:String(last.closeTime??(last.openTime??last.time)+DAY)})
    const response=await fetch(globalThis.location.origin+'/api/v1/chart-workspace/currency-rates?'+query)
    if(!response.ok)throw Object.assign(new Error(`无法加载 ${from}/${to} 历史汇率：${response.status}`),{invalidCurrency:response.status===422})
    return response.json()
  }
}
function identity(from,to){
  if(!pineCurrencyCodes.includes(from)||!pineCurrencyCodes.includes(to))throw Object.assign(new Error(`无效的换算币种：${from}/${to}`),{invalidCurrency:true})
  return from===to
}
async function ensure(context,from,to){
  const state=states.get(context),key=from+'/'+to
  if(identity(from,to))return
  if(!state.datasets.has(key)){
    let pending=state.pending.get(key)
    if(!pending){pending=Promise.resolve(state.loader(from,to));state.pending.set(key,pending)}
    try{
      const data=await pending
      if(data.from_currency!==from||data.to_currency!==to||!Array.isArray(data.rates)||data.rates.some((point,index)=>!Number.isFinite(point.time)||!(point.rate>0)||!Number.isFinite(point.rate)||index>0&&point.time<=data.rates[index-1].time))throw new Error(`无效的 ${key} 历史汇率`)
      state.datasets.set(key,data)
    }finally{state.pending.delete(key)}
  }
}
function rate(context,from,to){
  if(identity(from,to))return 1
  const data=states.get(context)?.datasets.get(from+'/'+to)
  if(!data)throw new Error(`尚未加载 ${from}/${to} 历史汇率`)
  return currencyRateAt(data,dailyTime(context))
}
export async function preparePineCurrency(context,currency){
  const from=normalize(context.pine.syminfo.currency),to=normalize(currency)
  if(!to||to==='NONE'||!from)return
  await ensure(context,from,to)
  rate(context,from,to)
}
export function installPineCurrencyCompat(context,clock=Date.now,closingTime){
  states.set(context,{loader:loader??defaultLoader(context),datasets:new Map(),pending:new Map(),clock,closingTime})
  const pair=()=>[normalize(context.pine.syminfo.currency),normalize(context.strategy?.account_currency??context.pine.syminfo.currency)]
  context.__opentradingPointValue=()=>{
    const [from,to]=pair(),native=context.pine.syminfo?.pointvalue??1
    return context.strategy&&!context.isSecondaryContext?native*rate(context,from,to):native
  }
  for(const [name,inverse] of [['convert_to_account',false],['convert_to_symbol',true]]) context.pine.strategy[name]=(...args)=>{
    let value=unwrap(context,args[0]);if(value&&typeof value==='object'&&'value' in value)value=unwrap(context,value.value)
    const [from,to]=pair(),fx=rate(context,from,to)
    return inverse?value/fx:value*fx
  }
  context.pine.request.currency_rate=async(...args)=>{
    const values=pineRequestArguments(context,args,['from','to','ignore_invalid_currency'])
    const from=normalize(values.from),to=normalize(values.to),ignore=values.ignore_invalid_currency??false
    try{if(!from||!to||from==='NONE'||to==='NONE')throw Object.assign(new Error('无效的换算币种'),{invalidCurrency:true});await ensure(context,from,to);return rate(context,from,to)}
    catch(error){if(ignore&&error.invalidCurrency)return NaN;throw error}
  }
}
