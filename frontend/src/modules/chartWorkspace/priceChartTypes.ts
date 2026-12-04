import type {OHLCV} from '@luxalgo/vela'
import {registerChartType,registerRendererLayer,type ChartTypeDefinition,type SettingsRowDescriptor} from '@luxalgo/vela/plugin'
import {PriceChartSeries,priceChartTypes,type PriceChartType,type PriceChartOptions,type PriceChartBar,type PriceChartResult} from './priceCharts.mjs'
import type {ChartBar} from './api'
import {cw} from './locale'
import {backendTimeframe,isTickTimeframe} from './intervals.mjs'

export type PriceChartStatus={type:PriceChartType;error?:string;boxSize?:number;sourceCount?:number;pendingVolume?:number;estimatedPath?:boolean;repaints?:boolean}
export type PriceTimeline={logicalRange:{from:number;to:number};viewport:{barSpacing:number;rightOffset:number};restore:(viewport:PriceTimeline['viewport'])=>void;frame:(count?:number)=>void;pointAt:(logical:number,price:number)=>{time:number;price:number;barKey?:string;barOffset?:number};pointLogical:(point:{time:number;price:number;barKey?:string;barOffset?:number})=>number}
type ResampleContext={owner:object;market:{symbol?:string;timeframe?:string};symbolInfo?:{mintick?:number;session?:string;type?:string};settings:PriceChartOptions;bar?:ChartBar;status:(status:PriceChartStatus)=>void}
type SeriesCache={series:PriceChartSeries;stamp:string;head?:number;length:number;tail?:number}
const cache=new WeakMap<object,SeriesCache>()
export const isPriceChart=(style:unknown):style is PriceChartType=>priceChartTypes.includes(style as PriceChartType)
const title=(type:PriceChartType)=>cw(`priceChart${{renko:'Renko',range:'Range',linebreak:'LineBreak',kagi:'Kagi',pnf:'Pnf'}[type]}`)
export function priceChartSettingRows(type:PriceChartType):SettingsRowDescriptor[]{
  const all:SettingsRowDescriptor[]=[]
  if(!['range','linebreak'].includes(type))all.push(
    {kind:'select',key:'method',label:cw('priceChartMethod'),defval:'atr',options:[['traditional',cw('priceChartTraditional')],['atr','ATR'],['percentage',cw('priceChartPercentage')]]},
    {kind:'number',key:'boxSize',label:cw('priceChartBox'),defval:1,min:.00000001,step:.01,when:{key:'method',equals:'traditional'}},
    {kind:'number',key:'atrLength',label:cw('priceChartAtrLength'),defval:14,min:1,max:10000,step:1,when:{key:'method',equals:'atr'}},
    {kind:'number',key:'percentage',label:cw('priceChartPercentage'),defval:1,min:.000001,max:100,step:.1,when:{key:'method',equals:'percentage'}},
    {kind:'select',key:'source',label:cw('priceChartSource'),defval:'close',options:[['close',cw('priceChartClose')],['ohlc','OHLC']]},
  )
  if(type==='range')all.push(
    {kind:'number',key:'rangeTicks',label:cw('priceChartRangeTicks'),defval:10,min:1,max:100000000,step:1},
    {kind:'toggle',key:'phantom',label:cw('priceChartPhantom'),defval:false},
  )
  if(type==='linebreak')all.push({kind:'number',key:'lines',label:cw('priceChartLines'),defval:3,min:1,max:10000,step:1})
  if(type==='pnf')all.push({kind:'number',key:'reversal',label:cw('priceChartReversal'),defval:3,min:1,max:10000,step:1})
  return all
}
function resample(type:PriceChartType,raw:readonly OHLCV[],context:ResampleContext):OHLCV[]{
  if(isTickTimeframe(context.market.timeframe)&&type!=='range'){context.status({type,error:'tickChartTypeUnavailable'});return[]}
  const tickSize=Number(context.symbolInfo?.mintick),tf=backendTimeframe(context.market.timeframe??'60')
  // Intraday session closures are legitimate. Continuous feeds must have a complete
  // source interval; provider backfill can recover an interrupted stream.
  const continuous=context.symbolInfo?.session==='24x7'&&!/:(?:alpha|web3):/.test(context.market.symbol??'')
  const options:PriceChartOptions={method:['range','linebreak'].includes(type)?'traditional':'atr',...context.settings,type,tickSize:tickSize>0?tickSize:.01,...(continuous?{timeframe:tf}:{})}
  const stamp=JSON.stringify([context.market.symbol,tf,options])
  let entry=cache.get(context.owner)
  try{
    if(!entry||entry.stamp!==stamp){entry={series:new PriceChartSeries(options),stamp,length:0};cache.set(context.owner,entry)}
    // An observed next interval seals the last available projection without
    // inventing a later price. An eventual provider correction still replaces it.
    const source=(raw as ChartBar[]).map((bar,index)=>bar.closed===false&&index+1<raw.length&&bar.closeTime<=raw[index+1]!.time?{...bar,closed:true}:bar)
    const previous=entry.series.raw[entry.series.raw.length-1],last=source[source.length-1]
    let value:PriceChartResult
    const incremental=!isTickTimeframe(tf)&&context.bar&&entry.head===source[0]?.time&&entry.tail===previous?.time&&
      (entry.length===source.length&&previous?.time===last?.time||entry.length+1===source.length&&previous?.time===source[source.length-2]?.time)
    if(incremental){
      // Advancing to the next source period finalizes the preceding projection.
      if(previous?.closed===false&&last!.time>previous.time&&previous.closeTime<=last!.time)entry.series.update({...previous,closed:true})
      value=entry.series.update(last!)
    }else value=entry.series.replace(source)
    entry.head=source[0]?.time;entry.length=source.length;entry.tail=last?.time
    context.status({type,boxSize:value.boxSize,sourceCount:value.sourceCount,pendingVolume:value.pendingVolume,estimatedPath:value.estimatedPath,repaints:value.repaints})
    return value.bars
  }catch(error){
    context.status({type,error:error instanceof Error?error.message:String(error)})
    return []
  }
}
for(const type of priceChartTypes){
  registerChartType({id:type,get label(){return title(type)},tickerModifier:false,basePainting:'none',
    icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 18h5v-5h5V8h5V3h3M3 13h5v5h5v-5h5V8h3"/></svg>',
    settings:{get title(){return title(type)},get rows(){return priceChartSettingRows(type)},placement:'after-symbol'},
    resampleBars:(raw:readonly OHLCV[],context:ResampleContext)=>resample(type,raw,context),
  } as ChartTypeDefinition&{resampleBars:typeof resample extends (type:PriceChartType,...rest:infer R)=>unknown?(...args:R)=>OHLCV[]:never})
}

