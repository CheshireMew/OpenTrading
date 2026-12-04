import {chartApi} from './api'
import {normalizeTechnicalSpec,type TechnicalSpec} from './technicalConditions.mjs'

/** Freeze each instrument's own history and arming point, including market closures. */
export async function armTechnicalSpec(value:TechnicalSpec,symbols:string[],signal?:AbortSignal,progress?:(done:number,total:number)=>void){
  const spec=normalizeTechnicalSpec(value),targets=[...new Set(symbols)]
  if(!targets.length)throw new Error('Select at least one symbol')
  const seeds:NonNullable<TechnicalSpec['seeds']>={},warnings:string[]=[]
  const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason)
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true})
  let index=0,done=0,engine=''
  async function work(){
    while(index<targets.length){
      const symbol=targets[index++]!
      const {seed_start:_start,initial_through:_through,seeds:_seeds,symbols:_symbols,...condition}=spec
      let result
      try{result=await chartApi.previewTechnical(symbol,condition,controller.signal)}catch(cause){controller.abort(cause);throw cause}
      if(engine&&engine!==result.spec.engine)throw new Error('Technical alert engine changed while checking the watchlist')
      engine=result.spec.engine??'';seeds[symbol]={start:result.spec.seed_start!,through:result.through,...(result.checkpoint?{checkpoint:result.checkpoint}:{})}
      warnings.push(...result.warnings.map(message=>`${result.symbol.name}: ${message}`));progress?.(++done,targets.length)
    }
  }
  const outcomes=await Promise.allSettled(Array.from({length:Math.min(2,targets.length)},work))
  signal?.removeEventListener('abort',cancel)
  const failed=outcomes.find((outcome):outcome is PromiseRejectedResult=>outcome.status==='rejected')
  if(failed)throw failed.reason
  return {spec:normalizeTechnicalSpec({...spec,symbols:targets,seeds,seed_start:undefined,initial_through:undefined,engine}),warnings}
}
