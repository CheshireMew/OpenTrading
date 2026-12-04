import {registerChartType,registerRendererLayer,registerNativeIndicator,type SettingsRowDescriptor,type NativeIndicatorContext} from '@luxalgo/vela/plugin'
import {FootprintEngine,footprintChannel,type FootprintData} from './footprintEngine'
import {FOOTPRINT_DEFAULTS,footprintIdentity,footprintZones,type FootprintRow,type Footprint} from './footprint.mjs'
import type {ChartBar} from './api'
import {cw} from './locale'

const label=(key:string)=>cw('footprint'+key)
export function footprintSettingRows():SettingsRowDescriptor[]{
  const settings=FOOTPRINT_DEFAULTS
  return [
    {kind:'select',key:'calculation',label:label('Calculation'),defval:settings.calculation,options:[['aggregated',label('Aggregated')],['ticks',label('Ticks')]]},
    {kind:'number',key:'maxTicks',label:label('MaxTicks'),defval:settings.maxTicks,min:1,max:3000000,step:1,when:{key:'calculation',equals:'ticks'}},
    {kind:'select',key:'rowSize',label:label('RowSize'),defval:settings.rowSize,options:[['auto',label('Auto')],['manual',label('Manual')]]},
    {kind:'number',key:'atrLength',label:label('AtrLength'),defval:settings.atrLength,min:1,max:10000,step:1,when:{key:'rowSize',equals:'auto'}},
    {kind:'number',key:'ticksPerRow',label:label('TicksPerRow'),defval:settings.ticksPerRow,min:1,max:1e9,step:1,when:{key:'rowSize',equals:'manual'}},
    {kind:'select',key:'display',label:label('Display'),defval:settings.display,options:[['cluster',label('Cluster')],['profile',label('Profile')]]},
    {kind:'select',key:'type',label:label('Type'),defval:settings.type,options:[['buySell',label('BuySell')],['delta',label('Delta')],['total',label('Total')],['ladder',label('Ladder')]]},
    {kind:'toggle',key:'gradient',label:label('Gradient'),defval:true},
    {kind:'color',key:'buyColor',label:label('BuyColor'),defval:settings.buyColor},
    {kind:'color',key:'sellColor',label:label('SellColor'),defval:settings.sellColor},
    {kind:'toggle',key:'showPoc',label:'POC',defval:true,colors:[{key:'pocColor',label:'POC',defval:settings.pocColor}]},
    {kind:'toggle',key:'showValueArea',label:label('ValueArea'),defval:true,number:{key:'valueAreaPct',label:'%',defval:settings.valueAreaPct,min:1,max:100,step:1}},
    {kind:'toggle',key:'showImbalances',label:label('Imbalance'),defval:true,number:{key:'imbalancePct',label:'%',defval:settings.imbalancePct,min:100,max:100000,step:50}},
    {kind:'toggle',key:'showStacked',label:label('Stacked'),defval:true,number:{key:'stackedLevels',label:label('Stacked'),defval:settings.stackedLevels,min:2,max:100,step:1}},
    {kind:'select',key:'summary',label:label('Summary'),defval:settings.summary,options:[['box',label('InfoBox')],['table',label('Table')],['none',label('None')]]},
    {kind:'select',key:'tableMetrics',label:label('TableMetrics'),defval:settings.tableMetrics,options:[['basic',label('Basic')],['extended',label('Extended')]],when:{key:'summary',equals:'table'}},
    {kind:'number',key:'fontSize',label:label('FontSize'),defval:settings.fontSize,min:8,max:20,step:1},
  ]
}
registerChartType({id:'footprint',get label(){return label('Title')},tickerModifier:false,basePainting:'candles',
  icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2v20M3 5h6v3H3zm12 0h6v3h-6zM2 11h7v3H2zm13 0h5v3h-5zM5 17h4v3H5zm10 0h7v3h-7z"/></svg>',
  settings:{get title(){return label('Title')},get rows(){return footprintSettingRows()},placement:'after-symbol'},dataEngine:()=>new FootprintEngine(),
})

