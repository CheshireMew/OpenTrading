/** Validate one real history page using the provider's verified session ranges. */
import {hasTradingSessions} from './intervals.mjs'
export function validatePineHistoryPage(data,{start,end,previous,requireOhlc=true}={}) {
  if(requireOhlc&&data.symbol.close_only)throw new Error('Strategy testing requires full OHLC data')
  const sessionMarket=hasTradingSessions(data.symbol)
  const sparse=['alpha','web3'].includes(data.symbol.market)
  const coverage=data.replay_coverage
  if(sessionMarket&&coverage?.complete!==true||coverage?.complete===false)throw new Error('Market history contains a gap or an unverified trading calendar')
  const bars=data.bars.filter(bar=>bar.closed&&bar.closeTime<=end)
  const closed=(from,to)=>{
    if(from===to||sparse)return true
    let cursor=from
    for(const range of coverage?.non_trading_ranges??[]){if(range.start>cursor)break;cursor=Math.max(cursor,range.end);if(cursor>=to)return true}
    return false
  }
  for(const bar of bars){
    if(requireOhlc&&bar.closeOnly)throw new Error('Strategy testing requires full OHLC data')
    if(![bar.time,bar.closeTime,bar.open,bar.high,bar.low,bar.close,bar.volume??0].every(Number.isFinite)||
      bar.closeTime<=bar.time||bar.low<=0||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||(bar.volume??0)<0)throw new Error('Invalid OHLCV data')
    if(bar.time<start||previous&&(bar.time<=previous.time||bar.time<previous.closeTime))throw new Error('Market history pagination did not advance')
    if(previous&&!closed(Math.max(previous.closeTime,start),bar.time))throw new Error('Market history contains a gap')
    previous=bar
  }
  return {bars,nextStart:coverage?.next_start,covered:sessionMarket||sparse}
}
