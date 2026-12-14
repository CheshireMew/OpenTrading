import {maskPineCode as codeOnly} from './pineLibrarySyntax.mjs'
import {normalizeChartSeries} from './chartSeriesContext.mjs'
import {footprintSettings} from './footprint.mjs'
import {normalizeTpoAlertSettings,validateTpoCheckpoint} from './tpoAlerts.mjs'
export const technicalMetrics=['close','rsi','sma','ema','volume']
export const technicalOperators=['gt','gte','lt','lte','crosses','crosses_above','crosses_below','between','outside']
export const footprintAlertMetrics=['footprint_delta','footprint_buy_volume','footprint_sell_volume','footprint_total_volume','footprint_buy_imbalance','footprint_sell_imbalance','footprint_stacked_buy','footprint_stacked_sell']
export const footprintAlertOperators=[...technicalOperators,'enters','exits','moves_up','moves_down','moves_up_percent','moves_down_percent']
const bases=['open','high','low','close','hl2','hlc3','ohlc4']
const finite=value=>typeof value==='number'&&Number.isFinite(value)
const integer=value=>Number.isInteger(value)&&value>0&&value<=100000

export function normalizeTechnicalSpec(value){
  if(!value||value.version!==1||!['conditions','pine','strategy','footprint','tpo'].includes(value.kind)||!(/^[1-9]\d*[smhdwM]$/).test(value.timeframe))throw new Error('Invalid technical alert configuration')
  const copy=JSON.parse(JSON.stringify(value))
  if(copy.chart!=null)copy.chart=normalizeChartSeries(copy.chart)
  else delete copy.chart
  if(copy.kind!=='footprint'&&copy.footprint!=null)throw Error('足迹设置只能用于足迹警报')
  if(copy.kind!=='tpo'&&copy.tpo!=null)throw Error('TPO 设置只能用于 TPO 警报')
  copy.initial_bars??=1000
  if(!integer(copy.initial_bars)||copy.initial_bars<2||copy.seed_start!=null&&!finite(copy.seed_start)||copy.initial_through!=null&&!finite(copy.initial_through))throw new Error('Invalid technical alert history')
  if(copy.symbols!=null&&(!Array.isArray(copy.symbols)||copy.symbols.length>1000||new Set(copy.symbols).size!==copy.symbols.length||copy.symbols.some(s=>typeof s!=='string'||!s||s.length>160)))throw new Error('Invalid technical alert symbols')
  if(copy.seeds!=null)for(const [symbol,seed] of Object.entries(copy.seeds))if(!copy.symbols?.includes(symbol)||!finite(seed.start)||!finite(seed.through)||seed.through<=seed.start)throw new Error('Invalid per-symbol alert history')
  if(copy.seeds!=null)for(const [symbol,seed] of Object.entries(copy.seeds))if(seed.checkpoint!=null){if(copy.kind!=='tpo')throw Error('TPO 检查进度只能用于 TPO 警报');validateTpoCheckpoint(seed.checkpoint,{symbol,through:seed.through})}
  if(copy.kind==='tpo'){
    if(copy.chart||copy.conditions?.length||copy.source)throw Error('TPO 警报需要固定的分布参数和标准 OHLC 行情')
    copy.tpo=normalizeTpoAlertSettings(copy.tpo)
    return copy
  }
  if(copy.kind==='footprint'){
    if(copy.chart)throw Error('足迹警报使用标准 OHLC 行情')
    if(!copy.footprint)throw Error('缺少保存的足迹计算设置')
    const settings=footprintSettings({...copy.footprint,rowSize:'manual'})
    copy.footprint=Object.fromEntries(['calculation','ticksPerRow','valueAreaPct','imbalancePct','stackedLevels','maxTicks'].map(key=>[key,settings[key]]))
  }
  if(['conditions','footprint'].includes(copy.kind)){
    if(!['all','any'].includes(copy.combine)||!Array.isArray(copy.conditions)||!copy.conditions.length||copy.conditions.length>8)throw new Error('Select one to eight technical conditions')
    for(const condition of copy.conditions){
      if(!(copy.kind==='footprint'?footprintAlertMetrics:technicalMetrics).includes(condition.left)||!(copy.kind==='footprint'?footprintAlertOperators:technicalOperators).includes(condition.operator)||!(copy.kind==='footprint'?['number']:['number','close','rsi','sma','ema','trendline']).includes(condition.right))throw new Error('Invalid technical alert condition')
      if(condition.lookback!=null&&!integer(condition.lookback))throw Error('Invalid footprint change period')
      if(/^moves_/.test(condition.operator)&&condition.value<0)throw Error('变化幅度不能小于零')
      condition.basis??='close'
      if(!bases.includes(condition.basis)||['rsi','sma','ema'].includes(condition.left)&&!integer(condition.period)||['rsi','sma','ema'].includes(condition.right)&&!integer(condition.right_period))throw new Error('Invalid indicator period or source')
      if(condition.right==='number'&&!finite(condition.value))throw new Error('Invalid technical alert threshold')
      if(['between','outside','enters','exits'].includes(condition.operator)&&(condition.right!=='number'||!finite(condition.second)||condition.second<=condition.value))throw new Error('Invalid technical alert range')
      if(condition.right==='trendline'){
        const keyed=condition.bar_key1!=null||condition.bar_key2!=null
        if(keyed&&(!copy.chart||copy.chart.type==='heikinashi'||![condition.bar_key1,condition.bar_key2].every(key=>typeof key==='string'&&key.length>0&&key.length<=300)))throw Error('Invalid trendline chart anchors')
        if([condition.bar_offset1,condition.bar_offset2].some(offset=>offset!=null&&!finite(offset)))throw Error('Invalid trendline chart anchors')
        if(![condition.time1,condition.time2,condition.price1,condition.price2].every(finite)||condition.time1===condition.time2&&(!keyed||condition.bar_key1===condition.bar_key2&&(condition.bar_offset1??0)===(condition.bar_offset2??0))||condition.price1<=0||condition.price2<=0)throw new Error('Invalid trendline coordinates')
      }
    }
  }else{
    if(typeof copy.source!=='string'||!copy.source.trim()||copy.source.length>2_000_000||copy.title!=null&&typeof copy.title!=='string')throw new Error('Select a saved Pine script')
    if(copy.kind==='pine'&&!/\balert(?:condition)?\s*\(/.test(codeOnly(copy.source)+Object.values(copy.libraries??{}).map(source=>codeOnly(String(source))).join('\n')))throw new Error('The Pine script has no alert() or alertcondition()')
    copy.strategy_events??='both'
    if(!['fills','alerts','both'].includes(copy.strategy_events))throw new Error('Invalid strategy alert events')
  }
  return copy
}

export function technicalMinimumBars(spec){
  let minimum=spec.chart?.method==='atr'?Math.max(2,spec.chart.atrLength??14):2
  for(const c of spec.conditions??[])minimum=Math.max(minimum,['rsi','sma','ema'].includes(c.left)?c.period+2:2,['rsi','sma','ema'].includes(c.right)?c.right_period+2:2)
  if(spec.kind==='footprint')for(const c of spec.conditions??[])minimum=Math.max(minimum,(c.lookback??1)+1)
  return minimum
}
export function technicalHistoryBars(spec){return Math.max(spec.initial_bars??1000,technicalMinimumBars(spec))}
