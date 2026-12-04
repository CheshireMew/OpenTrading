/** Time-price opportunities count visits by time block, independently of volume. */
import {periodDuration} from './intervals.mjs'
export const TPO_BLOCKS=['5m','10m','15m','30m','1h','2h','4h']
export const TPO_DEFAULTS=Object.freeze({periodCount:1,periodUnit:'d',blockSize:'30m',rowSize:'auto',ticksPerRow:1,valueAreaPct:70,session:'all',sessionCount:1,ibBlocks:2,letters:true,blocks:true,expanded:false,outsideOpacity:35,summary:false,showPoc:true,showVah:true,showVal:true,showPoorHigh:true,showPoorLow:true,showSinglePrints:true,showMidpoint:false,showOpen:false,showClose:false,showIb:true,extendPoc:'untilTouch',extendVah:'none',extendVal:'none',extendPoorHigh:'none',extendPoorLow:'none',extendSinglePrints:'none',showVolume:true,volumeValues:false,volumePoc:true,volumeVah:false,volumeVal:false,volumePlacement:'right',volumeColor:'#44618b',volumeVaColor:'#6b93ce',colorA:'#168a79',colorZ:'#5f9be0',colorLowerA:'#d5b559',colorLowerZ:'#d16491',lineColor:'#76869d',lineWidth:1,lineSource:'close',fontSize:11,...Object.fromEntries(['HlRange','VaRange','Vah','Val','Poc','TotalVolume','TotalTpo','AbovePoc','BelowPoc','Rotation','IbHigh','IbLow','IbRange'].map(key=>['summary'+key,true])),...Object.fromEntries(Array.from({length:5},(_,index)=>index+1).flatMap(index=>[[`session${index}StartHour`,index===1?9:0],[`session${index}StartMinute`,index===1?30:0],[`session${index}EndHour`,index===1?16:24],[`session${index}EndMinute`,0]]))})
const finite=value=>typeof value==='number'&&Number.isFinite(value)
const nearest=value=>Number(value.toPrecision(15)),slot=(price,step)=>Math.floor(price/step+1e-8)
const DAY=86400000,MINUTE=60000,formatters=new Map(),localCache=new Map()
const array=value=>typeof value==='string'?JSON.parse(value):value??[]
export function tpoSettings(value={}){
  const result={...TPO_DEFAULTS,...value}
  const numeric=(key,min,max,integer=false)=>{const number=Number(result[key]);if(!finite(number)||number<min||number>max||integer&&!Number.isInteger(number))throw Error('tpoInvalidSettings');result[key]=number}
  for(const [key,choices] of Object.entries({periodUnit:['d','w','M'],blockSize:TPO_BLOCKS,rowSize:['auto','manual'],session:['all','each','regular','pre','post','custom'],volumePlacement:['left','right'],lineSource:['open','high','low','close','hl2','hlc3','ohlc4']}))if(!choices.includes(result[key]))throw Error('tpoInvalidSettings')
  for(const key of ['extendPoc','extendVah','extendVal','extendPoorHigh','extendPoorLow','extendSinglePrints'])if(!['none','untilTouch','forever'].includes(result[key]))throw Error('tpoInvalidSettings')
  numeric('periodCount',1,365,true);numeric('ticksPerRow',1,1e9,true);numeric('valueAreaPct',1,100);numeric('ibBlocks',1,1000,true);numeric('sessionCount',1,5,true);numeric('outsideOpacity',0,100);numeric('lineWidth',1,5);numeric('fontSize',8,20,true)
  if(result.session!=='all'&&(result.periodUnit!=='d'||result.periodCount!==1))throw Error('tpoSessionsNeedDay')
  for(let index=1;index<=5;index++){
    for(const edge of ['Start','End']){numeric(`session${index}${edge}Hour`,0,edge==='End'?24:23,true);numeric(`session${index}${edge}Minute`,0,59,true);if(result[`session${index}${edge}Hour`]===24&&result[`session${index}${edge}Minute`]!==0)throw Error('tpoInvalidSettings')}
  }
  for(const key of ['splits','merges']){const values=array(value[key]);if(!Array.isArray(values)||values.length>2000||values.some(time=>!Number.isSafeInteger(time)||time<0))throw Error('tpoInvalidEdits');result[key]=[...new Set(values)].sort((a,b)=>a-b)}
  return result
}
function localParts(time,zone){
  if(['Etc/UTC','UTC','GMT'].includes(zone))return Math.floor(time/1000)*1000
  let formatter=formatters.get(zone)
  if(!formatter){try{formatter=new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})}catch{throw Error('tpoInvalidTimezone')}formatters.set(zone,formatter)}
  const parts=Object.fromEntries(formatter.formatToParts(time).filter(part=>part.type!=='literal').map(part=>[part.type,Number(part.value)]))
  return Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second)
}
export function tpoZonedTime(local,zone){
  const key=zone+'|'+local
  if(localCache.has(key))return localCache.get(key)
  const offsets=new Set([-DAY,0,DAY].map(offset=>localParts(local+offset,zone)-(local+offset)))
  const candidates=[...offsets].map(offset=>local-offset),exact=candidates.filter(time=>localParts(time,zone)===local)
  // Compatible wall-clock conversion: use the first repeated time, or move
  // forward over a spring gap. Full-day boundaries still span 23/25 hours.
  const later=candidates.filter(time=>localParts(time,zone)>=local).sort((a,b)=>localParts(a,zone)-localParts(b,zone))
  const result=exact.length?Math.min(...exact):later[0]??Math.max(...candidates)
  if(localCache.size>=10000)localCache.clear();localCache.set(key,result);return result
}
function periodWindow(time,options,zone){
  const local=new Date(localParts(time,zone)),count=options.periodCount,day=Math.floor(Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate())/DAY)
  let from,to
  if(options.periodUnit==='M'){const month=local.getUTCFullYear()*12+local.getUTCMonth(),first=month-((month%count)+count)%count;from=Date.UTC(Math.floor(first/12),first%12,1);to=Date.UTC(Math.floor((first+count)/12),(first+count)%12,1)}
  else{const size=count*(options.periodUnit==='w'?7:1),anchor=options.periodUnit==='w'?-3:0,first=anchor+Math.floor((day-anchor)/size)*size;from=first*DAY;to=(first+size)*DAY}
  return {from:tpoZonedTime(from,zone),to:tpoZonedTime(to,zone)}
}
export function tpoPeriodWindow(time,settings={},zone='Etc/UTC'){return periodWindow(time,tpoSettings(settings),zone)}
export function tpoRowTicks(bars,mintick,settings={}){
  const options=tpoSettings(settings)
  if(!finite(mintick)||mintick<=0)throw Error('tpoNeedsTickSize')
  if(options.rowSize==='manual')return options.ticksPerRow
  if(!bars.length)throw Error('tpoNeedsHistory')
  let low=Infinity,high=-Infinity
  for(const bar of bars.slice(-300)){if(bar.closeOnly||![bar.low,bar.high].every(finite)||bar.high<bar.low)throw Error('tpoNeedsOhlc');low=Math.min(low,bar.low);high=Math.max(high,bar.high)}
  const raw=(high-low)/mintick/80;let scale=1
  if(!finite(raw))throw Error('tpoNeedsOhlc')
  while(raw>100*scale)scale*=10
  return Math.max(1,Math.min(1e9,Math.round(raw/(5*scale))*5*scale))
}
export function tpoSourceTimeframe(info,settings={}){
  const options=tpoSettings(settings)
  if(options.session!=='custom')return options.blockSize
  const minutes=[]
  for(let index=1;index<=options.sessionCount;index++)for(const edge of ['Start','End'])minutes.push(options[`session${index}${edge}Hour`]*60+options[`session${index}${edge}Minute`])
  return minutes.every(value=>value%5===0)?'5m':'1m'
}
function customWindows(time,options,zone,bar){
  const localDay=Math.floor(localParts(time,zone)/DAY)*DAY,windows=[]
  for(const offset of [-DAY,0,DAY])for(let index=1;index<=options.sessionCount;index++){
    const start=options[`session${index}StartHour`]*60+options[`session${index}StartMinute`],finish=options[`session${index}EndHour`]*60+options[`session${index}EndMinute`]
    const from=tpoZonedTime(localDay+offset+start*MINUTE,zone),to=tpoZonedTime(localDay+offset+(finish<=start?finish+1440:finish)*MINUTE,zone)
    windows.push({from,to})
  }
  const boundaries=[...new Set(windows.flatMap(window=>[window.from,window.to]))].sort((a,b)=>a-b),result=[]
  for(let i=1;i<boundaries.length;i++){
    let from=boundaries[i-1],to=boundaries[i]
    if(!windows.some(window=>window.from<=from&&window.to>=to))continue
    if(Number.isFinite(bar.sessionStart)&&Number.isFinite(bar.sessionEnd)){from=Math.max(from,bar.sessionStart);to=Math.min(to,bar.sessionEnd)}
    if(from<to)result.push({from,to})
  }
  return result
}
export function tpoWindowForBar(bar,options,zone='Etc/UTC'){
  if(options.session==='custom')return customWindows(bar.time,options,zone,bar).find(window=>window.from<=bar.time&&bar.time<window.to)
  const kind=bar.sessionType??'regular'
  if(['regular','pre','post'].includes(options.session)&&kind!==options.session)return undefined
  if(options.periodUnit==='d'&&options.periodCount===1&&Number.isFinite(bar.sessionStart)&&Number.isFinite(bar.sessionEnd))return {from:bar.sessionStart,to:bar.sessionEnd}
  return periodWindow(bar.time,options,zone)
}
export function tpoValueArea(counts,percent,poc){
  const total=counts.reduce((sum,count)=>sum+count,0),max=Math.max(...counts)
  if(poc==null){const center=(counts.length-1)/2;poc=counts.reduce((best,count,index)=>count===max&&Math.abs(index-center)<Math.abs(best-center)?index:best,counts.indexOf(max))}
  let low=poc,high=poc,accumulated=counts[poc]
  while(accumulated<total*percent/100&&(low>0||high<counts.length-1)){
    const below=low>0?counts[low-1]:-1,above=high+1<counts.length?counts[high+1]:-1
    const takeAbove=above>below||above===below&&(high-poc<=poc-low)
    if(takeAbove){high++;accumulated+=above}else{low--;accumulated+=below}
  }
  return {poc,low,high,total}
}
export function tpoLetter(index){return 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[index%52]}
function covered(from,to,ranges){
  let cursor=from
  for(const range of ranges){if(range.end<=cursor)continue;if(range.start>cursor)return false;cursor=Math.max(cursor,range.end);if(cursor>=to)return true}
  return cursor>=to
}
function makeProfile(window,samples,options,rowSize,cutoff,nonTrading,replay){
  const duration=periodDuration(options.blockSize),groups=new Map(),ranges=[],barEnd=bar=>Math.min(bar.closeTime,cutoff),clipped=[]
  for(const bar of samples){
    if(bar.time<window.from||bar.time>=window.to||bar.time>=cutoff||replay&&bar.closeTime>cutoff)continue
    const ordinal=Math.floor((bar.time-window.anchor)/duration),from=window.anchor+ordinal*duration,to=Math.min(window.to,from+duration)
    if(bar.time<from||barEnd(bar)>to){clipped.push(bar.time);continue}
    let block=groups.get(from)
    if(!block){block={time:from,closeTime:to,open:bar.open,high:bar.high,low:bar.low,close:bar.close,volume:0};groups.set(from,block)}
    block.high=Math.max(block.high,bar.high);block.low=Math.min(block.low,bar.low);block.close=bar.close;block.volume+=bar.volume??0;ranges.push({start:bar.time,end:barEnd(bar)})
  }
  const blocks=[...groups.values()].sort((a,b)=>a.time-b.time)
  if(!blocks.length)return undefined
  if(blocks.length>20000)throw Error('tpoTooManyBlocks')
  let low=Infinity,high=-Infinity
  for(const block of blocks){low=Math.min(low,block.low);high=Math.max(high,block.high)}
  const first=slot(low,rowSize),last=slot(high,rowSize)
  if(last-first+1>4096)throw Error('tpoTooManyRows')
  const rows=Array.from({length:last-first+1},(_,index)=>({price:nearest((first+index)*rowSize),upper:nearest((first+index+1)*rowSize),blocks:[],volume:0}));let cells=0,rotation=0
  for(const [index,block] of blocks.entries()){
    block.index=index;block.letter=tpoLetter(index)
    for(let level=slot(block.low,rowSize);level<=slot(block.high,rowSize);level++){
      if(++cells>500000)throw Error('tpoTooManyBlocks')
      const row=rows[level-first];row.blocks.push(index)
      if(block.high===block.low)row.volume+=block.volume
      else row.volume+=block.volume*Math.max(0,Math.min(block.high,row.upper)-Math.max(block.low,row.price))/(block.high-block.low)
    }
    if(index)rotation+=Math.sign(block.high-blocks[index-1].high)+Math.sign(block.low-blocks[index-1].low)
  }
  const counts=rows.map(row=>row.blocks.length),va=tpoValueArea(counts,options.valueAreaPct),volumeVa=tpoValueArea(rows.map(row=>row.volume),options.valueAreaPct),ib=blocks.slice(0,options.ibBlocks)
  const singles=[]
  for(let index=1;index<rows.length-1;index++)if(counts[index]===1){const start=index;while(index+1<rows.length-1&&counts[index+1]===1)index++;singles.push({low:rows[start].price,high:rows[index].upper,price:rows[start].price,firstBlock:Math.min(...rows.slice(start,index+1).map(row=>row.blocks[0]))})}
  const observed=Math.min(window.to,cutoff),coverage=[...ranges,...nonTrading.map(part=>({start:part.start,end:part.end}))].sort((a,b)=>a.start-b.start||a.end-b.end),coverageComplete=!clipped.length&&covered(window.from,observed,coverage)
  return {id:'tpo:'+window.from+':'+window.to,from:window.from,to:window.to,windows:window.windows,blocks,rows,rowSize,low,high,open:blocks[0].open,close:blocks.at(-1).close,poc:va.poc,vaLow:va.low,vaHigh:va.high,totalTpo:va.total,totalVolume:blocks.reduce((sum,block)=>sum+block.volume,0),maxCount:Math.max(...counts),volumePoc:volumeVa.poc,volumeVaLow:volumeVa.low,volumeVaHigh:volumeVa.high,maxVolume:Math.max(...rows.map(row=>row.volume)),ibHigh:Math.max(...ib.map(block=>block.high)),ibLow:Math.min(...ib.map(block=>block.low)),ibComplete:blocks.length>=options.ibBlocks&&blocks[options.ibBlocks-1].closeTime<=cutoff,rotation,abovePoc:counts.slice(va.poc+1).reduce((a,b)=>a+b,0),belowPoc:counts.slice(0,va.poc).reduce((a,b)=>a+b,0),singlePrints:singles,poorHigh:counts.at(-1)>1,poorLow:counts[0]>1,coverageComplete,complete:window.to<=cutoff&&coverageComplete,cells}
}
export function buildTpoProfiles(bars,info,settings={},runtime={}){
  const options=tpoSettings(settings),zone=runtime.timezone??info.timezone??'Etc/UTC',cutoff=runtime.cutoff??Infinity,rowTicks=runtime.ticksPerRow??tpoRowTicks(bars,Number(info.metadata?.mintick),options),rowSize=rowTicks*Number(info.metadata?.mintick),base=new Map()
  if(!Number.isFinite(rowSize)||rowSize<=0)throw Error('tpoNeedsTickSize')
  let previous,cachedWindow,cachedSession,customCache
  for(const bar of bars){
    if(bar.closeOnly||![bar.time,bar.closeTime,bar.open,bar.high,bar.low,bar.close,bar.volume??0].every(finite)||bar.high<Math.max(bar.open,bar.close)||bar.low>Math.min(bar.open,bar.close)||(bar.volume??0)<0||bar.closeTime<=bar.time)throw Error('tpoNeedsOhlc')
    if(previous&&bar.time<previous.closeTime)throw Error('tpoSourceGap');previous=bar
    if(bar.time>=cutoff)continue
    const session=bar.sessionStart+':'+bar.sessionEnd+':'+bar.sessionType
    let window
    if(options.session==='custom'){
      if(!customCache||bar.time<customCache.from||bar.time>=customCache.to||customCache.session!==session){const day=Math.floor(localParts(bar.time,zone)/DAY)*DAY;customCache={from:tpoZonedTime(day,zone),to:tpoZonedTime(day+DAY,zone),session,windows:customWindows(bar.time,options,zone,bar)}}
      window=customCache.windows.find(part=>part.from<=bar.time&&bar.time<part.to)
    }else if(cachedWindow&&cachedSession===session&&bar.time>=cachedWindow.from&&bar.time<cachedWindow.to)window=cachedWindow
    else{window=tpoWindowForBar(bar,options,zone);cachedWindow=window;cachedSession=session}
    if(window){const key=window.from+':'+window.to;if(!base.has(key))base.set(key,{...window,samples:[]});base.get(key).samples.push(bar)}
  }
  const pieces=[]
  for(const window of [...base.values()].sort((a,b)=>a.from-b.from)){
    const boundaries=[window.from,...options.splits.filter(time=>time>window.from&&time<window.to),window.to]
    for(let i=1;i<boundaries.length;i++)pieces.push({from:boundaries[i-1],to:boundaries[i],anchor:boundaries[i-1],windows:[{from:boundaries[i-1],to:boundaries[i]}],samples:window.samples.filter(bar=>bar.time>=boundaries[i-1]&&bar.time<boundaries[i])})
  }
  const merged=[]
  for(const piece of pieces){
    const previous=merged.at(-1)
    if(previous&&options.merges.includes(piece.from)&&!options.splits.includes(piece.from)){previous.to=piece.to;previous.windows.push(...piece.windows);previous.samples.push(...piece.samples)}else merged.push({...piece})
  }
  // Closed exchange gaps inside a composite profile are known non-trading time.
  const profiles=merged.map(window=>makeProfile(window,window.samples,options,rowSize,cutoff,[...(runtime.nonTrading??[]),...window.windows.slice(1).flatMap((part,index)=>window.windows[index].to<part.from?[{start:window.windows[index].to,end:part.from}]:[])],runtime.replay)).filter(Boolean)
  if(profiles.reduce((sum,profile)=>sum+profile.cells,0)>1000000)throw Error('tpoTooManyBlocks')
  return {profiles,ticksPerRow:rowTicks,rowSize,timezone:zone}
}
export function tpoLevels(profiles,bars,settings={}){
  const options=tpoSettings(settings),levels=[]
  for(const profile of profiles){
    let first=0,last=bars.length
    while(first<last){const middle=(first+last)>>>1;if(bars[middle].time<profile.to)first=middle+1;else last=middle}
    const center=index=>(profile.rows[index].price+profile.rows[index].upper)/2
    const values=[['Poc',center(profile.poc)],['Vah',profile.rows[profile.vaHigh].upper],['Val',profile.rows[profile.vaLow].price],...(profile.poorHigh?[['PoorHigh',profile.high]]:[]),...(profile.poorLow?[['PoorLow',profile.low]]:[]),...profile.singlePrints.map(print=>['SinglePrints',print.price,print.high])]
    for(const [kind,price,upper] of values){
      const mode=options['extend'+kind]
      if(!options['show'+kind]||mode==='none'||!profile.complete)continue
      let touched
      if(mode==='untilTouch')for(let index=first;index<bars.length;index++){
        const bar=bars[index];if(touched&&bar.time>=touched.closeTime)break
        if(bar.high>=price&&bar.low<=(upper??price)&&(!touched||bar.closeTime<touched.closeTime))touched=bar
      }
      levels.push({id:profile.id+':'+kind+':'+price,profile:profile.id,kind,price,upper,from:profile.to,to:touched?.closeTime??Infinity,touchedAt:touched?.time})
    }
  }
  return levels
}
export function tpoTouchBars(source,chart,{cutoff=Infinity,replay=false}={}){
  const rows=new Map()
  for(const bar of [...chart,...source])if(bar.time<cutoff&&(!(replay||bar.closed!==false)||bar.closeTime<=cutoff)){
    const current=bar.closeTime>cutoff?{...bar,closeTime:cutoff}:bar
    rows.set(current.time+':'+current.closeTime,current)
  }
  return [...rows.values()].sort((a,b)=>a.time-b.time||a.closeTime-b.closeTime)
}
