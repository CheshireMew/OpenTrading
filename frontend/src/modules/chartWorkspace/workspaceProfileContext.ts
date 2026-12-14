import type { createWorkspaceChart } from './workspaceChart'
import type { ChartBar } from './generatedContracts'
import { WorkspaceRenderer } from './chartPresentation'
import { candleOffset, periodEnd } from './intervals.mjs'
import type { PineProfileContext } from './pineProfile'
import { chartSeriesForStyle } from './chartSeriesContext.mjs'

export function workspaceProfileContext(chart: ReturnType<typeof createWorkspaceChart>): PineProfileContext | undefined {
  const { workspace, activeSymbol, backendPeriod } = chart
  const cell=workspace.value?.active,info=activeSymbol.value
  if(!cell||!info)return
  const clock=chart.replay.active.value?chart.replay.now.value:undefined,tf=backendPeriod.value
  const renderer=WorkspaceRenderer.forHost(cell.host),style=String(cell.chart.renderer.get('priceStyle')??'candles')
  const readBars=(input:readonly import('@luxalgo/vela').OHLCV[])=>input.filter(bar=>clock===undefined||bar.time<=clock).map(bar=>{
    const data=bar as ChartBar,closeTime=data.closeTime??periodEnd(bar.time,tf,candleOffset(info, tf))
    return {...data,volume:data.volume??0,closeTime,closed:data.closed??closeTime<=(clock??Date.now())}
  })
  return {symbol:info,timeframe:tf,bars:readBars(renderer?.drawingBars??[]),rawBars:readBars(renderer?.sourceBars??[]),clock,chartStyle:style,chart:chartSeriesForStyle(style,renderer?.getConfig().chartTypes[style])}
}
