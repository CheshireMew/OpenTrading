import {isTickTimeframe} from './intervals.mjs'

export function validateTickBar(bar,timeframe){
  const count=Number(timeframe.slice(0,-1))
  if(!bar||!isTickTimeframe(timeframe)||!/^\d+$/.test(bar.firstTradeId)||!/^\d+$/.test(bar.lastTradeId)||
    !Number.isSafeInteger(bar.time)||!Number.isSafeInteger(bar.closeTime)||bar.closeTime<bar.time||
    !Number.isSafeInteger(bar.sessionStart)||!Number.isSafeInteger(bar.sessionEnd)||bar.sessionEnd<=bar.sessionStart||bar.time<bar.sessionStart||bar.closeTime>=bar.sessionEnd||
    !Number.isInteger(bar.tradeCount)||bar.tradeCount<1||bar.tradeCount>count||BigInt(bar.lastTradeId)-BigInt(bar.firstTradeId)+1n!==BigInt(bar.tradeCount)||
    bar.key!==`tick:${bar.sessionStart}:${bar.firstTradeId}:${count}`||typeof bar.closed!=='boolean'||
    ![bar.open,bar.high,bar.low,bar.close].every(value=>Number.isFinite(value)&&value>0)||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||
    ![bar.volume,bar.buyVolume,bar.sellVolume].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0)||
    Math.abs(bar.buyVolume+bar.sellVolume-bar.volume)>Math.max(1e-10,bar.volume*1e-12))throw Error('Invalid individual-trade candle')
  return bar
}

/** An ordered Pine dataset, separately bounded from the chart's 40,000-bar view. */
export async function loadPineTickBars(fetch,symbol,timeframe,range={},signal){
  if(!isTickTimeframe(timeframe))throw Error('Invalid tick timeframe')
  const target=Math.min(200000,Math.max(1,range.limit??1000)),count=Number(timeframe.slice(0,-1)),pageSize=count>=1000?64:count>=100?200:1000
  const cursor=range.beforeKey?/^tick:\d+:(\d+):(1|10|100|1000)$/.exec(range.beforeKey)?.[1]:undefined
  if(range.beforeKey&&!cursor)throw Error('Invalid tick cursor')
  let before=cursor,received=0,head,first=true,pages=0
  const chunks=[]
  while(received<target){
    if(signal?.aborted)throw signal.reason
    const tailSize=range.since===undefined?pageSize:Math.min(pageSize,(count>=100?4:Math.floor(8000/count))*2**Math.min(pages,8))
    const query={symbol,timeframe,limit:Math.min(pageSize,tailSize,target-received),...(before!==undefined?{before}:range.through!==undefined?{through:range.through}:range.to!==undefined?{end:Math.floor(range.to)+1}:{}),...(first&&range.boundary?{boundary:range.boundary}:{})}
    const page=await fetch(query,signal)
    if(signal?.aborted)throw signal.reason
    let previous
    for(const row of page.bars){
      validateTickBar(row,timeframe)
      if(previous&&BigInt(previous.lastTradeId)+1n!==BigInt(row.firstTradeId))throw Error('Individual-trade request contains a gap')
      previous=row
    }
    if(before!==undefined&&page.bars.some(bar=>BigInt(bar.lastTradeId)>=BigInt(before)))throw Error('Individual-trade cursor did not advance')
    if(head&&previous&&BigInt(previous.lastTradeId)+1n!==BigInt(head.firstTradeId))throw Error('Individual-trade request pages contain a gap')
    if(page.bars.length){chunks.push(page.bars);received+=page.bars.length;head=page.bars[0]}
    if(!page.bars.length||page.history_exhausted||!page.next_before||range.since!==undefined&&BigInt(page.bars[0].firstTradeId)<=BigInt(range.since)||range.from!==undefined&&page.bars[0].closeTime<range.from)break
    if(before!==undefined&&BigInt(page.next_before)>=BigInt(before))throw Error('Individual-trade cursor did not advance')
    before=page.next_before;first=false;pages++
  }
  return chunks.reverse().flat().filter(bar=>(range.from===undefined||bar.closeTime>=range.from)&&(range.since===undefined||BigInt(bar.lastTradeId)>=BigInt(range.since)))
}
