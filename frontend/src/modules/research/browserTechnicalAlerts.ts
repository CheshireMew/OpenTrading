import { parseAlertState } from './alertState'
import {advanceTechnical} from './technicalProgress.mjs'
import type {ResearchAlertResponse} from './contracts'
import {historyApi} from '../chartData/history'
import {computeBrowserTechnical,type TechnicalResult} from '../chartData/browserTechnical'
import {normalizeTechnicalSpec} from '../chartData/technicalSpec.mjs'
import {researchTransaction,researchGet,researchAll,researchPut,researchObjectStore} from '@/modules/personal/browserResearchStore'
import {backgroundTechnicalVersions} from './webPush'

const changed=()=>window.dispatchEvent(new Event('opentrading:alerts-changed'))

/** Commit against the exact version that was read before fetching market history. */
export async function recordBrowserTechnical(snapshot:ResearchAlertResponse,symbol:string,result:TechnicalResult){
  if((await backgroundTechnicalVersions()).get(snapshot.id)===snapshot.version)return 0
  const count=await researchTransaction('readwrite',async tx=>{
    const rule=await researchGet(tx,'alerts',snapshot.id)
    if(!rule?.enabled||rule.archivedAt||rule.version!==snapshot.version||!rule.configuration?.technical)return 0
    const configuration={...rule.configuration},spec=normalizeTechnicalSpec(parseAlertState(configuration.technical))
    if(!(spec.symbols?.length?spec.symbols:[configuration.chartSymbolId]).includes(symbol))return 0
    let state=parseAlertState(configuration.technicalState)
    if(state.version!==rule.version)state={version:rule.version,symbols:{}}
    const saved=state.symbols[symbol]??{},through=saved.through??spec.seeds?.[symbol]?.through??spec.initial_through??-8.64e15
    const progress=advanceTechnical(state.symbols,symbol,result,{
      through,cooldownMinutes:rule.cooldownMinutes,once:configuration.once!==false,
      triggeredAt:Date.parse(rule.lastTriggeredAt??''),evaluatedAt:Date.parse(rule.lastEvaluatedAt??''),
    })
    if(!progress)return 0
    if(configuration.expiresAt&&Date.parse(String(configuration.expiresAt))<=Date.now()){
      rule.enabled=false;rule.version++;rule.updatedAt=new Date().toISOString();await researchPut(tx,'alerts',rule);return 0
    }
    const count=progress.events.length
    for(const event of progress.events){
      const occurredAt=new Date(event.time).toISOString()
      await researchPut(tx,'events',{id:crypto.randomUUID(),entityType:'alert',entityId:rule.id,symbol,kind:'alert_triggered',title:rule.name,
        body:`${symbol} · ${spec.timeframe} · ${event.title||event.type}${event.message?' · '+event.message:''}`,
        payload:{metric:'chart_technical',value:1,threshold:1,chartSymbolId:symbol,timeframe:spec.timeframe,technicalType:spec.kind,sourceEvent:event,notificationChannels:rule.notificationChannels??[],ruleVersion:rule.version},
        occurredAt,createdAt:new Date().toISOString(),acknowledgedAt:null})
    }
    if(!progress.enabled){researchObjectStore(tx,'alerts').delete(rule.id);return count}
    state.symbols[symbol]=progress.cursor
    const errors=parseAlertState(configuration.technicalErrors);delete errors[symbol]
    configuration.technicalState=JSON.stringify(state);configuration.technicalErrors=JSON.stringify(errors)
    configuration.technicalError=Object.entries(errors).map(([id,error])=>`${id}: ${error}`).join('\n')
    rule.configuration=configuration
    rule.lastValue=progress.latest==null?0:1
    if(progress.latest!=null)rule.lastTriggeredAt=new Date(progress.latest).toISOString()
    rule.lastEvaluatedAt=new Date(progress.evaluated).toISOString()
    await researchPut(tx,'alerts',rule);return count
  })
  changed();return count
}

