import { type Vela, type VisibleRange } from '@luxalgo/vela'
import { FOOTPRINT_STATS } from './footprintChart'
import type { FootprintData } from './footprintEngine'
import { TPO_STATS } from './tpoChart'
import type { TpoData } from './tpoEngine'
import { type PriceChartStatus } from './priceChartTypes'
import { cw, messageText } from './locale'

export class ChartProfilePresentation {
  constructor(private readonly priceStyle: () => unknown) {}
  private boundChart?: Vela
  get chart() { return this.boundChart }
  private footprintSummary='none'
  private tpoSummary=false
  readonly tpoSources=new Map<string,TpoData>()
  private chartHost?: HTMLElement
  private priceChartNote?:HTMLDivElement
  private footprintNote?:HTMLDivElement
  private tpoNote?:HTMLDivElement
  footprintData?:FootprintData
  get tpoData(){return this.tpoSources.get('tpo')}

  mount(host: HTMLElement) { this.chartHost = host }
  bind(chart: Vela) {
    this.boundChart = chart
    this.syncTpoSummary()
  }
  dispose() {
    this.boundChart = undefined
    this.chartHost = undefined
    this.tpoSources.clear()
    this.footprintData = undefined
  }
  update(type: string, data: unknown) {
    if(data&&typeof data==='object'&&(data as TpoData).kind==='tpo'){
      const source=data as TpoData
      if(source.active||source.id==='tpo')this.tpoSources.set(source.id,source);else this.tpoSources.delete(source.id)
      source.commit=settings=>{
        if(!this.boundChart)return
        if(source.id==='tpo')this.boundChart.renderer.applyConfig({chartTypes:{tpo:settings}})
        else{const handle=this.boundChart.indicators().find(handle=>handle.id===source.id);handle?.setInputs({...handle.inputValues(),...settings,splits:JSON.stringify(settings.splits),merges:JSON.stringify(settings.merges)} as any)}
      }
      if(source.resetEdits){source.resetEdits=false;queueMicrotask(()=>source.commit?.(source.settings))}
      this.showTpoStatus();this.syncTpoSummary()
    }
    if(type==='opentrading.price-chart-status'){
      this.priceChartStatus=data as PriceChartStatus|null
      this.showPriceChartStatus()
      this.showTpoStatus()
    }
    if(type==='footprint'){this.footprintData=data as FootprintData|undefined;this.showFootprintStatus();this.showTpoStatus();this.syncFootprintSummary()}
  }
  range(range: VisibleRange | null, priceOnly: boolean) {
    if (!range) return null
    let min=Infinity,max=-Infinity
    for(const source of this.tpoSources.values()){
      if(!source.active||source.id==='tpo'&&this.priceStyle()!=='tpo'||source.id!=='tpo'&&priceOnly)continue
      for(const profile of source.profiles)if(profile.to>range.from&&profile.from<=range.to){min=Math.min(min,profile.rows[0]?.price??profile.low);max=Math.max(max,profile.rows[profile.rows.length-1]?.upper??profile.high)}
    }
    return Number.isFinite(min)&&Number.isFinite(max)?{min,max}:null
  }
  private note(className: string) {
    const el = document.createElement('div')
    el.className = className
    el.setAttribute('role', 'status')
    el.style.cssText = 'position:absolute;left:12px;bottom:32px;max-width:calc(100% - 100px);font:11px/1.5 Arial,"Microsoft YaHei",sans-serif;color:var(--text-secondary,#888);z-index:2'
    this.chartHost!.append(el)
    return el
  }
  private retry(note: HTMLElement, action: () => void) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = cw('retry')
    button.style.cssText = 'margin-left:8px;color:inherit;text-decoration:underline'
    button.onclick = action
    note.append(button)
  }
  private syncTpoSummary(){
    const next=this.priceStyle()==='tpo'&&(this.tpoData?.settings.summary??this.tpoSummary)
    if(!this.boundChart||next===this.tpoSummary)return
    this.tpoSummary=next
    const existing=this.boundChart.indicators().find(indicator=>indicator.nativeType===TPO_STATS)
    if(next){if(!existing)this.boundChart.addNativeIndicator(TPO_STATS)}else existing?.remove()
  }
  private showTpoStatus(){
    if(!this.chartHost)return
    const sources=[...this.tpoSources.values()].filter(source=>source.active),data=sources.find(source=>source.status.error)??sources.find(source=>source.id==='tpo')??sources[0]
    if(!data){if(this.tpoNote)this.tpoNote.hidden=true;return}
    this.tpoNote ??= this.note('cw-tpo-note')
    const status=data.status,text=status.error?/^tpo[A-Z]\w+$/.test(status.error)?cw(status.error):messageText(status.error):['TPO',status.sourceTimeframe,`${status.ticksPerRow} ${cw('tpoticksPerRow')}`,...(status.loading?[cw('loading')]:[]),...(status.partial?[cw('tpoPartial')]:[])].filter(Boolean).join(' · ')
    this.tpoNote.hidden=false;this.tpoNote.replaceChildren(document.createTextNode(text))
    this.tpoNote.style.bottom=this.footprintData?.active||this.priceChartStatus?'52px':'32px'
    if (status.error) this.retry(this.tpoNote, () => data.retry())
  }
  private syncFootprintSummary(){
    const data=this.footprintData,style=this.priceStyle()
    const next=style==='footprint'?(data?data.settings.summary==='table'?'table':'none':this.footprintSummary):'none'
    if(!this.boundChart||this.footprintSummary===next)return
    this.footprintSummary=next
    const existing=this.boundChart.indicators().find(indicator=>indicator.nativeType===FOOTPRINT_STATS)
    if(next==='table'){if(!existing)this.boundChart.addNativeIndicator(FOOTPRINT_STATS)}else existing?.remove()
  }
  private showFootprintStatus(){
    if(!this.chartHost)return
    const data=this.footprintData
    if(!data?.active){if(this.footprintNote)this.footprintNote.hidden=true;return}
    this.footprintNote ??= this.note('cw-footprint-note')
    const {status}=data;this.footprintNote.hidden=false;this.footprintNote.replaceChildren()
    const text=status.error?/^footprint[A-Z]\w+$/.test(status.error)?cw(status.error):messageText(status.error):[cw(status.calculation==='ticks'?'footprintAggressorStatus':'footprintEstimatedStatus'),...status.sources.filter(source=>source!=='aggressor'),`${status.ticksPerRow} ${cw('footprintTicksPerRow')}`,...(status.loading?[cw('loading')]:[]),...(status.partial?[cw('footprintPartial')]:[]),...(status.sessionPartial?[cw('footprintSessionPartial')]:[])].join(' · ')
    this.footprintNote.append(document.createTextNode(text))
    if (status.error) this.retry(this.footprintNote, () => data.retry())
  }
  priceChartStatus:PriceChartStatus|null=null
  private showPriceChartStatus(){
    if(!this.chartHost)return
    if(!this.priceChartStatus){if(this.priceChartNote)this.priceChartNote.hidden=true;return}
    this.priceChartNote ??= this.note('cw-price-chart-note')
    this.priceChartNote.style.pointerEvents = 'none'
    const status=this.priceChartStatus
    this.priceChartNote.hidden=false
    this.priceChartNote.dataset.error=String(!!status.error)
    this.priceChartNote.textContent=status.error?cw(status.error):cw('priceChartEstimate')+(status.estimatedPath?' · '+cw('priceChartOhlcPath'):'')+(status.repaints?' · '+cw('priceChartRepaints'):'')
  }
}
