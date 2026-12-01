import type { ChartBar } from './api'
import type { PatternMatch } from './api'

export function patternProjection(query: readonly ChartBar[], matches: readonly PatternMatch[]) {
  const anchor=query[query.length-1]?.close
  const usable=matches.filter(match=>match.bars.length&&match.future.length)
  if(!anchor||!usable.length)return undefined
  const horizon=Math.min(...usable.map(match=>match.future.length))
  const quantile=(values:number[],q:number)=>{const index=(values.length-1)*q,at=Math.floor(index);return values[at]!+(values[Math.min(values.length-1,at+1)]!-values[at]!)*(index-at)}
  const samples=usable.map(match=>[0,...match.future.slice(0,horizon).map(bar=>(bar.close/match.bars[match.bars.length-1]!.close-1)*100)])
  const median:number[]=[],lower:number[]=[],upper:number[]=[]
  for(let step=0;step<=horizon;step++){
    const values=samples.map(sample=>sample[step]!).sort((a,b)=>a-b)
    median.push(quantile(values,.5));lower.push(quantile(values,.25));upper.push(quantile(values,.75))
  }
  return {query:query.map(bar=>(bar.close/anchor-1)*100),median,lower,upper,samples,horizon,count:usable.length,change:median[median.length-1]!}
}

export function projectionPlot(projection: NonNullable<ReturnType<typeof patternProjection>>,width=480,height=204){
  const inset={left:12,right:49,top:15,bottom:24},count=projection.query.length+projection.horizon-1
  const values=[...projection.query,...projection.lower,...projection.upper],rawLow=Math.min(...values),rawHigh=Math.max(...values)
  const padding=Math.max(.05,(rawHigh-rawLow)*.14),low=rawLow-padding,high=rawHigh+padding
  const x=(i:number)=>inset.left+i/count*(width-inset.left-inset.right)
  const y=(v:number)=>height-inset.bottom-(v-low)/(high-low)*(height-inset.top-inset.bottom)
  const path=(values:number[],offset=0)=>values.map((value,i)=>`${i?'L':'M'}${x(i+offset).toFixed(2)},${y(value).toFixed(2)}`).join(' ')
  const offset=projection.query.length-1
  const band=path(projection.upper,offset)+' '+projection.lower.map((value,i)=>[value,i] as const).reverse().map(([value,i])=>`L${x(i+offset).toFixed(2)},${y(value).toFixed(2)}`).join(' ')+' Z'
  return {width,height,boundary:x(offset),current:path(projection.query),median:path(projection.median,offset),band,
    samples:projection.samples.map(sample=>path(sample,offset)),ticks:[.2,.5,.8].map(fraction=>{const value=low+(high-low)*fraction;return {value,y:y(value)}})}
}

export function patternValues(bars: readonly Pick<ChartBar, 'close'>[], basis = bars): number[] {
  const logs = basis.map(bar => Math.log(bar.close))
  const mean = logs.reduce((sum, value) => sum + value, 0) / Math.max(1, logs.length)
  const std = Math.sqrt(logs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, logs.length))
  return bars.map(bar => std > 1e-10 ? (Math.log(bar.close) - mean) / std : 0)
}

export function patternPlot(query: readonly ChartBar[], past: readonly ChartBar[], future: readonly ChartBar[] = [], width = 360, height = 160) {
  const current = patternValues(query), previous = patternValues(past), following = patternValues(future, past)
  const values = [...current, ...previous, ...following].filter(Number.isFinite)
  const low = Math.min(-1, ...values), high = Math.max(1, ...values), padding = 10
  const count = Math.max(query.length, past.length + future.length, 2) - 1
  const x = (index: number) => padding + index / count * (width - 2 * padding)
  const y = (value: number) => height - padding - (value - low) / (high - low) * (height - 2 * padding)
  const path = (array: number[], offset = 0) => array.map((value, index) => `${index ? 'L' : 'M'}${x(index + offset).toFixed(2)},${y(value).toFixed(2)}`).join(' ')
  return { current: path(current), previous: path(previous), future: path(previous.length ? [previous[previous.length - 1]!, ...following] : [], Math.max(0, past.length - 1)), boundary: x(Math.max(0, query.length - 1)), width, height }
}
