import type { ChartCell, VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ChartBar } from './api'
import { WorkspaceRenderer } from './chartPresentation'
import { fromVela, timeframes } from './marketIdentity'
import { cw } from './locale'
import {isPriceChart,type PriceTimeline} from './priceChartTypes'
import type {PriceChartBar} from './priceCharts.mjs'
import {isTickTimeframe} from './intervals.mjs'
import type {ChartTickBar} from './generatedContracts'

export async function copyChartImage(workspace: VelaWorkspace): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error(cw('chartCopyUnsupported'))
  // Start the clipboard write during the click. Passing the image as a promise
  // preserves user activation while the PNG is decoded into a Blob.
  const image = Promise.resolve().then(async () => {
    const url = workspace.screenshot()
    if (!url) throw new Error(cw('noChartData'))
    const response = await fetch(url)
    return response.blob()
  })
  // Observe encoding failures as well if the clipboard rejects before consuming it.
  void image.catch(() => {})
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]) }
  catch (cause) {
    if (cause instanceof DOMException && cause.name === 'NotAllowedError') throw new Error(cw('chartCopyDenied'))
    throw cause
  }
}

export function chartSeries(cell: ChartCell) {
  return (cell.chart.renderer.get('opentrading.exportSeries') as ExportSeries[] | undefined) ?? []
}
type ExportSeries = { id: string; title: string; points: { time: number; value: number | null }[] }
export function csvCell(value: unknown): string {
  const text = value == null ? '' : String(value)
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}
export function chartCsv(cell: ChartCell, visibleOnly = false): string {
  const renderer = WorkspaceRenderer.forHost(cell.host)
  if (!renderer) throw new Error(cw('loadFailed'))
  const range = visibleOnly ? cell.chart.getVisibleRange() : null
  const style=cell.chart.renderer.get('priceStyle'),synthetic=isPriceChart(style),tick=isTickTimeframe(cell.timeframe),keyed=synthetic||tick
  if(style==='tpo'){
    const source=renderer.tpoData,profiles=source?.profiles.filter(profile=>!range||profile.to>range.from&&profile.from<=range.to)
    if(!source||!profiles?.length)throw Error(cw('tpoNotReady'))
    const output:unknown[][]=[['symbol','timeframe','profile_start_utc','profile_end_utc','source_interval','timezone','complete','coverage_complete','row_size','row_price','row_upper','tpo_count','letters','block_times_utc','row_volume','poc','val','vah','total_tpo','total_volume','hl_range','va_range','tpo_above_poc','tpo_below_poc','rotation','ib_high','ib_low','ib_range','ib_complete','poor_high','poor_low','profile_id']]
    for(const profile of profiles)for(const row of profile.rows)output.push([fromVela(cell.symbol),timeframes[cell.timeframe]??cell.timeframe,new Date(profile.from).toISOString(),new Date(profile.to).toISOString(),source.status.sourceTimeframe,source.timezone,profile.complete,profile.coverageComplete,profile.rowSize,row.price,row.upper,row.blocks.length,row.blocks.map(index=>profile.blocks[index]!.letter).join(' '),row.blocks.map(index=>new Date(profile.blocks[index]!.time).toISOString()).join(';'),row.volume,(profile.rows[profile.poc]!.price+profile.rows[profile.poc]!.upper)/2,profile.rows[profile.vaLow]!.price,profile.rows[profile.vaHigh]!.upper,profile.totalTpo,profile.totalVolume,profile.high-profile.low,profile.rows[profile.vaHigh]!.upper-profile.rows[profile.vaLow]!.price,profile.abovePoc,profile.belowPoc,profile.rotation,profile.ibHigh,profile.ibLow,profile.ibHigh-profile.ibLow,profile.ibComplete,profile.poorHigh,profile.poorLow,profile.id])
    return '\uFEFF'+output.map(row=>row.map(csvCell).join(',')).join('\r\n')
  }
  const timeline=keyed&&visibleOnly?cell.chart.renderer.get('opentrading.priceTimeline') as PriceTimeline|undefined:undefined
  const indexed=renderer.drawingBars.map((bar,index)=>({bar:bar as ChartBar&Partial<PriceChartBar&ChartTickBar>,index})).filter(({bar,index})=>timeline?
    index>=Math.ceil(timeline.logicalRange.from)&&index<=Math.floor(timeline.logicalRange.to):!range||bar.time>=range.from&&bar.time<=range.to)
  const bars=indexed.map(item=>item.bar)
  if (!bars.length) throw new Error(cw('noChartData'))
  // Read a single consistent snapshot. Do not fetch more data, resume hidden
  // studies or read beyond the replay clock while exporting.
  const series = chartSeries(cell)
  const used = new Map<string, number>()
  const columns = (series ?? []).map(item => {
    const ordinal = (used.get(item.title) ?? 0) + 1; used.set(item.title, ordinal)
    const buckets=new Map<number,(number|null)[]>()
    for(const point of item.points){const known=buckets.get(point.time)??[];known.push(point.value);buckets.set(point.time,known)}
    return { name: ordinal === 1 ? item.title : `${item.title} (${ordinal})`, values: new Map(item.points.map(p => [p.time, p.value])),buckets }
  })
  const rows: unknown[][] = [['symbol', 'timeframe', 'time_utc', 'open', 'high', 'low', 'close', 'volume', 'closed',...(synthetic?['chart_type','bar_key','source_end_utc','projection','estimated_volume','phantom']:[]),...(tick?[...(!synthetic?['chart_style','bar_key']:[]),'first_trade_id','last_trade_id','trade_count','buy_volume','sell_volume','last_trade_time_utc']:[]), ...columns.map(c => c.name)]]
  const occurrences=new Map<number,number>(),ordinals=renderer.drawingBars.map(bar=>{const n=occurrences.get(bar.time)??0;occurrences.set(bar.time,n+1);return n})
  for (const {bar,index} of indexed) rows.push([fromVela(cell.symbol), timeframes[cell.timeframe] ?? cell.timeframe,
    new Date(bar.time).toISOString(), bar.closeOnly ? null : bar.open, bar.closeOnly ? null : bar.high,
    bar.closeOnly ? null : bar.low, bar.close, bar.volume, bar.closed,...(synthetic?[style,bar.key,Number.isFinite(bar.sourceEnd)?new Date(bar.sourceEnd!).toISOString():null,bar.projection,bar.estimatedVolume,!!bar.phantom]:[]),...(tick?[...(!synthetic?[style,bar.key]:[]),bar.firstTradeId,bar.lastTradeId,bar.tradeCount,bar.buyVolume,bar.sellVolume,new Date(bar.closeTime).toISOString()]:[]), ...columns.map(c => {
      const value = keyed?c.buckets.get(bar.time)?.[ordinals[index]]:c.values.get(bar.time); return typeof value === 'number' && Number.isFinite(value) ? value : null
    })])
  let output=rows
  if(style==='footprint'){
    const footprints=renderer.footprintData?.footprints
    if(!footprints?.size)throw new Error(cw('footprintNotReady'))
    const headers=['footprint_source','footprint_interval','footprint_complete','footprint_row_size','footprint_row_price','footprint_row_upper','footprint_buy_volume','footprint_sell_volume','footprint_delta','footprint_poc','footprint_val','footprint_vah','footprint_bar_buy','footprint_bar_sell','footprint_bar_delta','footprint_min_delta','footprint_max_delta','footprint_session_cvd','footprint_session_complete','footprint_buy_imbalance','footprint_sell_imbalance']
    output=[[...rows[0]!,...headers]]
    for(const [index,bar] of bars.entries()){
      const footprint=footprints.get(bar.key??String(bar.time)),base=rows[index+1]!
      if(!footprint){output.push([...base,...headers.map(()=>null)]);continue}
      for(const row of footprint.rows)output.push([...base,footprint.source,footprint.sourceTimeframe,footprint.complete,footprint.rowSize,row.price,row.upper,row.buyVolume,row.sellVolume,row.delta,(footprint.rows[footprint.poc]!.price+footprint.rows[footprint.poc]!.upper)/2,footprint.rows[footprint.vaLow]!.price,footprint.rows[footprint.vaHigh]!.upper,footprint.buyVolume,footprint.sellVolume,footprint.delta,footprint.minDelta,footprint.maxDelta,footprint.cvd,footprint.sessionComplete,row.buyImbalance,row.sellImbalance])
    }
  }
  return '\uFEFF' + output.map(row => row.map(csvCell).join(',')).join('\r\n')
}
export function downloadChartCsv(workspace: VelaWorkspace, visibleOnly = false) {
  const cell = workspace.active, csv = chartCsv(cell, visibleOnly)
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const link = cell.host.ownerDocument.createElement('a')
  link.href = url; link.download = `${fromVela(cell.symbol).replace(/[^\w.-]/g, '_')}_${timeframes[cell.timeframe] ?? cell.timeframe}.csv`
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}
