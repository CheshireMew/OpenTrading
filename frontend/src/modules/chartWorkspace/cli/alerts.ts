import { researchApi } from '@/modules/research/api'
import type { ResearchAlertResponse, ResearchAlertCreateCommand } from '@/modules/research/contracts'
import { chartApi } from '../api'
import { pineDeclarationKind } from '../pineLibrarySyntax.mjs'
import { capturePineLibraries, pineLibraryCatalog } from '../pineLibraryCatalog'
import { normalizeTechnicalSpec, type TechnicalSpec } from '../technicalConditions.mjs'
import { armTechnicalSpec } from '../technicalAlertRules'
import { alertCommand as existingRule } from '../priceAlertRules'
import { CommandError, current, ensure, type Controllers } from './types'

type Rule = { name:string; symbols?:string[]; watchlist?:string; price?:number; high_days?:number
  technical?:TechnicalSpec; script_id?:string; tf?:string; operator:ResearchAlertCreateCommand['operator']; cooldown:number; once:boolean }
type Target = {id:string;version:number}
type Args = Target & {rules:Rule[];rule:Rule;targets:Target[];dry_run?:boolean}
type Plan = {payload?:ResearchAlertCreateCommand; previous?:ResearchAlertResponse}

async function readRules() {
  return ((await researchApi.getWorkbench(1,1)).alerts ?? []).filter(a=>!a.archivedAt && a.configuration?.chartSymbolId)
}
function describe(a:ResearchAlertResponse) {
  const c=a.configuration??{}
  const technical=c.technical?JSON.parse(String(c.technical)) as TechnicalSpec:undefined
  return {id:a.id,version:a.version,name:a.name,enabled:a.enabled,symbols:technical?.symbols??[c.chartSymbolId],
    metric:a.metric,operator:a.operator,threshold:a.threshold,once:c.once,cooldown:a.cooldownMinutes,
    lastTriggeredAt:a.lastTriggeredAt,error:c.technicalError,errors:c.technicalErrors,
    technical:technical && {kind:technical.kind,timeframe:technical.timeframe,conditions:technical.conditions,
      title:technical.title,engine:technical.engine,watchlist:technical.watchlist_name}}
}
async function quote(ctx:Controllers,symbol:string,configuration:ResearchAlertResponse['configuration']) {
  const currentQuote=(await chartApi.quotes([symbol]))[0]
  ensure(currentQuote?.price && !currentQuote.error, currentQuote?.error || 'No live price for '+symbol)
  return ctx.alerts.quoteBaseline(symbol,currentQuote,configuration)
}
async function prepare(ctx:Controllers, rule:Rule, warnings:string[]):Promise<Plan[]> {
  ensure(!!rule.watchlist!==!!rule.symbols,'Specify either symbols or a watchlist ID')
  const list=rule.watchlist?await chartApi.document('watchlists',rule.watchlist):null
  const symbols=[...new Set(rule.symbols??(list?.data.symbols as string[]??[]))]
  ensure(symbols.length,'Empty alert target')
  ensure([rule.price,rule.technical,rule.high_days,rule.script_id].filter(v=>v!=null).length===1,'Choose price, technical, script_id or high_days')
  const common={name:rule.name,notificationChannels:['in_app'] as ['in_app'],enabled:true,cooldownMinutes:rule.cooldown}
  const name=(id:string)=>ctx.chart.symbols.value.find(s=>s.id===id)?.name??id
  if(rule.price!==undefined) {
    const plans:Plan[]=[]
    for(const symbol of symbols) {
      current(ctx)
      const configuration=await quote(ctx,symbol,{chartSymbolId:symbol,once:rule.once})
      const threshold=ctx.alerts.roundedPrice(rule.price,symbol)
      ensure(threshold>0,'Price is below tick size')
      plans.push({payload:{...common,symbol:name(symbol),metric:'price',operator:rule.operator,threshold,configuration}})
    }
    return plans
  }
  // The N previous completed daily highs exclude the bar that is being tested.
  let settings:Partial<TechnicalSpec>|undefined=rule.high_days ? {version:1,kind:'pine',timeframe:'1d',
    source:'//@version=6\nindicator("Daily breakout")\nlevel = ta.highest(high, '+rule.high_days+')[1]\nalertcondition(not na(level) and close > level, "Breakout", "Daily close above prior highs")'} : rule.technical
  if(rule.script_id) {
    const docs=await chartApi.documents('scripts')
    const doc=docs.find(d=>d.id===rule.script_id)
    ensure(doc && rule.tf,'Unknown script or missing timeframe')
    const source=String(doc.data.source), kind=pineDeclarationKind(source)
    ensure(kind==='indicator'||kind==='strategy','Expected an indicator or strategy')
    settings={version:1,kind:kind==='strategy'?'strategy':'pine',source,timeframe:rule.tf,
      libraries:capturePineLibraries(source,pineLibraryCatalog(docs))}
  }
  const spec=normalizeTechnicalSpec({...settings,watchlist_name:list?.name})
  const armed=await armTechnicalSpec(spec,symbols)
  warnings.push(...armed.warnings)
  return [{payload:{...common,symbol:name(symbols[0]),metric:'chart_technical',operator:'gte',threshold:1,
    configuration:{chartSymbolId:symbols[0],technical:JSON.stringify(armed.spec),once:rule.once}}}]
}
async function toggle(ctx:Controllers,previous:ResearchAlertResponse,enabled:boolean,warnings:string[]) {
  const payload=existingRule(previous)
  payload.enabled=enabled
  if(!enabled || previous.enabled)return payload
  const {technicalState,technicalErrors,technicalError,...c}=payload.configuration??{}
  ensure(!c.expiresAt || Date.parse(String(c.expiresAt))>Date.now(),'This rule has expired')
  const symbol=String(c.chartSymbolId)
  if(c.technical) {
    const spec=normalizeTechnicalSpec(JSON.parse(String(c.technical)))
    const armed=await armTechnicalSpec(spec,spec.symbols?.length?spec.symbols:[symbol])
    warnings.push(...armed.warnings)
    payload.configuration={...c,technical:JSON.stringify(armed.spec)}
  } else payload.configuration=await quote(ctx,symbol,c)
  return payload
}
export async function alertCommand(ctx:Controllers,op:string,a:Args) {
  const existing=await readRules(), warnings:string[]=[], plans:Plan[]=[]
  if(op==='alert.list')return {items:existing.map(describe)}
  ensure(!ctx.alerts.saving.value && !ctx.alerts.editing.value,'Finish the active alert edit first','conflict')
  const find=({id,version}:Target)=>{
    const previous=existing.find(r=>r.id===id)
    ensure(previous && previous.version===version,'Read the current alert version','conflict')
    return previous
  }
  if(op==='alert.create'||op==='alert.check') {
    for(const rule of a.rules)plans.push(...await prepare(ctx,rule,warnings))
  } else if(op==='alert.update') {
    const previous=find(a), changes=await prepare(ctx,a.rule,warnings)
    ensure(changes.length===1,'Updating a rule requires one resulting alert')
    const payload=changes[0].payload!
    // Updating a price or condition must not silently discard delivery preferences.
    const {delivery,deliveryDevice,deliveryPush,expiresAt}=previous.configuration??{}
    payload.notificationChannels=previous.notificationChannels
    payload.enabled=previous.enabled
    payload.configuration={...payload.configuration,...Object.fromEntries(
      Object.entries({delivery,deliveryDevice,deliveryPush,expiresAt}).filter(([,v])=>v!=null))}
    plans.push({previous,payload})
  } else {
    ensure(['alert.pause','alert.resume','alert.delete'].includes(op),'Unsupported alert operation')
    ensure(new Set(a.targets.map(item=>item.id)).size===a.targets.length,'Duplicate alert ID')
    for(const previous of a.targets.map(find)) {
      const payload=op==='alert.delete'?undefined:await toggle(ctx,previous,op==='alert.resume',warnings)
      plans.push({previous,payload})
    }
  }
  if(a.dry_run||op==='alert.check')return {dryRun:true,warnings,items:plans.map(({previous,payload})=>({
    id:previous?.id,name:payload?.name??previous?.name,enabled:payload?.enabled,threshold:payload?.threshold,
    symbols:payload?.configuration?.technical?JSON.parse(String(payload.configuration.technical)).symbols:[payload?.configuration?.chartSymbolId],
    remove:!payload}))}
  const items: (ReturnType<typeof describe> | {id:string;deleted:true})[]=[]
  const live=ctx.alerts.live
  ensure(!ctx.alerts.saving.value && !ctx.alerts.editing.value,'Alert editor busy','conflict')
  ctx.alerts.saving.value=true
  try {
    for(const {payload,previous} of plans) {
      current(ctx)
      if(!payload && previous) {
        await live.remove(previous)
        items.push({id:previous.id,deleted:true})
      } else if(payload) {
        const saved=previous&&['alert.pause','alert.resume'].includes(op)&&previous.enabled===payload.enabled ?
          previous : await live.save(previous?.id??'',previous?.version??0,payload)
        live.upsert(saved)
        items.push(describe(saved))
      }
    }
    const actual=await readRules()
    for(const item of items) {
      const match=actual.find(row=>row.id===item.id)
      ensure('deleted' in item?!match:match?.version===item.version && match.enabled===item.enabled,'Alert changed during verification','conflict')
    }
    return {items,warnings,verified:true}
  } catch(e) {
    if(!items.length)throw e
    throw new CommandError('partial',String(e),{items,warnings,completed:items.length,total:plans.length})
  } finally {ctx.alerts.saving.value=false}
}