async function failure(snapshot:ResearchAlertResponse,symbol:string,cause:unknown){
  await researchTransaction('readwrite',async tx=>{
    const rule=await researchGet(tx,'alerts',snapshot.id)
    if(!rule?.enabled||rule.version!==snapshot.version)return
    const errors=parseAlertState(rule.configuration?.technicalErrors)
    errors[symbol]=(cause instanceof Error?cause.message:String(cause)).slice(0,2000)
    rule.configuration={...rule.configuration,technicalErrors:JSON.stringify(errors),technicalError:Object.entries(errors).map(([id,error])=>`${id}: ${error}`).join('\n')}
    await researchPut(tx,'alerts',rule)
  })
}

let slowDue=new Map<string,number>()
async function evaluate(signal:AbortSignal,onTriggered:()=>void){
  const background=await backgroundTechnicalVersions()
  const rules=await researchTransaction('readwrite',async tx=>{
    const active=[]
    for(const rule of await researchAll(tx,'alerts','enabled',1)){
      if(rule.configuration?.expiresAt&&Date.parse(String(rule.configuration.expiresAt))<=Date.now()){
        rule.enabled=false;rule.version++;rule.updatedAt=new Date().toISOString();await researchPut(tx,'alerts',rule);changed();continue
      }
      if(rule.configuration?.technical&&!rule.archivedAt&&background.get(rule.id)!==rule.version)active.push(rule)
    }
    return active
  })
  const now=Date.now(),due=new Map<string,number>()
  interval=10000
  const tasks=rules.flatMap(rule=>{
    const spec=normalizeTechnicalSpec(parseAlertState(rule.configuration?.technical))
    if(spec.timeframe.endsWith('s'))interval=1000
    else{
      const key=JSON.stringify([rule.id,rule.version]),deadline=slowDue.get(key)??now
      due.set(key,deadline>now?deadline:now+10000)
      if(deadline>now){interval=Math.min(interval,deadline-now);return []}
    }
    return (spec.symbols?.length?spec.symbols:[String(rule.configuration?.chartSymbolId)]).map(symbol=>({rule,spec,symbol}))
  })
  slowDue=due
  const latestBars=new Map<string,ReturnType<typeof historyApi.replayBars>>()
  let index=0
  async function work(){
    while(index<tasks.length&&!signal.aborted){
      const {rule,spec,symbol}=tasks[index++]!
      try{
        const state=parseAlertState(rule.configuration?.technicalState),saved=state.version===rule.version?state.symbols?.[symbol]??{}:{}
        const after=saved.through??spec.seeds?.[symbol]?.through??spec.initial_through
        const key=JSON.stringify([symbol,spec.timeframe])
        let request=latestBars.get(key)
        if(!request){
          request=historyApi.replayBars({symbol,timeframe:spec.timeframe,limit:1,end:now},signal)
          latestBars.set(key,request)
        }
        const latest=await request
        if(!latest.bars.length||after!=null&&latest.bars[latest.bars.length-1]!.closeTime<=after)continue
        const seed=saved.seed_start??spec.seeds?.[symbol]?.start??spec.seed_start
        const checkpoint=saved.checkpoint??spec.seeds?.[symbol]?.checkpoint
        const result=await computeBrowserTechnical(symbol,{...spec,seed_start:seed},{signal,after,checkpoint,end:latest.bars[latest.bars.length-1]!.closeTime})
        if(await recordBrowserTechnical(rule,symbol,result))onTriggered()
      }catch(cause){if(signal.aborted)throw cause;await failure(rule,symbol,cause)}
    }
  }
  await Promise.all(Array.from({length:Math.min(2,tasks.length)},work))
}

let pending:Promise<void>|undefined,last=0,interval=10000
/** Independent of price polling and delivery locks; at most two Pine workers. */
export function evaluateBrowserTechnicalAlerts(signal:AbortSignal,onTriggered:()=>void){
  if(pending||Date.now()-last<interval)return pending??Promise.resolve()
  last=Date.now()
  return pending=(async()=>{
    if(navigator.locks)await navigator.locks.request('opentrading:technical-alert-evaluation',{ifAvailable:true},async lock=>{if(lock&&!signal.aborted)await evaluate(signal,onTriggered)})
    else await evaluate(signal,onTriggered)
  })().finally(()=>{pending=undefined})
}
