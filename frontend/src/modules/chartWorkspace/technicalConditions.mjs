import {normalizeTechnicalSpec} from '../chartData/technicalSpec.mjs'
import {chartPointLogical} from './chartSeriesContext.mjs'
export * from '../chartData/technicalSpec.mjs'

export function technicalPineSource(value,bars){
  const spec=normalizeTechnicalSpec(value)
  if(spec.kind!=='conditions')return spec.source
  const trendline=c=>{
    if(!bars?.length)return `(${c.price1} + (time - ${c.time1}) * (${c.price2} - ${c.price1}) / (${c.time2} - ${c.time1}))`
    const first=chartPointLogical(bars,{time:c.time1,barKey:c.bar_key1,barOffset:c.bar_offset1}),second=chartPointLogical(bars,{time:c.time2,barKey:c.bar_key2,barOffset:c.bar_offset2})
    if(first===second)throw Error('Trendline anchors resolve to the same chart position')
    return `(${c.price1} + (bar_index - ${first}) * (${c.price2} - ${c.price1}) / (${second} - ${first}))`
  }
  const expression=(name,length,basis,c)=>name==='number'?String(c.value):name==='trendline'?trendline(c):['rsi','sma','ema'].includes(name)?`ta.${name}(${basis}, ${length})`:name
  const lines=['//@version=6','indicator("OpenTrading technical alert")']
  for(const [i,c] of spec.conditions.entries()){
    lines.push(`left${i} = ${expression(c.left,c.period,c.basis,c)}`,`right${i} = ${expression(c.right,c.right_period,c.basis,c)}`)
    const left=`left${i}`,right=`right${i}`,comparison={gt:`${left} > ${right}`,gte:`${left} >= ${right}`,lt:`${left} < ${right}`,lte:`${left} <= ${right}`,crosses:`ta.cross(${left}, ${right})`,crosses_above:`ta.crossover(${left}, ${right})`,crosses_below:`ta.crossunder(${left}, ${right})`,between:`${left} >= ${right} and ${left} <= ${c.second}`,outside:`${left} < ${right} or ${left} > ${c.second}`}[c.operator]
    lines.push(`condition${i} = ${comparison}`)
  }
  lines.push(`alertcondition(${spec.conditions.map((_,i)=>`condition${i}`).join(spec.combine==='all'?' and ':' or ')}, "OpenTrading condition", "Technical condition triggered")`)
  return lines.join('\n')
}

export function technicalAlertEvents(result,bars,spec,after){
  const emitted=[],byTime=new Map(bars.map(bar=>[bar.time,bar]))
  const add=(id,bar,event)=>{if(bar&&bar.closed&&bar.closeTime>after)emitted.push({id,time:bar.closeTime,bar_time:bar.time,...event})}
  if(spec.kind!=='strategy'||spec.strategy_events!=='fills')for(const event of result.alerts??[]){
    if(spec.title&&event.title!==spec.title)continue
    const bar=Number.isInteger(event.bar_index)?bars[event.bar_index]:byTime.get(event.time)
    add(`pine:${event.id??event.title??event.message}:${bar?.key??bar?.time}`,bar,{type:event.type??'alert',title:event.title??'',message:event.message??''})
  }
  if(spec.kind==='strategy'&&spec.strategy_events!=='alerts')for(const fill of result.fills??[]){
    const bar=Number.isInteger(fill.fill_bar_index)?bars[fill.fill_bar_index]:byTime.get(fill.fill_time)
    add(`fill:${fill.id}:${bar?.key??fill.fill_time}:${fill.direction}`,bar,{type:'fill',title:fill.id,message:fill.alert_message??fill.comment??'',price:fill.fill_price,quantity:fill.qty,direction:fill.direction})
  }
  return [...new Map(emitted.map(event=>[event.id,event])).values()].sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id))
}
