import {pineRequestArguments,pineRawRequestArguments} from './pineCurrencyCompat.mjs'
import {backendTimeframe} from './intervals.mjs'
import {loadFootprintSources,prepareFootprintSources,sourceFootprint} from './footprintSources.mjs'
import {compilePineFootprintAst} from './pineFootprintAst.mjs'
import {footprintSettings} from './footprint.mjs'

let loader
export function setPineFootprintLoader(value){loader=value}
export function installPineFootprintCompiler(){globalThis[Symbol.for('opentrading.pine.footprintCompiler')]=compilePineFootprintAst}
const rows=new WeakMap(),footprints=new WeakMap()
class VolumeRow{
  constructor(value){rows.set(this,Object.freeze({...value}));Object.freeze(this)}
  up_price(){return rows.get(this).upper}
  down_price(){return rows.get(this).price}
  buy_volume(){return rows.get(this).buyVolume}
  sell_volume(){return rows.get(this).sellVolume}
  total_volume(){return rows.get(this).total}
  delta(){return rows.get(this).delta}
  has_buy_imbalance(){return rows.get(this).buyImbalance}
  has_sell_imbalance(){return rows.get(this).sellImbalance}
}
class Footprint{
  constructor(value,context){footprints.set(this,{value,context,levels:value.rows.map(row=>new VolumeRow(row))});Object.freeze(this)}
  buy_volume(){return footprints.get(this).value.buyVolume}
  sell_volume(){return footprints.get(this).value.sellVolume}
  total_volume(){return footprints.get(this).value.total}
  delta(){return footprints.get(this).value.delta}
  poc(){const {value,levels}=footprints.get(this);return levels[value.poc]}
  vah(){const {value,levels}=footprints.get(this);return levels[value.vaHigh]}
  val(){const {value,levels}=footprints.get(this);return levels[value.vaLow]}
  get_row_by_price(price){const {levels,context}=footprints.get(this),p=context.get(price,0);return levels.find(row=>p>=row.down_price()&&p<row.up_price())??NaN}
  rows(){const {levels,context}=footprints.get(this),array=context.pine.array.new();for(const row of levels)context.pine.array.push(array,row);return array}
}
function namespace(context,Type,methods){
  const extract=value=>context.get(value,0),result={param:context.param.bind(context),any(value){const v=extract(value);if(Number.isNaN(v))return NaN;if(v instanceof Type)return v;throw Error('无效的 '+Type.name+' 类型转换')}}
  result.__history=extract
  for(const name of methods)result[name]=(...args)=>{
    const values=pineRequestArguments(context,args,['id',...(name==='get_row_by_price'?['price']:[])])
    if(!(values.id instanceof Type))throw Error(name+'() 需要有效的 '+Type.name+'，请先检查 na()')
    return values.id[name](...('price' in values?[values.price]:[]))
  }
  // The pinned compiler hoists namespace calls from ternaries. Resolve the
  // receiver first, then validate only when the selected branch invokes it.
  result.__receiver=value=>{const id=extract(value);return Object.fromEntries(methods.map(method=>[method,(...args)=>result[method](id,...args)]))}
  return result
}
const stamp=bar=>JSON.stringify([bar?.key,bar?.openTime??bar?.time,bar?.closeTime,bar?.open,bar?.high,bar?.low,bar?.close,bar?.volume,bar?.closed,bar?.lastTradeId])
export function installPineFootprintCompat(context,clock=Date.now,info={},replaying=()=>false){
  const inherited=context.source?.__opentradingFootprintEnvironment
  const environment=inherited??{state:{unique:new Set()},route:'root'},simple=new Map(),cache=new Map()
  const load=loader??(async request=>{
    const read=context.source?.__opentradingSeries
    return loadFootprintSources(info,context.timeframe,context.marketData,(tf,range)=>{if(typeof read!=='function')throw Error('足迹细周期数据加载器尚未就绪');return read.call(context.source,context.tickerId.split(';')[0],tf,range)},{cutoff:clock()})
  })
  context.pine.footprint=namespace(context,Footprint,['buy_volume','sell_volume','total_volume','delta','poc','vah','val','get_row_by_price','rows'])
  context.pine.volume_row=namespace(context,VolumeRow,['up_price','down_price','buy_volume','sell_volume','total_volume','delta','has_buy_imbalance','has_sell_imbalance'])
  for(const method of ['security','security_lower_tf']){
    const original=context.pine.request[method].bind(context.pine.request)
    context.pine.request[method]=async(...args)=>{
      const names=method==='security'?['symbol','timeframe','expression','gaps','lookahead','ignore_invalid_symbol','currency','calc_bars_count','__opentrading_scope']:['symbol','timeframe','expression','ignore_invalid_timeframe','currency','ignore_invalid_symbol','calc_bars_count','__opentrading_scope']
      const values=pineRequestArguments(context,args,names),source=context.source
      if(!source||!values.__opentrading_scope)return original(...args)
      const own=Object.getOwnPropertyDescriptor(source,'__opentradingFootprintEnvironment')
      source.__opentradingFootprintEnvironment={state:environment.state,route:environment.route+'/'+values.__opentrading_scope}
      try{return await original(...args)}finally{if(own)Object.defineProperty(source,'__opentradingFootprintEnvironment',own);else Reflect.deleteProperty(source,'__opentradingFootprintEnvironment')}
    }
  }
  context.pine.request.footprint=async(...args)=>{
    const names=['ticks_per_row','va_percent','imbalance_percent','__opentrading_call','__opentrading_routes','__opentrading_function'],values=pineRequestArguments(context,args,names),raw=pineRawRequestArguments(context,args,names)
    if(typeof values.ticks_per_row!=='number'||!Number.isInteger(values.ticks_per_row)||values.ticks_per_row<1||values.ticks_per_row>1e9)throw Error('request.footprint(): ticks_per_row 需要 1 至 1000000000 的整数')
    for(const [key,fallback,min,max] of [['va_percent',70,1,100],['imbalance_percent',300,1,100000]]){const value=values[key]??fallback;if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max)throw Error(`request.footprint(): ${key} 需要 ${min} 至 ${max} 的数值`)}
    const options=footprintSettings({rowSize:'manual',ticksPerRow:values.ticks_per_row,valueAreaPct:values.va_percent??70,imbalancePct:values.imbalance_percent??300})
    const signature=JSON.stringify([options.ticksPerRow,options.valueAreaPct,options.imbalancePct]),call=(values.__opentrading_call??'footprint')+'|'+String(raw.ticks_per_row?.[1]??'')+'|'+(values.__opentrading_function??'')
    if(simple.has(call)&&simple.get(call)!==signature)throw Error('request.footprint() 的参数必须是 simple 值，不能随 K 线变化')
    simple.set(call,signature)
    const used=values.__opentrading_routes?JSON.parse(values.__opentrading_routes).includes(environment.route+'|'+(values.__opentrading_function??'')):true
    if(used){environment.state.unique.add(context.tickerId+'|'+backendTimeframe(context.timeframe)+'|'+signature);if(environment.state.unique.size>1)throw Error('一个脚本的输出只能使用一组 request.footprint() 数据，包括跨周期请求')}
    const tick=Number(context.pine.syminfo.mintick)
    if(!Number.isFinite(tick)||tick<=0)throw Error('footprintNeedsTickSize')
    const current=context.marketData[context.idx]
    if(info.metadata?.has_volume===false||info.close_only||current.closeOnly||current.key&&!current.firstTradeId)return NaN
    const key=context.marketData.length+'|'+stamp(context.marketData.at(-1)),barKey=context.idx+'|'+signature
    let entry=cache.get(key)
    if(!entry){cache.clear();entry={pending:Promise.resolve(load({context,info,timeframe:context.timeframe,parents:context.marketData,cutoff:clock()})).then(prepareFootprintSources),values:new Map()};cache.set(key,entry)}
    const sources=await entry.pending
    if(!entry.values.has(barKey)){const value=sourceFootprint(context.marketData[context.idx],sources,tick*options.ticksPerRow,options,clock(),{confirmedOnly:replaying()});entry.values.set(barKey,value?new Footprint(value,context):NaN)}
    return entry.values.get(barKey)
  }
}
