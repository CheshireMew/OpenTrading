import {registerChartType,registerRendererLayer,registerNativeIndicator,type SettingsRowDescriptor,type RendererLayerDefinition,type NativeIndicatorContext} from '@luxalgo/vela/plugin'
import type {InputSchema} from '@luxalgo/vela'
import {TpoEngine,tpoChannel,type TpoData,type TpoHit} from './tpoEngine'
import {TPO_DEFAULTS,TPO_BLOCKS,type TpoProfile} from './tpo.mjs'
import {footprintNumber} from './footprintChart'
import type {ChartBar} from './api'
import {cw,formatDate} from './locale'
const label=(key:string)=>cw('tpo'+key),number=(key:string,min:number,max:number,when?:any):SettingsRowDescriptor=>({kind:'number',key,label:label(key),defval:Number(TPO_DEFAULTS[key]),min,max,step:1,when})
const toggle=(key:string,when?:any):SettingsRowDescriptor=>({kind:'toggle',key,label:label(key),defval:!!TPO_DEFAULTS[key],when})
export const TPO_STATS='opentrading-tpo-stats'
export function tpoSettingRows():SettingsRowDescriptor[]{
  const daily=[{key:'periodUnit',equals:'d'},{key:'periodCount',equals:1}],rows:SettingsRowDescriptor[]=[
    {kind:'heading',label:label('Title')},number('periodCount',1,365),{kind:'select',key:'periodUnit',label:label('periodUnit'),defval:'d',options:[['d',label('Days')],['w',label('Weeks')],['M',label('Months')]]},
    {kind:'select',key:'blockSize',label:label('blockSize'),defval:'30m',options:TPO_BLOCKS},{kind:'select',key:'rowSize',label:label('rowSize'),defval:'auto',options:[['auto',label('Auto')],['manual',label('Manual')]]},number('ticksPerRow',1,1e9,{key:'rowSize',equals:'manual'}),number('valueAreaPct',1,100),
    {kind:'select',key:'session',label:label('session'),defval:'all',options:['all','each','regular','pre','post','custom'].map(value=>[value,label('Session_'+value)] as const),when:daily},number('sessionCount',1,5,[...daily,{key:'session',equals:'custom'}]),
  ]
  for(let index=1;index<=5;index++)rows.push({kind:'row',label:cw('tpoSessionN',{index}),when:[...daily,{key:'session',equals:'custom'},{key:'sessionCount',anyOf:Array.from({length:6-index},(_,i)=>i+index)}],controls:[{kind:'number',key:`session${index}StartHour`,label:label('StartHour'),defval:Number(TPO_DEFAULTS[`session${index}StartHour`]),min:0,max:23,step:1},{kind:'hint',text:':'},{kind:'number',key:`session${index}StartMinute`,label:label('StartMinute'),defval:Number(TPO_DEFAULTS[`session${index}StartMinute`]),min:0,max:59,step:1},{kind:'hint',text:'–'},{kind:'number',key:`session${index}EndHour`,label:label('EndHour'),defval:Number(TPO_DEFAULTS[`session${index}EndHour`]),min:0,max:24,step:1},{kind:'hint',text:':'},{kind:'number',key:`session${index}EndMinute`,label:label('EndMinute'),defval:Number(TPO_DEFAULTS[`session${index}EndMinute`]),min:0,max:59,step:1}]})
  rows.push({kind:'heading',label:label('Appearance')},...['letters','blocks','expanded'].map(key=>toggle(key)),number('outsideOpacity',0,100),number('fontSize',8,20),...['colorA','colorZ','colorLowerA','colorLowerZ'].map(key=>({kind:'color',key,label:label(key),defval:String(TPO_DEFAULTS[key])} as SettingsRowDescriptor)),{kind:'heading',label:label('Lines')})
  for(const kind of ['Poc','Vah','Val','PoorHigh','PoorLow','SinglePrints'])rows.push(toggle('show'+kind),{kind:'select',key:'extend'+kind,label:label('Extend'),defval:String(TPO_DEFAULTS['extend'+kind]),options:[['none',label('NoExtension')],['untilTouch',label('UntilTouch')],['forever',label('Forever')]],when:{key:'show'+kind,equals:true}})
  rows.push(...['showMidpoint','showOpen','showClose','showIb'].map(key=>toggle(key)),number('ibBlocks',1,1000,{key:'showIb',equals:true}),{kind:'heading',label:label('Volume')},toggle('showVolume'),...['volumeValues','volumePoc','volumeVah','volumeVal'].map(key=>toggle(key,{key:'showVolume',equals:true})),{kind:'select',key:'volumePlacement',label:label('volumePlacement'),defval:'right',options:[['left',label('Left')],['right',label('Right')]],when:{key:'showVolume',equals:true}},...['volumeColor','volumeVaColor'].map(key=>({kind:'color',key,label:label(key),defval:String(TPO_DEFAULTS[key]),when:{key:'showVolume',equals:true}} as SettingsRowDescriptor)),{kind:'heading',label:label('PriceLine')},{kind:'select',key:'lineSource',label:label('lineSource'),defval:'close',options:['close','open','high','low','hl2','hlc3','ohlc4']},{kind:'color',key:'lineColor',label:label('lineColor'),defval:TPO_DEFAULTS.lineColor},number('lineWidth',1,5),{kind:'heading',label:label('Summary')},toggle('summary'),...tpoMetrics().map(metric=>toggle('summary'+metric.key,{key:'summary',equals:true})))
  return rows
}
registerChartType({id:'tpo',get label(){return label('Title')},tickerModifier:false,basePainting:'none',icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 3h5v4H3zm0 7h5v4H3zm0 7h5v4H3zm8-14h5v4h-5zm0 7h5v4h-5zm8 0h3v4h-3z"/></svg>',settings:{get title(){return label('Title')},get rows(){return tpoSettingRows()},layout:'grouped',placement:'after-symbol'},dataEngine:()=>new TpoEngine()})
function nativeSchema():InputSchema[]{
  const result:InputSchema[]=[];let group='TPO'
  for(const row of tpoSettingRows()){
    if(row.kind==='heading'){group=row.label;continue}
    if(row.kind==='number'||row.kind==='toggle'||row.kind==='color'||row.kind==='select'){if(row.key.startsWith('summary'))continue;result.push({key:row.key,title:row.label,group,type:row.kind==='toggle'?'bool':row.kind==='color'?'color':row.kind==='number'?'int':'string',defval:row.defval,...row.kind==='number'?{min:row.min,max:row.max,step:row.step}:{},...row.kind==='select'?{options:row.options.map(option=>typeof option==='string'?option:option[0])}:{},when:row.when} as InputSchema)}
    if(row.kind==='row')for(const control of row.controls)if(control.kind==='number')result.push({key:control.key,title:row.label+' · '+control.label,group,inline:row.label,type:'int',defval:control.defval,min:control.min,max:control.max,step:control.step,when:row.when} as InputSchema)
  }
  return result
}
for(const [type,session] of [['tpo-periodic','all'],['tpo-session','regular']] as const)registerNativeIndicator({type,get title(){return label(type==='tpo-periodic'?'Periodic':'SessionStudy')},overlay:true,multiInstance:true,paneHint:'price',reactsToViewport:true,defaultInputs:()=>({...Object.fromEntries(Object.entries(TPO_DEFAULTS).filter(([,value])=>['number','boolean','string'].includes(typeof value))),session,summary:false}),inputsSchema:nativeSchema,create(){
  let engine:TpoEngine|undefined
  return {start(context,inputs){context.emit({series:[]});engine=new TpoEngine(context.id);engine.onSettings(inputs);engine.start({symbol:context.symbol,timeframe:context.timeframe,live:context.live,session:context.session,bars:()=>context.bars(),data:context.data,pushData:data=>{context.pushData(data);context.setStatus((data as TpoData).status.loading?'loading':'idle')},pushPending(){}})},setInputs(inputs){engine?.onSettings(inputs)},onBars(){engine?.onBars()},onViewport(){engine?.onViewport()},suspend(){engine?.suspend()},resume(){engine?.resume()},stop(){engine?.stop()}}
}})
type Metric={key:string;title:string;value:(profile:TpoProfile)=>number}
export function tpoMetrics():Metric[]{return [
  {key:'HlRange',title:label('HlRange'),value:p=>p.high-p.low},{key:'VaRange',title:label('VaRange'),value:p=>p.rows[p.vaHigh]!.upper-p.rows[p.vaLow]!.price},{key:'Vah',title:'VAH',value:p=>p.rows[p.vaHigh]!.upper},{key:'Val',title:'VAL',value:p=>p.rows[p.vaLow]!.price},{key:'Poc',title:'POC',value:p=>(p.rows[p.poc]!.price+p.rows[p.poc]!.upper)/2},{key:'TotalVolume',title:label('TotalVolume'),value:p=>p.totalVolume},{key:'TotalTpo',title:label('TotalTpo'),value:p=>p.totalTpo},{key:'AbovePoc',title:label('AbovePoc'),value:p=>p.abovePoc},{key:'BelowPoc',title:label('BelowPoc'),value:p=>p.belowPoc},{key:'Rotation',title:label('Rotation'),value:p=>p.rotation},{key:'IbHigh',title:label('IbHigh'),value:p=>p.ibHigh},{key:'IbLow',title:label('IbLow'),value:p=>p.ibLow},{key:'IbRange',title:label('IbRange'),value:p=>p.ibHigh-p.ibLow},
]}
registerNativeIndicator({type:TPO_STATS,get title(){return label('Summary')},overlay:false,legend:false,paneHint:'new',reactsToViewport:true,defaultInputs:()=>({}),inputsSchema:()=>[],create(){
  let context:NativeIndicatorContext|undefined,release:(()=>void)|undefined,suspended=false
  const emit=()=>{if(context&&!suspended){context.emit({paneAxis:'none'});context.pushData(tpoChannel(context.data).source)}}
  return {start(ctx){context=ctx;const channel=tpoChannel(ctx.data);channel.listeners.add(emit);release=()=>channel.listeners.delete(emit);emit()},onBars:emit,onViewport:emit,setInputs:emit,suspend(){suspended=true},resume(){suspended=false;emit()},stop(){release?.();context=undefined}}
}})
registerRendererLayer({id:TPO_STATS,placement:'above-data',create:()=>{let canvas:HTMLCanvasElement,ctx:CanvasRenderingContext2D|null;return {mount(element){canvas=element;ctx=element.getContext('2d')},render({data,coords,bounds,theme}){
  if(!ctx)return;const c=ctx;c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,canvas.width,canvas.height);const source=data as TpoData|undefined;if(!source?.active||!source.settings.summary)return
  const metrics=tpoMetrics().filter(metric=>source.settings['summary'+metric.key]!==false),height=bounds.height/Math.max(1,metrics.length),header=126
  c.save();c.scale(coords.dpr,coords.dpr);c.beginPath();c.rect(0,bounds.top,coords.width,bounds.height);c.clip();c.fillStyle=theme.background;c.fillRect(0,bounds.top,coords.width,bounds.height);c.font=`${Math.min(11,Math.max(8,height-2))}px Arial,"Microsoft YaHei",sans-serif`;c.textBaseline='middle'
  for(const [index,metric] of metrics.entries()){
    const y=bounds.top+(index+.5)*height;c.strokeStyle=theme.borderColor;c.globalAlpha=.5;c.beginPath();c.moveTo(0,y-height/2);c.lineTo(coords.width,y-height/2);c.stroke();c.globalAlpha=1
    for(const profile of source.profiles){const left=coords.timeToX(profile.from),right=coords.timeToX(profile.to),text=footprintNumber(metric.value(profile))+(profile.coverageComplete?'':'*');if(right<header||left>coords.width||c.measureText(text).width>right-left-8)continue;c.fillStyle=theme.textColor;c.textAlign='center';c.fillText(text,(left+right)/2,y)}
    c.fillStyle=theme.background;c.fillRect(0,y-height/2,header,height);c.fillStyle=theme.textColor;c.textAlign='left';c.fillText(metric.title,7,y)
  }c.restore()
}}}})
function color(from:string,to:string,fraction:number){const rgb=(hex:string)=>/^#[\da-f]{6}$/i.test(hex)?[1,3,5].map(index=>parseInt(hex.slice(index,index+2),16)):[120,140,160],a=rgb(from),b=rgb(to);return `rgb(${a.map((v,i)=>Math.round(v+(b[i]!-v)*fraction)).join(',')})`}
function layer(id:string,main:boolean):RendererLayerDefinition{return {id,placement:'above-data',repaintOnCursor:true,create(){
  let canvas:HTMLCanvasElement,ctx:CanvasRenderingContext2D|null,source:TpoData|undefined
  let hits:{left:number;right:number;top:number;bottom:number;profile:TpoProfile;row:number;pitch:number;expanded:boolean}[]=[]
  const hit=(x:number,y:number):TpoHit|undefined=>{const entry=[...hits].reverse().find(item=>x>=item.left&&x<item.right&&y>=item.top&&y<item.bottom);if(!entry)return;const column=Math.floor((x-entry.left)/entry.pitch),block=entry.expanded?column:entry.profile.rows[entry.row]!.blocks[column];return {profile:entry.profile.id,block,price:entry.profile.rows[entry.row]!.price}}
  return {mount(element){canvas=element;ctx=element.getContext('2d')},render({data,bars,coords,bounds,scale,theme,priceStyle,cursor}){
    if(!ctx)return;const c=ctx;c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,canvas.width,canvas.height);source=data as TpoData|undefined;hits=[]
    if(!source?.active||main&&priceStyle!=='tpo')return
    source.hit=hit;const options=source.settings,visible=coords.visibleLogicalRange();source.onFrame(bars,visible.from,visible.to)
    const y=(price:number)=>coords.priceToY(price,scale,bounds),x=(time:number)=>coords.timeToX(time),labels:{x:number;y:number;text:string}[]=[]
    c.save();c.scale(coords.dpr,coords.dpr);c.beginPath();c.rect(0,bounds.top,coords.width,bounds.height);c.clip();c.textBaseline='middle';c.font=`${options.fontSize}px monospace`
    if(main){const from=Math.max(0,Math.floor(visible.from)-1),to=Math.min(bars.length-1,Math.ceil(visible.to)+1),value=(bar:any)=>options.lineSource==='hl2'?(bar.high+bar.low)/2:options.lineSource==='hlc3'?(bar.high+bar.low+bar.close)/3:options.lineSource==='ohlc4'?(bar.open+bar.high+bar.low+bar.close)/4:bar[options.lineSource];c.strokeStyle=options.lineColor;c.lineWidth=options.lineWidth;c.globalAlpha=.65;c.beginPath();for(let i=from;i<=to;i++){const bar=bars[i]!,px=coords.logicalToX(i),py=y(value(bar));if(i===from)c.moveTo(px,py);else c.lineTo(px,py)}c.stroke()}
    for(const [ordinal,profile] of source.profiles.entries()){
      const left=x(profile.from)+2,right=Math.min(x(profile.to),source.profiles[ordinal+1]?x(source.profiles[ordinal+1]!.from):Infinity)-5;if(right<0||left>coords.width||right<=left)continue
      const span=right-left,volumeWidth=options.showVolume&&profile.totalVolume>0?Math.min(90,span*.2):0,columns=options.expanded?profile.blocks.length:profile.maxCount,pitch=Math.max(.3,Math.min(16,(span-volumeWidth-5)/Math.max(1,columns))),base=left+(options.volumePlacement==='left'?volumeWidth+3:0),end=base+columns*pitch,volumeLeft=options.volumePlacement==='left'?left:end+3
      const marker=(price:number,text:string,from=base,to=end)=>{const py=y(price);if(py<bounds.top-1||py>bounds.top+bounds.height+1)return;c.globalAlpha=.8;c.strokeStyle=theme.textColor;c.lineWidth=1;c.beginPath();c.moveTo(from,py);c.lineTo(to,py);c.stroke();labels.push({x:Math.min(coords.width-32,to+3),y:py,text})}
      for(const [index,row] of profile.rows.entries()){
        const top=Math.min(y(row.price),y(row.upper)),height=Math.max(1/coords.dpr,Math.abs(y(row.upper)-y(row.price))),inside=index>=profile.vaLow&&index<=profile.vaHigh
        if(top+height<bounds.top||top>bounds.top+bounds.height)continue
        const letters=options.letters&&pitch>=options.fontSize*.65&&height>=options.fontSize+1,paint=options.blocks||options.letters&&!letters
        for(const [column,blockIndex] of row.blocks.entries()){
          const block=profile.blocks[blockIndex]!,cx=base+(options.expanded?blockIndex:column)*pitch,tone=blockIndex%52,fraction=(tone%26)/25,fill=color(tone<26?options.colorA:options.colorLowerA,tone<26?options.colorZ:options.colorLowerZ,fraction)
          if(cx+pitch<0||cx>coords.width)continue;c.globalAlpha=(inside?.8:options.outsideOpacity/100)*(main?1:.8);if(paint){c.fillStyle=fill;c.fillRect(cx,top,Math.max(.3,pitch-.6),Math.max(1/coords.dpr,height-.6))}
          if(letters){c.globalAlpha=inside?1:.75;c.fillStyle=options.blocks?'#fff':theme.textColor;c.textAlign='center';c.fillText(block.letter,cx+pitch/2,top+height/2)}
        }
        hits.push({left:base,right:end,top,bottom:top+height,profile,row:index,pitch,expanded:options.expanded})
        if(index===profile.poc&&options.showPoc){c.globalAlpha=.8;c.strokeStyle=theme.textColor;c.lineWidth=1;c.strokeRect(base,top,end-base,height)}
        if(volumeWidth&&row.volume>0){const width=row.volume/profile.maxVolume*volumeWidth;c.fillStyle=index>=profile.volumeVaLow&&index<=profile.volumeVaHigh?options.volumeVaColor:options.volumeColor;c.globalAlpha=.65;c.fillRect(volumeLeft+(options.volumePlacement==='right'?0:volumeWidth-width),top,width,Math.max(1/coords.dpr,height-.6));if(options.volumeValues&&height>=11&&width>28){c.fillStyle=theme.textColor;c.globalAlpha=1;c.font='10px Arial';c.textAlign='left';c.fillText(footprintNumber(row.volume),volumeLeft+2,top+height/2);c.font=`${options.fontSize}px monospace`}}
      }
      if(options.showPoc)marker((profile.rows[profile.poc]!.price+profile.rows[profile.poc]!.upper)/2,'POC')
      if(options.showVah)marker(profile.rows[profile.vaHigh]!.upper,'VAH');if(options.showVal)marker(profile.rows[profile.vaLow]!.price,'VAL')
      if(options.showPoorHigh&&profile.poorHigh)marker(profile.high,'PH');if(options.showPoorLow&&profile.poorLow)marker(profile.low,'PL')
      if(options.showMidpoint)marker((profile.low+profile.high)/2,'MID');if(options.showOpen)marker(profile.open,'O');if(options.showClose)marker(profile.close,'C')
      if(options.showIb){c.globalAlpha=.85;c.strokeStyle=theme.textColor;c.setLineDash(profile.ibComplete?[]:[2,2]);c.beginPath();c.moveTo(base-4,y(profile.ibLow));c.lineTo(base-4,y(profile.ibHigh));c.moveTo(base-6,y(profile.ibLow));c.lineTo(base-2,y(profile.ibLow));c.moveTo(base-6,y(profile.ibHigh));c.lineTo(base-2,y(profile.ibHigh));c.stroke();c.setLineDash([])}
      if(options.showSinglePrints)for(const single of profile.singlePrints){c.globalAlpha=.1;c.fillStyle=theme.textColor;c.fillRect(base,y(single.high),Math.max(1,end-base),Math.max(1,Math.abs(y(single.high)-y(single.low))))}
      if(volumeWidth){if(options.volumePoc)marker((profile.rows[profile.volumePoc]!.price+profile.rows[profile.volumePoc]!.upper)/2,'VPOC',volumeLeft,volumeLeft+volumeWidth);if(options.volumeVah)marker(profile.rows[profile.volumeVaHigh]!.upper,'VVAH',volumeLeft,volumeLeft+volumeWidth);if(options.volumeVal)marker(profile.rows[profile.volumeVaLow]!.price,'VVAL',volumeLeft,volumeLeft+volumeWidth)}
    }
    for(const level of source.levels){const from=x(level.from),to=Number.isFinite(level.to)?x(level.to):coords.width;if(to<0||from>coords.width)continue;c.strokeStyle=theme.textColor;c.globalAlpha=.55;c.setLineDash([3,3]);c.lineWidth=1;c.beginPath();c.moveTo(from,y(level.price));c.lineTo(to,y(level.price));c.stroke();c.setLineDash([]);if(level.upper){c.globalAlpha=.06;c.fillStyle=theme.textColor;c.fillRect(from,y(level.upper),to-from,Math.abs(y(level.price)-y(level.upper)))}}
    c.globalAlpha=1;c.fillStyle=theme.textColor;c.font='10px Arial';c.textAlign='left';const used:{x:number;y:number}[]=[];for(const item of labels)if(!used.some(old=>Math.abs(old.x-item.x)<45&&Math.abs(old.y-item.y)<12)){c.fillText(item.text,item.x,item.y);used.push(item)}
    const hovered=cursor?hit(cursor.x,cursor.y):undefined
    if(hovered&&cursor){const profile=source.profiles.find(profile=>profile.id===hovered.profile)!,row=profile.rows.find(row=>row.price===hovered.price)!,block=hovered.block==null?undefined:profile.blocks[hovered.block],text=`${row.price}–${row.upper} · TPO ${row.blocks.length} · V ${footprintNumber(row.volume)}`,second=block?block.letter+' · '+formatDate(block.time,false,source.timezone):'',width=Math.max(c.measureText(text).width,c.measureText(second).width)+14,left=Math.max(2,Math.min(coords.width-width-2,cursor.x+15)),top=Math.max(bounds.top+2,Math.min(bounds.top+bounds.height-(second?42:25),cursor.y+14));c.fillStyle=theme.background;c.globalAlpha=.95;c.fillRect(left,top,width,second?40:23);c.globalAlpha=1;c.strokeStyle=theme.borderColor;c.strokeRect(left,top,width,second?40:23);c.fillStyle=theme.textColor;c.fillText(text,left+7,top+11);if(second)c.fillText(second,left+7,top+28)}
    c.restore()
  },destroy(){if(source?.hit===hit)source.hit=undefined;hits=[]}}
}}}
registerRendererLayer(layer('tpo',true));registerRendererLayer(layer('tpo-periodic',false));registerRendererLayer(layer('tpo-session',false))
