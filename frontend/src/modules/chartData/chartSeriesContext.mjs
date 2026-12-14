import {buildPriceChart,priceChartSettings,priceChartTypes} from './priceCharts.mjs'
import {tickPointLogical} from './tickCoordinates.mjs'

const settingKeys=['type','method','source','boxSize','atrLength','percentage','rangeTicks','reversal','lines','phantom']
export const syntheticChartTypes=[...priceChartTypes,'heikinashi']
/** A frozen display calculation, independent of a cell, provider or language. */
export function normalizeChartSeries(value){
  if(value==null)return undefined
  if(typeof value!=='object'||Array.isArray(value)||!syntheticChartTypes.includes(value.type)||Object.keys(value).some(key=>!settingKeys.includes(key)))throw Error('Invalid chart calculation settings')
  if(value.type==='heikinashi'){
    if(Object.keys(value).some(key=>key!=='type'))throw Error('Invalid Heikin Ashi settings')
    return {type:'heikinashi'}
  }
  const normalized=priceChartSettings({method:['range','linebreak'].includes(value.type)?'traditional':'atr',...value})
  return Object.fromEntries(settingKeys.map(key=>[key,normalized[key]]))
}
export function chartSeriesForStyle(style,settings={}){
  return syntheticChartTypes.includes(style)?normalizeChartSeries(style==='heikinashi'?{type:style}:{...settings,type:style}):undefined
}
export function chartSeriesBars(raw,value,info,timeframe){
  const chart=normalizeChartSeries(value)
  if(!chart)return raw
  if(chart.type!=='heikinashi')return buildPriceChart(raw,{...chart,tickSize:Number(info.metadata?.mintick)||.01,
    ...(info.session==='24x7'&&!['alpha','web3'].includes(info.market)?{timeframe}:{})}).bars
  let previous
  return raw.map(bar=>{
    if(bar.closeOnly)throw Error('priceChartNeedsOhlc')
    const open=previous?(previous.open+previous.close)/2:(bar.open+bar.close)/2,close=(bar.open+bar.high+bar.low+bar.close)/4
    previous={...bar,rawOpen:bar.open,rawHigh:bar.high,rawLow:bar.low,rawClose:bar.close,open,close,high:Math.max(bar.high,open,close),low:Math.min(bar.low,open,close)}
    return previous
  })
}
/** The renderer's real-time/logical mapping, including equal-time bricks. */
export function chartPointLogical(bars,{time,barKey,barOffset=0}){
  const n=bars.length
  if(!n)return 0
  if(barKey){const index=bars.findIndex(bar=>bar.key===barKey);if(index>=0)return index+barOffset}
  const tick=tickPointLogical(bars.map(bar=>bar.key),{barKey,barOffset})
  if(tick!==undefined)return tick
  const diffs=[]
  for(let i=1;i<n;i++){const diff=bars[i].time-bars[i-1].time;if(diff>0)diffs.push(diff)}
  diffs.sort((a,b)=>a-b);const interval=diffs[Math.floor(diffs.length/2)]??0
  const first=bars[0].time,last=bars[n-1].time
  if(time<=first)return interval>0?(time-first)/interval:0
  if(time>=last)return n-1+(interval>0?(time-last)/interval:0)
  let low=0,high=n-1
  while(high-low>1){const middle=(low+high)>>1;if(bars[middle].time<=time)low=middle;else high=middle}
  const span=bars[high].time-bars[low].time
  return span>0?low+(time-bars[low].time)/span:low
}