registerRendererLayer({id:'opentrading-price-charts',placement:'above-data',create:()=>{
  let canvas:HTMLCanvasElement,context:CanvasRenderingContext2D|null
  return {mount(element){canvas=element;context=element.getContext('2d')},render({bars,coords,bounds,scale,theme,priceStyle,data}){
    if(!context)return
    const ctx=context;ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height)
    if(!isPriceChart(priceStyle))return
    const colors=typeof data==='function'?data() as Map<string|number,string>:undefined
    const range=coords.visibleLogicalRange(),first=Math.max(0,Math.floor(range.from)-1),last=Math.min(bars.length-1,Math.ceil(range.to)+1)
    ctx.save();ctx.scale(coords.dpr,coords.dpr);ctx.beginPath();ctx.rect(0,bounds.top,coords.width,bounds.height);ctx.clip()
    const pitch=coords.pxPerBar(),half=Math.max(.35,Math.min(pitch*.4,(pitch-1)/2))
    const y=(price:number)=>coords.priceToY(price,scale,bounds)
    for(let i=first;i<=last;i++){
      const bar=bars[i] as PriceChartBar,x=coords.logicalToX(i),up=bar.close>=bar.open,color=colors?.get(bar.key)??colors?.get(bar.time)??(up?theme.upColor:theme.downColor)
      ctx.globalAlpha=bar.phantom?.3:bar.projection?.5:1;ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=1
      if(priceStyle==='kagi'){
        const prev=bars[i-1];if(prev){ctx.lineWidth=bar.segments?.[0]?.yang?3:1;ctx.strokeStyle=bar.segments?.[0]?.yang?theme.upColor:theme.downColor;ctx.beginPath();ctx.moveTo(coords.logicalToX(i-1),y(bar.open));ctx.lineTo(x,y(bar.open));ctx.stroke()}
        for(const segment of bar.segments??[]){ctx.strokeStyle=segment.yang?theme.upColor:theme.downColor;ctx.lineWidth=segment.yang?3:1;ctx.beginPath();ctx.moveTo(x,y(segment.from));ctx.lineTo(x,y(segment.to));ctx.stroke()}
      }else if(priceStyle==='pnf'){
        const count=bar.boxes??1,box=bar.boxSize
        // Below one device pixel per box, draw the column envelope. Otherwise
        // preserve the count without allocating a point for every historical box.
        const boxPixels=box?Math.abs(y(bar.open+box)-y(bar.open)):0
        if(count>20000||boxPixels*coords.dpr<1){ctx.lineWidth=Math.max(1,half*1.5);ctx.beginPath();ctx.moveTo(x,y(bar.low));ctx.lineTo(x,y(bar.high));ctx.stroke()}
        else for(let j=0;j<count;j++){
          const price=bar.open+(up?1:-1)*box*j,top=y(price+box*.4),bottom=y(price-box*.4),cy=(top+bottom)/2,ry=Math.max(.5,Math.abs(bottom-top)/2)
          ctx.beginPath();if(up){ctx.moveTo(x-half,cy-ry);ctx.lineTo(x+half,cy+ry);ctx.moveTo(x-half,cy+ry);ctx.lineTo(x+half,cy-ry)}else ctx.ellipse(x,cy,half,ry,0,0,Math.PI*2);ctx.stroke()
        }
      }else{
        const top=Math.min(y(bar.open),y(bar.close)),height=Math.max(1/coords.dpr,Math.abs(y(bar.open)-y(bar.close)))
        if(priceStyle==='range'){ctx.beginPath();ctx.moveTo(x,y(bar.high));ctx.lineTo(x,y(bar.low));ctx.stroke()}
        if(bar.phantom){ctx.setLineDash([2,2]);ctx.strokeRect(x-half,top,half*2,height);ctx.setLineDash([])}
        else ctx.fillRect(x-half,top,half*2,height)
      }
    }
    ctx.restore()
  }}
}})
