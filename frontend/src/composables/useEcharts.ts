import { nextTick, onActivated, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import * as echarts from 'echarts/core'
import { DataZoomComponent, ToolboxComponent } from 'echarts/components'
import { parseUtcDate } from '@/utils/utcDate'
import { readPreferences, writePreferences } from './rememberPreferences'

echarts.use([DataZoomComponent,ToolboxComponent])

export function useEcharts(buildOption: () => Record<string, unknown>, options: { externalTimeRange?: boolean; dataKey?: () => string | undefined; preferenceKey?: () => string | undefined; onTimeRangeChange?: (value: [number, number]) => void } = {}) {
  const chartContainer = ref<HTMLElement | null>(null)
  let chartInstance: echarts.ECharts | null = null
  let resizeObserver: ResizeObserver | null = null
  let disposed=false, signature=''
  let datasetKey: string | undefined
  const range=ref('all'),selecting=ref(false),enabled=ref(false)
  let start=0,end=100
  let timeValues: number[] = []
  let timeScale = false
  const timeDomain = ref<[number, number]>([0, 0]), visibleTimeRange = ref<[number, number]>([0, 0])
  const timePoints = shallowRef<{ time: number; value: number | null }[]>([])
  function saveRange() {
    const key = options.preferenceKey?.()
    if (key && timeValues.length > 1) writePreferences('chart-range:' + key, { range: range.value, from: timeAt(start), to: timeAt(end) })
  }
  function restoreRange() {
    const key = options.preferenceKey?.()
    if (!key || timeValues.length < 2) return
    const saved = readPreferences('chart-range:' + key)
    if (['30', '90', '365'].includes(String(saved.range))) { range.value = String(saved.range); start = recentStart(Number(saved.range)); end = 100 }
    else if (saved.range === 'custom' && typeof saved.from === 'number' && typeof saved.to === 'number' && Number.isFinite(saved.from) && Number.isFinite(saved.to) && saved.to > saved.from) {
      const from = percentAt(saved.from), to = percentAt(saved.to)
      if (to > from) { start = from; end = to; range.value = 'custom' }
    }
  }
  function timeAt(percent: number) {
    if (timeScale) return (timeValues[0] ?? 0) + ((timeValues[timeValues.length - 1] ?? 0) - (timeValues[0] ?? 0)) * percent / 100
    const index = Math.max(0, Math.min(timeValues.length - 1, percent / 100 * (timeValues.length - 1)))
    const lower = Math.floor(index), upper = Math.ceil(index)
    return (timeValues[lower] ?? 0) + ((timeValues[upper] ?? 0) - (timeValues[lower] ?? 0)) * (index - lower)
  }
  function syncTimeRange() { if (options.externalTimeRange) visibleTimeRange.value = [timeAt(start), timeAt(end)] }
  function percentAt(time: number) {
    if (timeValues.length < 2 || time <= timeValues[0]!) return 0
    if (timeScale) return Math.min(100, (time - timeValues[0]!) / (timeValues[timeValues.length - 1]! - timeValues[0]!) * 100)
    const index = timeValues.findIndex(value => value >= time)
    if (index < 0) return 100
    const previous = timeValues[index - 1]!, span = timeValues[index]! - previous
    return (index - 1 + (span ? (time - previous) / span : 0)) / (timeValues.length - 1) * 100
  }
  function setTimeRange(value: [number, number]) { applyRange(percentAt(value[0]), percentAt(value[1])) }
  function recentStart(days: number) {
    return percentAt((timeValues[timeValues.length - 1] ?? 0) - days * 86400000)
  }
  function applyRange(from:number,to:number){start=Math.max(0,from);end=Math.min(100,to);range.value='custom';syncTimeRange();chartInstance?.dispatchAction({type:'dataZoom',start,end});saveRange()}
  function zoom(direction:number){const width=Math.max(2,Math.min(100,(end-start)*(direction>0?.65:1.5))),center=(start+end)/2,from=Math.max(0,Math.min(100-width,center-width/2));applyRange(from,from+width)}
  function reset(){start=0;end=100;range.value='all';selecting.value=false;syncTimeRange();chartInstance?.dispatchAction({type:'takeGlobalCursor',key:'dataZoomSelect',dataZoomSelectActive:false});chartInstance?.dispatchAction({type:'dataZoom',start:0,end:100});range.value='all';saveRange()}
  function selectRange(value:string){
    if(value==='all'){reset();return}
    const days=Number(value)
    if (!Number.isFinite(days) || days <= 0) return
    applyRange(recentStart(days),100);range.value=value;saveRange()
  }
  function toggleSelect(){selecting.value=!selecting.value;chartInstance?.dispatchAction({type:'takeGlobalCursor',key:'dataZoomSelect',dataZoomSelectActive:selecting.value})}
  const navigation={range,selecting,enabled,zoom,reset,selectRange,toggleSelect}

  const renderChart = async () => {
    await nextTick()
    if (disposed||!chartContainer.value) return
    if (!chartInstance) {
      chartInstance = echarts.init(chartContainer.value)
      chartInstance.on('datazoom',()=>{const current=(chartInstance?.getOption() as any)?.dataZoom?.[0];if(current){start=current.start??0;end=current.end??100;range.value=start===0&&end===100?'all':'custom';syncTimeRange();saveRange();options.onTimeRangeChange?.([timeAt(start),timeAt(end)])}})
      chartInstance.getZr().on('dblclick',reset)
    }
    const option=buildOption() as any,xAxes=Array.isArray(option.xAxis)?option.xAxis:option.xAxis?[option.xAxis]:[]
    const data=xAxes[0]?.data??[],key=options.dataKey?.(),next=JSON.stringify([key,data.length,data[0],data[data.length-1]])
    enabled.value=data.length>1
    if(!xAxes.length){chartInstance.clear();return}
    const previousFrom=timeAt(start),previousTo=timeAt(end),hadDates=timeValues.length>1
    timeScale = xAxes[0]?.type === 'time'
    const nextTimes = data.map((value: unknown) => parseUtcDate(String(value))?.getTime() ?? NaN)
    const valid = nextTimes.length > 1 && nextTimes.every((value: number, index: number) => Number.isFinite(value) && (!index || value > nextTimes[index - 1]!))
    timeValues = valid ? nextTimes : []
    if(next!==signature){
      if(!signature || datasetKey !== key || !hadDates || !valid){
        start=0;end=100;range.value='all';selecting.value=false
        restoreRange()
        chartInstance.dispatchAction({type:'takeGlobalCursor',key:'dataZoomSelect',dataZoomSelectActive:false})
      } else if(range.value==='all') { start=0;end=100 }
      else if(Number(range.value)>0) { start=recentStart(Number(range.value));end=100 }
      else {
        // A refresh can append new dates or backfill older ones. Keep the
        // selected dates rather than the old percentages of a growing series.
        start=percentAt(previousFrom);end=percentAt(previousTo)
        if(end<=start){start=0;end=100;range.value='all'}
      }
      signature=next
      datasetKey=key
    }
    if (options.externalTimeRange) {
      timeDomain.value = [timeValues[0] ?? 0, timeValues[timeValues.length - 1] ?? 0]
      const values = option.series?.[0]?.data ?? []
      timePoints.value = timeValues.map((time, index) => ({ time, value: typeof values[index] === 'number' && Number.isFinite(values[index]) ? values[index] : null }))
      syncTimeRange()
    }
    const indices=xAxes.map((_:unknown,index:number)=>index)
    const zooms=option.dataZoom??(options.externalTimeRange ? [{type:'inside',xAxisIndex:indices,zoomOnMouseWheel:'ctrl'}] : [{type:'inside',xAxisIndex:indices,zoomOnMouseWheel:'ctrl'}, {type:'slider',xAxisIndex:indices,bottom:0,height:14,showDetail:false}])
    option.dataZoom=zooms.map((zoom:Record<string,unknown>)=>({...zoom,start,end}))
    // ECharts only mounts its rectangle-selection handler when the toolbox is
    // rendered. Its icons live off-canvas; the accessible DOM toolbar controls it.
    option.toolbox={show:true,left:-1000,top:-1000,feature:{dataZoom:{xAxisIndex:indices,yAxisIndex:false}}}
    chartInstance.setOption(option,{replaceMerge:['series','dataZoom']})
  }

  const resizeChart = () => {
    chartInstance?.resize()
  }

  onMounted(() => {
    window.addEventListener('resize', resizeChart)
    resizeObserver = new ResizeObserver(resizeChart)
    if (chartContainer.value) resizeObserver.observe(chartContainer.value)
    renderChart()
  })

  onBeforeUnmount(() => {
    disposed=true
    window.removeEventListener('resize', resizeChart)
    resizeObserver?.disconnect()
    if (!chartInstance) return
    chartInstance.dispose()
    chartInstance = null
  })
  onActivated(resizeChart)

  return {
    chartContainer,
    renderChart,
    resizeChart,
    navigation,
    timeDomain,
    visibleTimeRange,
    timePoints,
    setTimeRange,
  }
}
