/** Shared footprint math. Exchange quantities and estimated candle volume stay distinct. */
export const FOOTPRINT_DEFAULTS=Object.freeze({calculation:'aggregated',rowSize:'auto',ticksPerRow:1,atrLength:14,display:'cluster',type:'buySell',gradient:true,showPoc:true,showValueArea:true,valueAreaPct:70,imbalancePct:300,showImbalances:true,stackedLevels:3,showStacked:true,summary:'box',tableMetrics:'basic',maxTicks:200000,buyColor:'#168c79',sellColor:'#d95466',pocColor:'#f4c76b',textColor:'auto',fontSize:11})
export const footprintIdentity=bar=>bar.key??String(bar.time)
const finite=value=>typeof value==='number'&&Number.isFinite(value)
const nearest=value=>Number(value.toPrecision(15))
const slot=(price,step)=>Math.floor(price/step+1e-8)
const classifiedBars=new WeakMap()
const sourceFields=['time','closeTime','open','high','low','close','volume','closed','key','firstTradeId','lastTradeId']
export function footprintSettings(value={}){
  const result={...FOOTPRINT_DEFAULTS,...value}
  const number=(key,min,max,integer=false)=>{const n=Number(result[key]);if(!finite(n)||n<min||n>max||integer&&!Number.isInteger(n))throw Error('footprintInvalidSettings');result[key]=n}
  for(const [key,choices] of Object.entries({calculation:['aggregated','ticks'],rowSize:['auto','manual'],display:['cluster','profile'],type:['buySell','delta','total','ladder'],summary:['box','table','none'],tableMetrics:['basic','extended']}))if(!choices.includes(result[key]))throw Error('footprintInvalidSettings')
  number('ticksPerRow',1,1e9,true);number('atrLength',1,10000,true);number('valueAreaPct',1,100);number('imbalancePct',1,100000);number('stackedLevels',2,100,true);number('maxTicks',1,3000000,true);number('fontSize',8,20,true)
  return result
}
export function footprintRowTicks(bars,mintick,settings={}){
  const options=footprintSettings(settings)
  if(!finite(mintick)||mintick<=0)throw Error('footprintNeedsTickSize')
  if(options.rowSize==='manual')return options.ticksPerRow
  if(!bars.length)throw Error('footprintNeedsHistory')
  const length=options.atrLength
  let previous,average=0,count=0
  for(const bar of bars){
    if(bar.closeOnly||![bar.open,bar.high,bar.low,bar.close].every(finite)||bar.high<bar.low)throw Error('footprintNeedsOhlc')
    const range=Math.max(bar.high-bar.low,previous===undefined?0:Math.abs(bar.high-previous),previous===undefined?0:Math.abs(bar.low-previous))
    count++;average=count<=length?average+range/length:(average*(length-1)+range)/length;previous=bar.close
  }
  if(count<length)throw Error('footprintNeedsHistory')
  return Math.max(1,Math.min(1e9,Math.round(.2*average/mintick)))
}
export function classifyFootprintBars(bars){
  let previous,side=1
  return bars.map(bar=>{
    const cached=classifiedBars.get(bar),previousSide=side
    if(cached&&cached.previous===previous&&cached.previousSide===side&&sourceFields.every(key=>cached.result[key]===bar[key])){previous=bar.close;side=cached.side;return cached.result}
    if(![bar.open,bar.high,bar.low,bar.close,bar.volume??0].every(finite)||bar.high<Math.max(bar.open,bar.close)||bar.low>Math.min(bar.open,bar.close)||(bar.volume??0)<0||bar.closeOnly)throw Error('footprintInvalidSource')
    if(bar.close>bar.open)side=1
    else if(bar.close<bar.open)side=-1
    else if(previous!==undefined&&bar.close!==previous)side=bar.close>previous?1:-1
    const result=Object.freeze({...bar,buyVolume:side>0?bar.volume??0:0,sellVolume:side<0?bar.volume??0:0})
    classifiedBars.set(bar,{previous,previousSide,side,result});previous=bar.close
    return result
  })
}
/** Dense rows include zero-volume levels so diagonal comparisons never jump a price. */
export function finishFootprint(raw,bar,settings={}){
  const options=footprintSettings(settings),step=raw.rowSize
  if(!finite(step)||step<=0)throw Error('footprintInvalidSettings')
  const low=Math.min(bar.low,...raw.rows.map(row=>row.price)),high=Math.max(bar.high,...raw.rows.map(row=>row.price))
  if(!finite(low)||!finite(high)||high<low)throw Error('footprintInvalidSource')
  const first=slot(low,step),last=slot(high,step)
  if(last-first+1>4096)throw Error('footprintTooManyRows')
  const rows=Array.from({length:last-first+1},(_,index)=>({price:nearest((first+index)*step),upper:nearest((first+index+1)*step),buyVolume:0,sellVolume:0,tradeCount:0,total:0,delta:0,buyImbalance:false,sellImbalance:false}))
  for(const value of raw.rows){
    if(![value.price,value.buyVolume,value.sellVolume].every(finite)||value.buyVolume<0||value.sellVolume<0)throw Error('footprintInvalidSource')
    const row=rows[slot(value.price,step)-first]
    if(!row)throw Error('footprintInvalidSource')
    row.buyVolume+=value.buyVolume;row.sellVolume+=value.sellVolume;row.tradeCount+=value.tradeCount??0
  }
  let total=0,buyVolume=0,sellVolume=0,poc=0,maxVolume=-1
  for(const [index,row] of rows.entries()){
    row.total=row.buyVolume+row.sellVolume;row.delta=row.buyVolume-row.sellVolume
    total+=row.total;buyVolume+=row.buyVolume;sellVolume+=row.sellVolume
    if(row.total>maxVolume){maxVolume=row.total;poc=index}
    const below=index>0?rows[index-1]:null,above=index+1<rows.length?rows[index+1]:null,factor=options.imbalancePct/100
    row.buyImbalance=!!below&&row.buyVolume>0&&row.buyVolume>=below.sellVolume*factor
    row.sellImbalance=!!above&&row.sellVolume>0&&row.sellVolume>=above.buyVolume*factor
  }
  let vaLow=poc,vaHigh=poc,accumulated=rows[poc]?.total??0
  while(accumulated<total*options.valueAreaPct/100&&(vaLow>0||vaHigh<rows.length-1)){
    const below=vaLow>0?rows[vaLow-1].total:-1,above=vaHigh+1<rows.length?rows[vaHigh+1].total:-1
    if(above>=below){vaHigh++;accumulated+=above}else{vaLow--;accumulated+=below}
  }
  const stacked=[]
  for(const side of ['buy','sell']){
    let start=-1
    for(let index=0;index<=rows.length;index++){
      if(index<rows.length&&rows[index][side+'Imbalance']){if(start<0)start=index}
      else if(start>=0){if(index-start>=options.stackedLevels)stacked.push({side,low:rows[start].price,high:rows[index-1].upper,levels:index-start});start=-1}
    }
  }
  return {...raw,key:footprintIdentity(bar),time:bar.time,closeTime:bar.closeTime,rows,total,buyVolume,sellVolume,delta:buyVolume-sellVolume,maxVolume,poc,vaLow,vaHigh,stacked}
}
export function estimatedFootprint(bar,samples,rowSize,settings={},sourceTimeframe){
  const rows=new Map();let buyVolume=0,sellVolume=0,delta=0,minDelta=0,maxDelta=0
  for(const sample of samples){
    const buy=sample.buyVolume,sell=sample.sellVolume
    if(![sample.low,sample.high,buy,sell].every(finite)||buy<0||sell<0)throw Error('footprintInvalidSource')
    if(buy+sell===0)continue
    const from=slot(sample.low,rowSize),to=slot(sample.high,rowSize)
    if(to-from+1>4096)throw Error('footprintTooManyRows')
    let leftBuy=buy,leftSell=sell
    const pieces=[]
    if(sample.high===sample.low)pieces.push([from,1])
    else for(let index=from;index<=to;index++){
      const overlap=Math.min(sample.high,(index+1)*rowSize)-Math.max(sample.low,index*rowSize)
      if(overlap>0)pieces.push([index,overlap/(sample.high-sample.low)])
    }
    for(const [ordinal,[index,share]] of pieces.entries()){
      let row=rows.get(index)
      if(!row){row={price:nearest(index*rowSize),buyVolume:0,sellVolume:0,tradeCount:0};rows.set(index,row)}
      const b=ordinal===pieces.length-1?leftBuy:buy*share,s=ordinal===pieces.length-1?leftSell:sell*share
      row.buyVolume+=b;row.sellVolume+=s;leftBuy-=b;leftSell-=s
    }
    buyVolume+=buy;sellVolume+=sell;delta+=buy-sell;minDelta=Math.min(minDelta,delta);maxDelta=Math.max(maxDelta,delta)
  }
  const traded=samples.filter(sample=>sample.buyVolume+sample.sellVolume>0),tolerance=Math.max(1e-10,Math.abs(bar.high)*1e-10)
  const prices=traded.length===0||traded.every(sample=>sample.low>=bar.low-tolerance&&sample.high<=bar.high+tolerance)&&Math.abs(traded[0].open-bar.open)<=tolerance&&Math.abs(traded[traded.length-1].close-bar.close)<=tolerance
  const complete=samples.length>0&&prices&&Math.abs(buyVolume+sellVolume-(bar.volume??0))<=Math.max(1e-8,(bar.volume??0)*1e-6)
  return finishFootprint({rowSize,rows:[...rows.values()],buyVolume,sellVolume,minDelta,maxDelta,complete,source:'price',sourceTimeframe},bar,settings)
}
export function mergeNativeFootprint(previous,next){
  if(next.after==null||!previous)return {...next}
  const contiguous=next.firstTradeId==null||previous.lastTradeId!=null&&BigInt(previous.lastTradeId)+1n===BigInt(next.firstTradeId)
  if(next.after!==previous.lastTradeId||!contiguous||previous.rowSize!==next.rowSize)return {...next,complete:false}
  const rows=new Map(previous.rows.map(row=>[row.price,{...row}]))
  for(const row of next.rows){const old=rows.get(row.price);rows.set(row.price,old?{...row,buyVolume:old.buyVolume+row.buyVolume,sellVolume:old.sellVolume+row.sellVolume,tradeCount:(old.tradeCount??0)+(row.tradeCount??0)}:{...row})}
  const delta=previous.buyVolume-previous.sellVolume
  return {...next,after:previous.after,rows:[...rows.values()].sort((a,b)=>a.price-b.price),firstTradeId:previous.firstTradeId??next.firstTradeId,lastTradeId:next.lastTradeId??previous.lastTradeId,tradeCount:previous.tradeCount+next.tradeCount,buyVolume:previous.buyVolume+next.buyVolume,sellVolume:previous.sellVolume+next.sellVolume,minDelta:Math.min(previous.minDelta,delta+next.minDelta),maxDelta:Math.max(previous.maxDelta,delta+next.maxDelta),complete:previous.complete&&next.complete}
}
export function validateNativeFootprint(value){
  if(!value||!finite(value.rowSize)||value.rowSize<=0||!Array.isArray(value.rows)||!Number.isInteger(value.tradeCount)||value.tradeCount<0||!['buyVolume','sellVolume','minDelta','maxDelta'].every(key=>finite(value[key]))||value.buyVolume<0||value.sellVolume<0||typeof value.complete!=='boolean')throw Error('footprintInvalidSource')
  let buy=0,sell=0,trades=0
  for(const row of value.rows){
    if(![row.price,row.buyVolume,row.sellVolume].every(finite)||row.buyVolume<0||row.sellVolume<0||!Number.isInteger(row.tradeCount)||row.tradeCount<0)throw Error('footprintInvalidSource')
    buy+=row.buyVolume;sell+=row.sellVolume;trades+=row.tradeCount
  }
  const tolerance=Math.max(1e-8,(buy+sell)*1e-9),delta=buy-sell
  if(trades!==value.tradeCount||Math.abs(buy-value.buyVolume)>tolerance||Math.abs(sell-value.sellVolume)>tolerance||value.minDelta>tolerance||value.maxDelta<-tolerance||delta<value.minDelta-tolerance||delta>value.maxDelta+tolerance)throw Error('footprintInvalidSource')
  if(trades&&(!/^\d+$/.test(value.firstTradeId)||!/^\d+$/.test(value.lastTradeId)||BigInt(value.lastTradeId)-BigInt(value.firstTradeId)+1n!==BigInt(trades)))throw Error('footprintSourceGap')
  return value
}
export function footprintZones(bars,footprints){
  const zones=[]
  for(let index=0;index<bars.length;index++)for(const stacked of footprints.get(footprintIdentity(bars[index]))?.stacked??[]){
    let to=index+1
    while(to<bars.length&&(bars[to].low>stacked.high||bars[to].high<stacked.low))to++
    zones.push({...stacked,from:index,to})
  }
  return zones
}
