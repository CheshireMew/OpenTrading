import {footprintSettings,footprintIdentity,finishFootprint,validateNativeFootprint} from './footprint.mjs'
import {footprintHttpReader,loadFootprintSources,prepareFootprintSources,sourceFootprint} from './footprintSources.mjs'
import {periodDuration} from './intervals.mjs'

export function footprintAlertValue(footprint,metric){
  if(!footprint)return NaN
  const fields={footprint_delta:'delta',footprint_buy_volume:'buyVolume',footprint_sell_volume:'sellVolume',footprint_total_volume:'total'}
  if(fields[metric])return footprint[fields[metric]]
  if(metric==='footprint_buy_imbalance')return footprint.rows.filter(row=>row.buyImbalance).length
  if(metric==='footprint_sell_imbalance')return footprint.rows.filter(row=>row.sellImbalance).length
  if(metric==='footprint_stacked_buy')return footprint.stacked.filter(zone=>zone.side==='buy').length
  if(metric==='footprint_stacked_sell')return footprint.stacked.filter(zone=>zone.side==='sell').length
  throw Error('未知的足迹警报指标')
}
export function footprintConditionMatches(condition,current,previous,earlier=previous){
  if(!Number.isFinite(current))return false
  const level=condition.value,second=condition.second,inside=value=>value>=level&&value<=second
  switch(condition.operator){
    case 'gt':return current>level
    case 'gte':return current>=level
    case 'lt':return current<level
    case 'lte':return current<=level
    case 'between':return inside(current)
    case 'outside':return !inside(current)
    case 'crosses':return Number.isFinite(previous)&&(previous<=level&&current>level||previous>=level&&current<level)
    case 'crosses_above':return Number.isFinite(previous)&&previous<=level&&current>level
    case 'crosses_below':return Number.isFinite(previous)&&previous>=level&&current<level
    case 'enters':return Number.isFinite(previous)&&!inside(previous)&&inside(current)
    case 'exits':return Number.isFinite(previous)&&inside(previous)&&!inside(current)
    case 'moves_up':return Number.isFinite(earlier)&&current-earlier>=level
    case 'moves_down':return Number.isFinite(earlier)&&earlier-current>=level
    case 'moves_up_percent':return Number.isFinite(earlier)&&earlier!==0&&(current-earlier)/Math.abs(earlier)*100>=level
    case 'moves_down_percent':return Number.isFinite(earlier)&&earlier!==0&&(earlier-current)/Math.abs(earlier)*100>=level
  }
  throw Error('未知的足迹警报条件')
}
export async function computeFootprintAlerts(payload,spec,after){
  const bars=payload.bars,info=payload.symbol,settings=footprintSettings({...spec.footprint,rowSize:'manual'}),tick=Number(info.metadata?.mintick),rowSize=tick*settings.ticksPerRow
  if(info.close_only||info.metadata?.has_volume===false||bars.some(bar=>bar.closeOnly))throw Error('该品种没有足迹警报需要的 OHLC 和真实成交量')
  if(!Number.isFinite(rowSize)||rowSize<=0)throw Error('footprintNeedsTickSize')
  const first=bars.findIndex(bar=>bar.closeTime>after),lookback=Math.max(1,...spec.conditions.map(condition=>condition.lookback??1)),start=Math.max(0,(first<0?bars.length-1:first)-lookback),target=bars.slice(start),computed=new Map(),sources=new Set()
  if(settings.calculation==='ticks'){
    if(info.exchange!=='binance'||info.market!=='spot'||periodDuration(spec.timeframe)>86400000)throw Error('footprintTicksUnavailable')
    for(let cursor=0;cursor<target.length;cursor+=120){
      const selected=target.slice(cursor,cursor+120),windows=selected.map(bar=>({key:footprintIdentity(bar),time:bar.time,closeTime:bar.closeTime}))
      const response=await fetch(payload.api+'/footprints',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({symbol:info.id,windows,ticks_per_row:settings.ticksPerRow,max_ticks:settings.maxTicks,cutoff:bars.at(-1).closeTime})})
      const data=await response.json()
      if(!response.ok)throw Error(data.detail??'足迹成交数据加载失败')
      if(data.symbol?.id!==info.id||data.source!=='binance:aggressor'||data.footprints?.length!==selected.length)throw Error('footprintInvalidSource')
      for(const [index,raw] of data.footprints.entries()){
        const bar=selected[index];validateNativeFootprint(raw)
        if(raw.key!==footprintIdentity(bar)||raw.time!==bar.time||raw.closeTime!==bar.closeTime||Math.abs(raw.rowSize-rowSize)>rowSize*1e-12)throw Error('footprintInvalidSource')
        if(!raw.complete||Math.abs(raw.buyVolume+raw.sellVolume-(bar.volume??0))>Math.max(1e-8,(bar.volume??0)*1e-6))throw Error('足迹成交深度不足，未推进警报进度；请提高成交深度后重试')
        computed.set(footprintIdentity(bar),finishFootprint({...raw,source:data.source},bar,settings));sources.add(data.source)
      }
    }
  }else{
    const snapshots=await loadFootprintSources(info,spec.timeframe,target,footprintHttpReader(payload.api,info),{cutoff:bars.at(-1).closeTime}),prepared=prepareFootprintSources(snapshots)
    for(const bar of target){const value=sourceFootprint(bar,prepared,rowSize,settings,bars.at(-1).closeTime);if(value){computed.set(footprintIdentity(bar),value);sources.add(value.sourceTimeframe)}}
  }
  const alerts=[],names={footprint_delta:'Delta',footprint_buy_volume:'Buy volume',footprint_sell_volume:'Sell volume',footprint_total_volume:'Total volume',footprint_buy_imbalance:'Buy imbalances',footprint_sell_imbalance:'Sell imbalances',footprint_stacked_buy:'Stacked buy imbalances',footprint_stacked_sell:'Stacked sell imbalances'}
  for(let index=start;index<bars.length;index++){
    const bar=bars[index];if(!bar.closed||bar.closeTime<=after)continue
    const value=metric=>footprintAlertValue(computed.get(footprintIdentity(bar)),metric)
    const past=(offset,metric)=>{const previous=bars[index-offset];return footprintAlertValue(previous?computed.get(footprintIdentity(previous)):undefined,metric)}
    const matches=spec.conditions.map(condition=>footprintConditionMatches(condition,value(condition.left),past(1,condition.left),past(condition.lookback??1,condition.left)))
    if(spec.combine==='any'?matches.some(Boolean):matches.every(Boolean))alerts.push({id:'footprint:'+footprintIdentity(bar),time:bar.closeTime,bar_time:bar.time,type:'footprint',title:spec.title||'Volume footprint',message:spec.conditions.map(condition=>names[condition.left]+': '+Number(value(condition.left).toPrecision(10))).join('; ')})
  }
  return {alerts,warnings:settings.calculation==='aggregated'?[{message:'足迹按价格方向估算，细周期：'+[...sources].join(' / ')}]:[],barCount:bars.length,sourceBarCount:bars.length,seed_start:bars[0].time,through:bars.at(-1).closeTime,metadata:{kind:'footprint',settings:spec.footprint}}
}
