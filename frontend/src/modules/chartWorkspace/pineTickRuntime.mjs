import {isTickTimeframe} from './intervals.mjs'

const executions=new WeakMap()
const fields=['key','time','openTime','closeTime','open','high','low','close','volume','closed','firstTradeId','lastTradeId','tradeCount']
const equal=(left,right)=>!!left&&!!right&&fields.every(key=>left[key]===right[key])
const identity=bar=>bar?.key??bar?.openTime??bar?.time

export function configurePineOrderedBars(pine){
  const execute=pine._executeIterations
  pine._executeIterations=async function(context,fn,from,to){
    context.__opentradingOrderedTicks=true
    if(to===this.data.length&&from<to){
      if(from<to-1)await execute.call(this,context,fn,from,to-1)
      context._varSnapshot=this._snapshotVarState(context)
      return execute.call(this,context,fn,to-1,to)
    }
    return execute.call(this,context,fn,from,to)
  }
}

/** Keep a tick script's committed state; only its forming bar rolls back. */
export async function runPineOrderedTicks(options,run){
  if(!isTickTimeframe(options.timeframe)&&!options.ordered)return run()
  const {cacheKey,klines,source,visibleRange,inputs,props}=options
  const signature=JSON.stringify([inputs,props])
  let state=executions.get(cacheKey)
  const viewportChanged=state&&state.pine.usesVisibleRange()&&JSON.stringify(visibleRange)!==JSON.stringify(state.visibleRange)
  let reusable=state&&state.signature===signature&&!viewportChanged&&klines.length>=state.bars.length&&state.bars.length>0
  if(reusable){
    for(let index=0;index<state.bars.length-1;index++)if(!equal(state.bars[index],klines[index])){reusable=false;break}
    const previous=state.bars.at(-1),current=klines[state.bars.length-1]
    if(identity(previous)!==identity(current)||previous.closed&&!equal(previous,current))reusable=false
  }
  if(!reusable){
    const result=await run(configurePineOrderedBars)
    state={...result,source,bars:klines.map(bar=>({...bar})),signature,visibleRange,executionKey:options.executionKey}
    state.ctx.__opentradingTickLiveFrom=klines.length-(klines.at(-1)?.closed===false?1:0)
    executions.set(cacheKey,state)
    return result
  }
  const {pine,ctx,bars}=state,previous=bars.at(-1),changed=!equal(previous,klines[bars.length-1])||previous.closed===false&&state.executionKey!==options.executionKey
  // Secondary requests retain this provider object, so refresh its closures too.
  Object.assign(state.source,source)
  if(visibleRange)pine.setVisibleRange(visibleRange.left,visibleRange.right)
  if(!changed&&klines.length===bars.length)return {pine,ctx}
  const from=changed?bars.length-1:bars.length
  // The adapter publishes these event arrays after each computation.
  if(Array.isArray(ctx.alerts))ctx.alerts.length=0
  if(Array.isArray(ctx.warnings))ctx.warnings.length=0
  if(changed){
    const snapshot=ctx._varSnapshot
    if(!snapshot)throw Error('逐笔指标缺少当前柱的计算快照')
    pine._restoreVarState(ctx,snapshot)
    for(const series of Object.values(ctx.data))if(Array.isArray(series?.data))series.data.length=snapshot.dataLength
    if(Array.isArray(ctx.result))ctx.result.length=snapshot.resultLength
    else for(const value of Object.values(ctx.result??{}))if(Array.isArray(value))value.length=snapshot.resultLength
    ctx.rollbackDrawings(from)
  }
  // _appendCandle/_replaceCandle update every derived OHLC series together.
  if(changed)pine._replaceCandle(bars.length-1,klines[bars.length-1])
  for(let index=bars.length;index<klines.length;index++)pine._appendCandle(klines[index])
  ctx.length=pine.data.length;ctx.dataVersion=(ctx.dataVersion??0)+1
  for(let index=from;index<klines.length;index++){
    await pine._executeIterations(ctx,pine._transpiledCode,index,index+1)
  }
  state.bars=klines.map(bar=>({...bar}));state.visibleRange=visibleRange;state.executionKey=options.executionKey
  return {pine,ctx}
}