export function footprintNumber(value:number):string{
  if(!Number.isFinite(value))return '—'
  const absolute=Math.abs(value)
  if(absolute>=1e9)return Number((value/1e9).toPrecision(3))+'B'
  if(absolute>=1e6)return Number((value/1e6).toPrecision(3))+'M'
  if(absolute>=1000)return Number((value/1000).toPrecision(3))+'K'
  return String(Number(value.toPrecision(3)))
}
const tier=(value:number,min:number,max:number,gradient:boolean)=>!gradient?.78:max===min?.7:[.18,.37,.6,.88][Math.min(3,Math.floor((value-min)/(max-min)*4))]!
export const FOOTPRINT_STATS='opentrading-footprint-stats'
type Metric={key:string;label:string;value:(footprint:Footprint,bar:ChartBar,previous?:ChartBar,previousFootprint?:Footprint)=>number|undefined;percent?:boolean}
export function footprintMetrics(extended=false):Metric[]{
  const basic:Metric[]=[{key:'volume',label:label('Total'),value:fp=>fp.total},{key:'buy',label:label('Buy'),value:fp=>fp.buyVolume},{key:'sell',label:label('Sell'),value:fp=>fp.sellVolume},{key:'delta',label:label('Delta'),value:fp=>fp.delta}]
  return extended?[...basic,{key:'volumePct',label:label('VolumeChange'),percent:true,value:(fp,bar,previous,p)=>{const volume=p?.total??previous?.volume;return volume?100*(fp.total-volume)/volume:undefined}},{key:'buyPct',label:label('BuyPercent'),percent:true,value:fp=>fp.total?fp.buyVolume/fp.total*100:undefined},{key:'sellPct',label:label('SellPercent'),percent:true,value:fp=>fp.total?fp.sellVolume/fp.total*100:undefined},{key:'deltaPct',label:label('DeltaPercent'),percent:true,value:fp=>fp.total?fp.delta/fp.total*100:undefined},{key:'minDelta',label:label('MinDelta'),value:fp=>fp.minDelta},{key:'maxDelta',label:label('MaxDelta'),value:fp=>fp.maxDelta},{key:'cvd',label:label('Cvd'),value:fp=>fp.cvd},{key:'poc',label:'POC',value:fp=>fp.total?(fp.rows[fp.poc]!.price+fp.rows[fp.poc]!.upper)/2:undefined},{key:'range',label:label('HlRange'),value:(fp,bar)=>bar.high-bar.low}]:basic
}
registerNativeIndicator({type:FOOTPRINT_STATS,get title(){return label('Table')},paneHint:'new',overlay:false,legend:false,reactsToViewport:true,defaultInputs:()=>({}),inputsSchema:()=>[],create(){
  let context:NativeIndicatorContext|undefined,suspended=false,release:(()=>void)|undefined
  const emit=()=>{if(context&&!suspended){const source=footprintChannel(context.data).source;context.emit({paneAxis:'none'});context.pushData(source);context.setStatus(source?.status.loading?'loading':'idle')}}
  return {start(ctx){context=ctx;const channel=footprintChannel(ctx.data);channel.listeners.add(emit);release=()=>channel.listeners.delete(emit);emit()},onBars:emit,onViewport:emit,setInputs:emit,suspend(){suspended=true},resume(){suspended=false;emit()},stop(){release?.();context=undefined}}
}})
registerRendererLayer({id:FOOTPRINT_STATS,placement:'above-data',create:()=>{
  let canvas:HTMLCanvasElement,ctx:CanvasRenderingContext2D|null
  return {mount(element){canvas=element;ctx=element.getContext('2d')},render({data,bars,coords,bounds,theme}){
    if(!ctx)return
    const c=ctx;c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,canvas.width,canvas.height)
    const source=data as FootprintData|undefined;if(!source?.active||source.settings.summary!=='table')return
    const metrics=footprintMetrics(source.settings.tableMetrics==='extended'),height=Math.max(9,bounds.height/metrics.length),fontSize=Math.max(8,Math.min(11,height-2)),header=133,view=coords.visibleLogicalRange(),first=Math.max(0,Math.floor(view.from)-1),last=Math.min(bars.length-1,Math.ceil(view.to)+1),pitch=coords.pxPerBar()
    c.save();c.scale(coords.dpr,coords.dpr);c.beginPath();c.rect(0,bounds.top,coords.width,bounds.height);c.clip();c.font=`${fontSize}px Arial,"Microsoft YaHei",sans-serif`;c.textBaseline='middle'
    c.fillStyle=theme.background;c.globalAlpha=.98;c.fillRect(0,bounds.top,coords.width,bounds.height)
    for(const [index,metric] of metrics.entries()){
      const top=bounds.top+index*height,y=top+height/2;c.globalAlpha=.5;c.strokeStyle=theme.borderColor;c.lineWidth=1;c.beginPath();c.moveTo(0,top);c.lineTo(coords.width,top);c.stroke()
      for(let ordinal=first;ordinal<=last;ordinal++){
        const bar=bars[ordinal] as ChartBar,footprint=source.footprints.get(footprintIdentity(bar)),x=coords.logicalToX(ordinal);if(!footprint||x-pitch/2<header)continue
        const previous=bars[ordinal-1] as ChartBar|undefined,value=metric.value(footprint,bar,previous,previous?source.footprints.get(footprintIdentity(previous)):undefined),text=value===undefined?'—':metric.percent?Number(value.toFixed(1))+'%':footprintNumber(value)
        const display=text+(metric.key==='cvd'&&!footprint.sessionComplete?'*':'')
        if(c.measureText(display).width>pitch-5)continue
        c.globalAlpha=1;c.fillStyle=metric.key.toLowerCase().includes('delta')||metric.key==='cvd'?value!==undefined&&value<0?source.settings.sellColor:source.settings.buyColor:theme.textColor;c.textAlign='center';c.fillText(display,x,y)
      }
      c.globalAlpha=1;c.fillStyle=theme.background;c.fillRect(0,top,header,height);c.fillStyle=theme.textColor;c.textAlign='left';c.fillText(metric.label,8,y)
    }
    c.restore()
  }}
}})
registerRendererLayer({id:'footprint',placement:'above-data',repaintOnCursor:true,create:()=>{
  let canvas:HTMLCanvasElement,ctx:CanvasRenderingContext2D|null
  let zoneBars:readonly unknown[]|undefined,zoneRevision=-1,zoneTail='',zones:ReturnType<typeof footprintZones>=[]
  const extrema=new WeakMap<Footprint,{minBuy:number;maxBuy:number;minSell:number;maxSell:number;minDelta:number;maxDelta:number;minTotal:number;maxTotal:number}>()
  return {mount(element){canvas=element;ctx=element.getContext('2d')},
    modulateBase({priceStyle}){return priceStyle==='footprint'?{candleBodyScale:.09,candleBodyAlpha:.75}:null},
    render({bars,data,coords,scale,bounds,priceStyle,theme,cursor}){
      if(!ctx)return
      const c=ctx;c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,canvas.width,canvas.height)
      if(priceStyle!=='footprint')return
      const source=data as FootprintData|undefined
      if(!source?.active)return
      const visible=coords.visibleLogicalRange();source.onFrame(bars,visible.from,visible.to)
      const first=Math.max(0,Math.floor(visible.from)-1),last=Math.min(bars.length-1,Math.ceil(visible.to)+1),pitch=coords.pxPerBar(),half=Math.max(.5,pitch*.43),gap=Math.min(3,pitch*.08),options=source.settings
      c.save();c.scale(coords.dpr,coords.dpr);c.beginPath();c.rect(0,bounds.top,coords.width,bounds.height);c.clip();c.font=`${options.fontSize}px Arial,"Microsoft YaHei",sans-serif`;c.textBaseline='middle'
      const y=(price:number)=>coords.priceToY(price,scale,bounds)
      if(options.showStacked&&pitch>=8){
        const tail=bars[bars.length-1],tailKey=`${bars.length}:${tail?.time}:${tail?.high}:${tail?.low}`
        if(zoneBars!==bars||zoneRevision!==source.revision||zoneTail!==tailKey){zones=footprintZones(bars as ChartBar[],source.footprints);zoneBars=bars;zoneRevision=source.revision;zoneTail=tailKey}
        for(const zone of zones){if(zone.to<first||zone.from>last)continue
          const left=coords.logicalToX(Math.max(first,zone.from))+(zone.from>=first?half:0),right=coords.logicalToX(Math.min(zone.to,last+1)),top=Math.min(y(zone.high),y(zone.low)),height=Math.abs(y(zone.high)-y(zone.low))
          c.fillStyle=zone.side==='buy'?options.buyColor:options.sellColor;c.globalAlpha=.1;c.fillRect(left,top,Math.max(0,right-left),height);c.globalAlpha=.45;c.strokeStyle=c.fillStyle;c.lineWidth=1;c.strokeRect(left,top,Math.max(0,right-left),height)
        }
      }
      let hovered:{row:FootprintRow;x:number;y:number;complete:boolean}|undefined
      for(let index=first;index<=last;index++){
        const bar=bars[index] as ChartBar,footprint=source.footprints.get(footprintIdentity(bar));if(!footprint)continue
        const x=coords.logicalToX(index),rows=footprint.rows
        let values=extrema.get(footprint)
        if(!values){values={minBuy:Infinity,maxBuy:0,minSell:Infinity,maxSell:0,minDelta:Infinity,maxDelta:0,minTotal:Infinity,maxTotal:0};for(const row of rows){values.minBuy=Math.min(values.minBuy,row.buyVolume);values.maxBuy=Math.max(values.maxBuy,row.buyVolume);values.minSell=Math.min(values.minSell,row.sellVolume);values.maxSell=Math.max(values.maxSell,row.sellVolume);values.minDelta=Math.min(values.minDelta,Math.abs(row.delta));values.maxDelta=Math.max(values.maxDelta,Math.abs(row.delta));values.minTotal=Math.min(values.minTotal,row.total);values.maxTotal=Math.max(values.maxTotal,row.total)}extrema.set(footprint,values)}
        const {minBuy,maxBuy,minSell,maxSell,minDelta,maxDelta,minTotal,maxTotal}=values
        for(const [ordinal,row] of rows.entries()){
          const yy1=y(row.price),yy2=y(row.upper),top=Math.min(yy1,yy2),height=Math.max(1/coords.dpr,Math.abs(yy1-yy2)),center=(yy1+yy2)/2
          if(top>bounds.top+bounds.height||top+height<bounds.top)continue
          const text=(value:number,left:number,width:number)=>{if(height<options.fontSize+1||width<18)return;const valueText=footprintNumber(value);if(c.measureText(valueText).width+3>width)return;c.globalAlpha=1;c.fillStyle=theme.textColor;c.textAlign='center';c.fillText(valueText,left+width/2,center)}
          const cell=(value:number,left:number,width:number,color:string,min:number,max:number,displayValue=value,rightAligned=false)=>{
            if(value===0){if(row.total>0)text(displayValue,left,width);return}
            const actual=options.display==='profile'&&max>0?width*value/max:width
            c.globalAlpha=tier(value,min,max,options.gradient)*(footprint.complete?1:.65);c.fillStyle=color;c.fillRect(rightAligned?left+width-actual:left,top,Math.max(1/coords.dpr,actual),Math.max(1/coords.dpr,height-(height>3?1:0)));text(displayValue,left,width)
          }
          if(options.type==='buySell'||options.type==='ladder'){
            const ladder=options.type==='ladder'
            cell(row.sellVolume,x-half,half-gap,ladder&&row.sellVolume<=row.buyVolume?theme.borderColor:options.sellColor,minSell,maxSell,row.sellVolume,true)
            cell(row.buyVolume,x+gap,half-gap,ladder&&row.buyVolume<=row.sellVolume?theme.borderColor:options.buyColor,minBuy,maxBuy)
          }else if(options.type==='delta')cell(Math.abs(row.delta),x+gap,half-gap,row.delta>=0?options.buyColor:options.sellColor,minDelta,maxDelta,row.delta)
          else cell(row.total,x+gap,half-gap,options.buyColor,minTotal,maxTotal)
          if(options.showPoc&&ordinal===footprint.poc&&footprint.total>0&&pitch>=6){c.globalAlpha=.9;c.strokeStyle=options.pocColor;c.lineWidth=1;c.strokeRect(x-half,top,half*2,height)}
          if(options.showImbalances&&pitch>=10){c.globalAlpha=.95;c.lineWidth=2
            if(row.buyImbalance){c.strokeStyle=options.buyColor;c.beginPath();c.moveTo(x+half+2,top);c.lineTo(x+half+2,top+height);c.stroke()}
            if(row.sellImbalance){c.strokeStyle=options.sellColor;c.beginPath();c.moveTo(x-half-2,top);c.lineTo(x-half-2,top+height);c.stroke()}
          }
          if(cursor&&cursor.x>=x-half&&cursor.x<=x+half&&cursor.y>=top&&cursor.y<=top+height)hovered={row,x:cursor.x,y:cursor.y,complete:footprint.complete}
        }
        if(options.showValueArea&&pitch>=10&&footprint.total>0){c.strokeStyle=options.pocColor;c.globalAlpha=.7;c.lineWidth=1;c.setLineDash([3,2]);c.beginPath();for(const price of [rows[footprint.vaLow]!.price,rows[footprint.vaHigh]!.upper]){c.moveTo(x-half,y(price));c.lineTo(x+half,y(price))}c.stroke();c.setLineDash([])}
        if(options.summary==='box'&&pitch>=58){
          const values=[{text:'Σ '+footprintNumber(footprint.total),color:theme.textColor},{text:'Δ '+footprintNumber(footprint.delta),color:footprint.delta>=0?options.buyColor:options.sellColor},{text:label('Buy')+' '+footprintNumber(footprint.buyVolume),color:options.buyColor},{text:label('Sell')+' '+footprintNumber(footprint.sellVolume),color:options.sellColor}],columns=values.every(value=>c.measureText(value.text).width<half-3)?2:1,lines=4/columns,height=lines*14+1,width=half*2,bottom=Math.max(bounds.top+12,Math.min(bounds.top+bounds.height-height+7,Math.max(y(bar.low),y(bar.high))+13))
          c.globalAlpha=.9;c.fillStyle=theme.background;c.fillRect(x-half,bottom-7,width,height);c.textAlign='center';c.globalAlpha=1
          for(const [index,value] of values.entries()){c.fillStyle=value.color;if(c.measureText(value.text).width<=width/columns-2)c.fillText(value.text,x-half+(index%columns+.5)*width/columns,bottom+Math.floor(index/columns)*14)}
        }
      }
      if(hovered){
        const row=hovered.row,lines=[`${row.price} – ${row.upper}`,`${label('Sell')} ${footprintNumber(row.sellVolume)}   ${label('Buy')} ${footprintNumber(row.buyVolume)}`,`${label('Delta')} ${footprintNumber(row.delta)}   Σ ${footprintNumber(row.total)}`,...(!hovered.complete?[label('Partial')]:[])]
        const width=Math.max(...lines.map(line=>c.measureText(line).width))+18,height=lines.length*17+10,left=Math.max(2,Math.min(coords.width-width-2,hovered.x+14)),top=Math.max(bounds.top+2,Math.min(bounds.top+bounds.height-height-2,hovered.y-height-10))
        c.globalAlpha=.97;c.fillStyle=theme.background;c.fillRect(left,top,width,height);c.globalAlpha=.7;c.strokeStyle=theme.borderColor;c.lineWidth=1;c.strokeRect(left,top,width,height);c.globalAlpha=1;c.fillStyle=theme.textColor;c.textAlign='left';for(const [index,line] of lines.entries())c.fillText(line,left+9,top+13+index*17)
      }
      c.restore()
    },
  }
}})
