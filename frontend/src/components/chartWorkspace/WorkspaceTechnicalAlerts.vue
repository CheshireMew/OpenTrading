<template>
  <div class="technical-alerts">
    <AppFeedback :message="alertDeliveryStatus?cw(alertDeliveryStatus):''" kind="warning" />
    <div class="technical-background"><button type="button" class="app-button-secondary" :disabled="webPushBusy" @click="webPushTechnicalEnabled?disableWebPush():enableTechnicalWebPush()">{{ cw(webPushTechnicalEnabled?'pushDisable':'pushEnableTechnical') }}</button><button v-if="webPushError&&webPushTechnicalEnabled" type="button" class="app-button-secondary" :disabled="webPushBusy" @click="syncWebPush">{{ cw('retry') }}</button><p class="technical-hint">{{ cw('pushTechnicalSharingHint') }}</p><AppFeedback :message="pushError" /></div>
    <form v-if="editing" @submit.prevent="save">
      <fieldset class="technical-fields" :disabled="saving">
      <label>{{ cw('name') }}<input v-model="form.name" class="app-control" maxlength="240" required /></label>
      <div class="technical-grid"><label>{{ cw('technicalScope') }}<select v-model="form.scope" class="app-control"><option value="symbol">{{ cw('technicalSingle') }}</option><option v-for="list in watchlists.filter(list=>Array.isArray(list.data.symbols)&&list.data.symbols.length)" :key="list.id" :value="list.id">{{ list.name }}</option><option v-if="frozen?.watchlist_name" value="snapshot">{{ frozen?.watchlist_name }}</option></select></label>
      <label v-if="form.scope==='symbol'">{{ cw('symbol') }}<select v-model="form.symbol" class="app-control"><option v-for="symbol in symbols" :key="symbol.id" :value="symbol.id">{{ symbol.name }} · {{ workspaceMarketLabel(symbol.id) }}</option></select></label></div>
      <p v-if="form.scope!=='symbol'" class="technical-hint">{{ cw('technicalWatchSnapshot',{count:targetSymbols.length}) }}</p>
      <div class="technical-grid"><label>{{ cw('period') }}<select v-model="form.timeframe" class="app-control"><option v-for="tf in periods" :key="tf" :value="tf">{{ tf }}</option></select></label><label>{{ cw('technicalKind') }}<select v-model="form.kind" class="app-control"><option value="conditions">{{ cw('technicalConditions') }}</option><option value="footprint">{{ cw('technicalFootprint') }}</option><option v-if="tpoChoices.length" value="tpo">{{ cw('technicalTpo') }}</option><option value="pine">{{ cw('technicalPine') }}</option><option value="strategy">{{ cw('technicalStrategy') }}</option></select></label></div>
      <ChartCalculationFields v-if="!['footprint','tpo'].includes(form.kind)" v-model="chartSettings" />
      <template v-if="form.kind==='tpo'">
        <label>{{ cw('technicalTpoSource') }}<select v-model="form.tpoSource" class="app-control" required><option v-for="source in tpoChoices" :key="source.id" :value="source.id">{{ source.name }}</option></select></label>
        <label>{{ cw('alertCondition') }}<select v-model="form.tpoLevel" class="app-control" required><option v-for="level in enabledTpoLevels" :key="level" :value="level">{{ cw('technicalTpoCrossed',{level:cw('tposhow'+level)}) }}</option></select></label>
        <p class="technical-hint">{{ tpoDescription }}
{{ cw('technicalTpoFrozen') }}</p>
      </template>
      <template v-if="form.kind==='footprint'">
        <div class="technical-grid"><label>{{ cw('footprintCalculation') }}<select v-model="footprint.calculation" class="app-control"><option value="aggregated">{{ cw('footprintAggregated') }}</option><option value="ticks">{{ cw('footprintTicks') }}</option></select></label><label>{{ cw('footprintTicksPerRow') }}<input v-model.number="footprint.ticksPerRow" class="app-control" type="number" min="1" max="1000000000" required /></label></div>
        <div class="technical-grid"><label>{{ cw('footprintImbalance') }} (%)<input v-model.number="footprint.imbalancePct" class="app-control" type="number" min="1" max="100000" step="any" required /></label><label>{{ cw('footprintStacked') }}<input v-model.number="footprint.stackedLevels" class="app-control" type="number" min="2" max="100" required /></label></div>
        <label v-if="footprint.calculation==='ticks'">{{ cw('footprintMaxTicks') }}<input v-model.number="footprint.maxTicks" class="app-control" type="number" min="1" max="3000000" required /></label>
        <p class="technical-hint">{{ cw('technicalFootprintFrozen') }}</p>
      </template>
      <p v-if="form.kind==='strategy'&&chartSettings" class="technical-hint">{{ cw('technicalSyntheticStrategy') }}</p>
      <template v-if="['conditions','footprint'].includes(form.kind)">
        <label v-if="conditions.length>1">{{ cw('technicalCombine') }}<select v-model="form.combine" class="app-control"><option value="all">{{ cw('technicalAll') }}</option><option value="any">{{ cw('technicalAny') }}</option></select></label>
        <fieldset v-for="(condition,index) in conditions" :key="index" class="technical-condition">
          <div class="technical-grid"><label>{{ cw('technicalLeft') }}<select v-model="condition.left" class="app-control"><option v-for="metric in metrics" :key="metric" :value="metric">{{ metricLabel(metric) }}</option></select></label>
          <label v-if="['rsi','sma','ema'].includes(condition.left)">{{ cw('period') }}<input v-model.number="condition.period" class="app-control" type="number" min="1" max="100000" required /></label>
          <label v-if="form.kind!=='footprint'">{{ cw('technicalSource') }}<select v-model="condition.basis" class="app-control"><option v-for="basis in ['close','open','high','low','hl2','hlc3','ohlc4']" :key="basis" :value="basis">{{ basis.toUpperCase() }}</option></select></label></div>
          <label>{{ cw('alertCondition') }}<select v-model="condition.operator" class="app-control"><option v-for="operator in operators" :key="operator" :value="operator">{{ cw('technicalOp_'+operator) }}</option></select></label>
          <div class="technical-grid"><label v-if="form.kind!=='footprint'">{{ cw('technicalRight') }}<select v-model="condition.right" class="app-control"><option v-for="metric in ['number','close','rsi','sma','ema','trendline']" :key="metric" :value="metric">{{ metricLabel(metric) }}</option></select></label>
          <label v-if="condition.right==='number'">{{ cw('technicalValue') }}<input v-model.number="condition.value" class="app-control" type="number" step="any" required /></label>
          <label v-if="['rsi','sma','ema'].includes(condition.right)">{{ cw('period') }}<input v-model.number="condition.right_period" class="app-control" type="number" min="1" max="100000" required /></label>
          <label v-if="['between','outside','enters','exits'].includes(condition.operator)">{{ cw('technicalSecond') }}<input v-model.number="condition.second" class="app-control" type="number" step="any" required /></label><label v-if="condition.operator.startsWith('moves_')">{{ cw('technicalFootprintLookback') }}<input v-model.number="condition.lookback" class="app-control" type="number" min="1" max="100000" required /></label></div>
          <template v-if="condition.right==='trendline'">
            <select v-if="trendlines.length" class="app-control" :aria-label="cw('technicalPickLine')" @change="pickLine(condition,($event.target as HTMLSelectElement).value)"><option value="">{{ cw('technicalPickLine') }}</option><option v-for="line in trendlines" :key="line.id" :value="line.id">{{ line.type }} · {{ line.anchors[0]?.price }} → {{ line.anchors[1]?.price }}</option></select>
            <div v-for="anchor in ([1,2] as const)" :key="anchor" class="technical-grid"><label v-if="condition[anchor===1?'bar_key1':'bar_key2']&&lineBars.length">{{ cw('technicalAnchorBar',{index:anchor}) }}<input class="app-control" type="number" min="0" :max="lineBars.length-1" step="any" :value="anchorIndex(condition,anchor)" required @input="setAnchorBar(condition,anchor,($event.target as HTMLInputElement).valueAsNumber)" /></label><label v-else>{{ cw('technicalAnchorTime',{index:anchor}) }}<input class="app-control" type="datetime-local" :value="dateValue(condition[anchor===1?'time1':'time2'])" required @input="setAnchorTime(condition,anchor,new Date(($event.target as HTMLInputElement).value).getTime())" /></label><label>{{ cw('technicalAnchorPrice',{index:anchor}) }}<input v-model.number="condition[anchor===1?'price1':'price2']" class="app-control" type="number" min="0" step="any" required /></label></div>
            <p class="technical-hint">{{ cw('technicalLineFrozen') }}</p>
          </template>
          <button v-if="conditions.length>1" type="button" class="app-button-secondary" @click="conditions.splice(index,1)">{{ cw('remove') }}</button>
        </fieldset>
        <button type="button" class="app-button-secondary" :disabled="conditions.length>=8" @click="conditions.push(conditionDefault())">{{ cw('technicalAddCondition') }}</button>
      </template>
      <template v-else-if="form.kind!=='tpo'">
        <label>{{ cw('myScript') }}<select v-model="form.script" class="app-control" required><option value="" disabled>{{ cw('technicalSelectScript') }}</option><option v-for="script in choices" :key="script.id" :value="script.id">{{ script.name }}</option></select></label>
        <label v-if="form.kind==='pine'">{{ cw('technicalAlertTitle') }}<input v-model="form.title" class="app-control" maxlength="300" :placeholder="cw('technicalAllTitles')" /></label>
        <label v-else>{{ cw('technicalStrategyEvents') }}<select v-model="form.strategyEvents" class="app-control"><option value="both">{{ cw('technicalBothEvents') }}</option><option value="fills">{{ cw('technicalFills') }}</option><option value="alerts">{{ cw('technicalPine') }}</option></select></label>
        <details><summary>{{ cw('technicalParameters') }}</summary><label>Inputs (JSON)<textarea v-model="form.inputs" class="app-control" rows="4" spellcheck="false" /></label><label>Properties (JSON)<textarea v-model="form.props" class="app-control" rows="4" spellcheck="false" /></label></details>
        <p class="technical-hint">{{ cw('technicalScriptFrozen') }}</p>
      </template>
      <div class="technical-grid"><label>{{ cw('alertFrequency') }}<select v-model="form.once" class="app-control"><option :value="true">{{ cw('alertOnce') }}</option><option :value="false">{{ cw('technicalEveryClose') }}</option></select></label><label>{{ cw('technicalCooldown') }}<input v-model.number="form.cooldown" class="app-control" type="number" min="0" max="10080" required /></label></div>
      <div class="technical-grid"><label>{{ cw('alertExpires') }}<input v-model="form.expiresAt" class="app-control" type="datetime-local" /></label><label>{{ cw('technicalWarmup') }}<input v-model.number="form.initialBars" class="app-control" type="number" min="2" max="100000" required /></label></div>
      <fieldset class="technical-notify"><legend>{{ cw('alertNotify') }}</legend><label><input v-model="form.sound" type="checkbox" />{{ cw('alertSound') }}</label><label><input v-model="form.windows" type="checkbox" />{{ cw('alertDesktop') }}</label></fieldset>
      <p class="technical-hint">{{ cw('technicalCloseOnly') }}</p>
      <AlertRemoteChannels v-model="form.remote" />
      </fieldset>
      <p v-if="progress" role="status">{{ progress }}</p>
      <footer><button v-if="saving" type="button" class="app-button-secondary" @click="abort?.abort()">{{ cw('cancel') }}</button><button v-else type="button" class="app-button-secondary" @click="editing=false">{{ cw('cancel') }}</button><button type="submit" class="app-button-primary" :disabled="saving||!targetSymbols.length">{{ cw(saving?'technicalChecking':'technicalSave') }}</button></footer>
    </form>
    <div v-else class="technical-list">
      <button class="app-button-primary" type="button" :disabled="saving" @click="add">{{ cw('technicalAdd') }}</button>
      <p v-if="!technicalAlerts.length" class="technical-hint">{{ cw('technicalEmpty') }}</p>
      <article v-for="alert in technicalAlerts" :key="alert.id"><strong>{{ alert.name }}</strong><p>{{ description(alert) }} · {{ expired(alert)?cw('alertExpired'):cw(alert.enabled?'alertActive':'alertPaused') }}</p><p v-if="alert.lastTriggeredAt">{{ cw('alertLastTriggered') }} {{ formatDate(Date.parse(alert.lastTriggeredAt)) }}</p><AppFeedback :message="String(alert.configuration?.technicalError??'')" kind="warning" /><div class="technical-actions"><button class="app-button-secondary" type="button" :disabled="saving" @click="edit(alert)">{{ cw('alertEdit') }}</button><button class="app-button-secondary" type="button" :disabled="saving" @click="controller.change(alert)">{{ cw(alert.enabled?'alertPause':'alertResume') }}</button><button class="app-button-secondary" type="button" :disabled="saving" @click="controller.remove(alert)">{{ cw('alertDelete') }}</button></div></article>
    </div>
  </div>
</template>
<script setup lang="ts">
import {isTickTimeframe} from '@/modules/chartWorkspace/intervals.mjs'
import {computed,onBeforeUnmount,reactive,ref,shallowRef,watch} from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import ChartCalculationFields from './ChartCalculationFields.vue'
import AlertRemoteChannels from './AlertRemoteChannels.vue'
import {prepareRemoteDelivery} from '@/modules/research/webPush'
import type {createWorkspaceAlerts} from '@/modules/chartWorkspace/workspaceAlerts'
import type {WorkspaceDocument} from '@/modules/chartWorkspace/api'
import type {SerializedDrawing} from '@luxalgo/vela'
import type {ResearchAlertResponse,ResearchAlertCreateCommand} from '@/modules/research/contracts'
import {normalizeTechnicalSpec,technicalMetrics,technicalOperators,footprintAlertMetrics,footprintAlertOperators,type TechnicalSpec,type TechnicalCondition,type TechnicalFootprint} from '@/modules/chartWorkspace/technicalConditions.mjs'
import {footprintSettings,footprintRowTicks} from '@/modules/chartWorkspace/footprint.mjs'
import {captureTpoAlertSettings,tpoAlertLevels,type TechnicalTpo,type TpoAlertLevel} from '@/modules/chartWorkspace/tpoAlerts.mjs'
import {tpoRowTicks} from '@/modules/chartWorkspace/tpo.mjs'
import {armTechnicalSpec} from '@/modules/chartWorkspace/technicalAlertRules'
import {capturePineLibraries,pineLibraryCatalog} from '@/modules/chartWorkspace/pineLibraryCatalog'
import {captureTemplateStudies} from '@/modules/chartWorkspace/indicatorTemplates'
import {fromVela,timeframes} from '@/modules/chartWorkspace/provider'
import {cw,formatDate,workspaceMarketLabel} from '@/modules/chartWorkspace/locale'
import {alertDeliveryStatus} from '@/modules/research/alertDelivery'
import {webPushTechnicalEnabled,webPushBusy,webPushError,enableTechnicalWebPush,disableWebPush,syncWebPush} from '@/modules/research/webPush'
import {periodSettings} from '@/modules/chartWorkspace/customPeriods'
import {supportsTimeframe} from '@/modules/chartWorkspace/intervals.mjs'
import {chartSeriesForStyle,chartSeriesBars,chartPointLogical,type ChartSeriesSettings} from '@/modules/chartWorkspace/chartSeriesContext.mjs'
import {WorkspaceRenderer} from '@/modules/chartWorkspace/chartPresentation'
const pushError=computed(()=>webPushError.value?(['pushPermissionRequired','pushTooManyRules','pushTechnicalUnavailable','pushPayloadTooLarge'].includes(webPushError.value)?cw(webPushError.value):cw('pushSyncFailed')+' '+webPushError.value):'')
import type {ChartBar} from '@/modules/chartWorkspace/api'
import type {PriceChartBar} from '@/modules/chartWorkspace/priceCharts.mjs'

const props=defineProps<{controller:ReturnType<typeof createWorkspaceAlerts>;scripts:WorkspaceDocument[];watchlists:WorkspaceDocument[]}>()
const {technicalAlerts,saving,symbols,workspace}=props.controller
const editing=ref(false),progress=ref(''),frozen=shallowRef<TechnicalSpec>(),choices=shallowRef<{id:string;name:string;source:string;libraries?:Record<string,string>;inputs?:Record<string,any>;props?:Record<string,any>}[]>([])
const trendlines=shallowRef<SerializedDrawing[]>([])
const chartSettings=shallowRef<ChartSeriesSettings>(),lineSource=shallowRef<ChartBar[]>([])
const lineBars=computed(()=>{const cell=workspace.value?.active,info=symbols.value.find(symbol=>symbol.id===form.symbol);if(!cell||!info||form.timeframe!==(timeframes[cell.timeframe]??cell.timeframe))return [];try{return chartSeriesBars(lineSource.value,chartSettings.value,info,form.timeframe)}catch{return []}})
let abort:AbortController|undefined
const defaults=()=>({id:'',version:0,name:'',scope:'symbol',symbol:'',timeframe:'1h',kind:'conditions' as TechnicalSpec['kind'],combine:'all' as 'all'|'any',script:'',tpoSource:'',tpoLevel:'Poc' as TpoAlertLevel,title:'',strategyEvents:'both' as 'fills'|'alerts'|'both',inputs:'{}',props:'{}',once:false,cooldown:1,expiresAt:'',initialBars:1000,sound:true,windows:false})
const form=reactive({...defaults(),remote:''}),conditions=ref<TechnicalCondition[]>([])
const tpoChoices=shallowRef<{id:string;name:string;settings:TechnicalTpo}[]>([])
const selectedTpo=computed(()=>tpoChoices.value.find(source=>source.id===form.tpoSource)?.settings)
const enabledTpoLevels=computed(()=>tpoAlertLevels.filter(level=>selectedTpo.value?.[('extend'+level) as keyof TechnicalTpo]!=='none'&&selectedTpo.value!=null))
const tpoDescription=computed(()=>{const settings=selectedTpo.value;return settings?cw('technicalTpoParameters',{period:settings.periodCount+settings.periodUnit,block:settings.blockSize,ticks:settings.ticksPerRow,va:settings.valueAreaPct,zone:settings.timezone,session:cw('tpoSession_'+settings.session),splits:settings.splits.length,merges:settings.merges.length}):''})
watch(()=>form.tpoSource,()=>{if(!enabledTpoLevels.value.includes(form.tpoLevel))form.tpoLevel=enabledTpoLevels.value[0]??'Poc'},{flush:'sync'})
const footprint=reactive<TechnicalFootprint>({calculation:'aggregated',ticksPerRow:1,valueAreaPct:70,imbalancePct:300,stackedLevels:3,maxTicks:200000})
const metrics=computed(()=>form.kind==='footprint'?footprintAlertMetrics:technicalMetrics),operators=computed(()=>form.kind==='footprint'?footprintAlertOperators:technicalOperators)
const conditionDefault=():TechnicalCondition=>form.kind==='footprint'?{left:'footprint_delta',operator:'crosses_above',right:'number',value:0,second:100,lookback:1}:{left:'rsi',period:14,basis:'close',operator:'crosses_above',right:'number',right_period:20,value:70,second:80}
watch(()=>form.kind,kind=>{if(['footprint','tpo'].includes(kind))chartSettings.value=undefined;if(conditions.value.some(condition=>condition.left.startsWith('footprint_')!==(kind==='footprint')))conditions.value=[conditionDefault()]})
const targetSymbols=computed(()=>form.scope==='symbol'?[form.symbol].filter(Boolean):form.scope==='snapshot'?frozen.value?.symbols??[]:(props.watchlists.find(list=>list.id===form.scope)?.data.symbols as string[]??[]))
const periods=computed(()=>{
  const infos=targetSymbols.value.map(id=>symbols.value.find(symbol=>symbol.id===id)).filter(Boolean)
  const candidates=[...new Set([...(infos[0]?.timeframes??[]),...periodSettings.value.custom,form.timeframe])]
  return candidates.filter(tf=>infos.length&&infos.every(info=>supportsTimeframe(info,tf)))
})
watch(()=>form.script,id=>{const script=choices.value.find(item=>item.id===id);if(script){form.inputs=JSON.stringify(script.inputs??{},null,2);form.props=JSON.stringify(script.props??{},null,2)}})
function refreshChoices(){
  const cell=workspace.value?.active
  choices.value=[...(cell?captureTemplateStudies(cell).filter(study=>study.source).map((study,index)=>({...study,id:'active:'+index,name:cw('technicalChartScript',{name:study.name}),source:study.source!})):[]),...props.scripts.filter(script=>script.data.source&&!script.data.library_id).map(script=>({id:script.id,name:script.name,source:String(script.data.source)}))]
  trendlines.value=cell?.chart.drawings.all().filter(line=>['trendline','ray','extendedline'].includes(line.type)&&line.anchors.length>=2)??[]
  lineSource.value=cell?[...(WorkspaceRenderer.forHost(cell.host)?.sourceBars??[])] as ChartBar[]:[]
  tpoChoices.value=[]
  const renderer=cell?WorkspaceRenderer.forHost(cell.host):undefined,info=cell?symbols.value.find(item=>item.id===fromVela(cell.symbol)):undefined
  if(renderer&&info)for(const source of renderer.tpoSources.values()){
    if(!source.active||source.status.error||source.settings.rowSize==='auto'&&!source.profiles.length)continue
    const ticks=source.settings.rowSize==='manual'?source.settings.ticksPerRow:source.status.ticksPerRow||tpoRowTicks(lineSource.value,Number(info.metadata?.mintick),source.settings)
    const native=cell?.chart.indicators().find(handle=>handle.id===source.id),origin=source.id==='tpo'?'chart':native?.nativeType==='tpo-session'?'session':'periodic'
    const settings=captureTpoAlertSettings(source.settings,source.timezone,ticks,origin)
    if(settings)tpoChoices.value.push({id:source.id,name:origin==='chart'?cw('technicalTpoChart'):native?.title??cw(origin==='session'?'tpoSessionStudy':'tpoPeriodic'),settings})
  }
}
function add(){
  try{
    if(isTickTimeframe(workspace.value?.active?.timeframe))throw Error(cw('tickTechnicalUnavailable'))
    refreshChoices();frozen.value=undefined;Object.assign(form,defaults())
    const cell=workspace.value?.active;form.symbol=cell?fromVela(cell.symbol):symbols.value[0]?.id??'';form.timeframe=cell?(timeframes[cell.timeframe]??cell.timeframe):'1h'
    const style=cell?.chart.renderer.get('priceStyle');chartSettings.value=chartSeriesForStyle(style,cell?WorkspaceRenderer.forHost(cell.host)?.getConfig().chartTypes[String(style)]:undefined)
    if(style==='footprint'&&cell){
      const renderer=WorkspaceRenderer.forHost(cell.host),settings=footprintSettings(renderer?.getConfig().chartTypes.footprint),info=symbols.value.find(item=>item.id===form.symbol)
      const ticks=settings.rowSize==='manual'?settings.ticksPerRow:renderer?.footprintData?.footprints.size?renderer.footprintData.status.ticksPerRow:footprintRowTicks(lineSource.value,Number(info?.metadata?.mintick),settings)
      Object.assign(footprint,{calculation:settings.calculation,ticksPerRow:ticks,valueAreaPct:settings.valueAreaPct,imbalancePct:settings.imbalancePct,stackedLevels:settings.stackedLevels,maxTicks:settings.maxTicks});form.kind='footprint'
    }
    if(tpoChoices.value.length){form.tpoSource=tpoChoices.value[0]!.id;form.tpoLevel=selectedTpo.value!.level;form.kind='tpo'}
    form.initialBars=Math.max(2,Math.min(100000,cell?.chart.market.bars??1000))
    form.remote='';form.name=cw('technicalDefaultName');conditions.value=[conditionDefault()];editing.value=true;progress.value='';props.controller.error.value=''
  }catch(cause){props.controller.error.value=String(cause)}
}
function edit(alert:ResearchAlertResponse){
  try{
    const spec=normalizeTechnicalSpec(JSON.parse(String(alert.configuration?.technical)));refreshChoices();frozen.value=spec
    chartSettings.value=spec.chart
    if(spec.footprint)Object.assign(footprint,spec.footprint)
    if(spec.tpo)tpoChoices.value.unshift({id:'frozen',name:cw('technicalTpoSaved'),settings:spec.tpo})
    if(spec.source)choices.value.unshift({id:'frozen',name:cw('technicalFrozenScript'),source:spec.source,libraries:spec.libraries,inputs:spec.inputs,props:spec.props})
    Object.assign(form,defaults(),{id:alert.id,version:alert.version,name:alert.name,scope:spec.watchlist_name?'snapshot':'symbol',symbol:String(alert.configuration?.chartSymbolId),timeframe:spec.timeframe,kind:spec.kind,combine:spec.combine??'all',script:spec.source?'frozen':'',tpoSource:spec.tpo?'frozen':tpoChoices.value[0]?.id??'',tpoLevel:spec.tpo?.level??'Poc',title:spec.title??'',strategyEvents:spec.strategy_events??'both',inputs:JSON.stringify(spec.inputs??{},null,2),props:JSON.stringify(spec.props??{},null,2),once:alert.configuration?.once!==false,cooldown:alert.cooldownMinutes,expiresAt:dateValue(Date.parse(String(alert.configuration?.expiresAt??''))),initialBars:spec.initial_bars??1000,sound:alert.notificationChannels?.includes('sound')??false,windows:alert.notificationChannels?.includes('windows')??false})
    form.remote=String(alert.configuration?.delivery??'');conditions.value=spec.conditions??[conditionDefault()];editing.value=true;progress.value='';props.controller.error.value=''
  }catch(cause){props.controller.error.value=String(cause)}
}
async function save(){
  const primary=targetSymbols.value[0];if(!primary||saving.value)return
  const operation=new AbortController();abort=operation;progress.value=''
  const payload:ResearchAlertCreateCommand={symbol:symbols.value.find(symbol=>symbol.id===primary)?.name??primary,name:form.name.trim(),metric:'chart_technical',operator:'gte',threshold:1,enabled:true,cooldownMinutes:form.cooldown,notificationChannels:['in_app',...(form.sound?['sound' as const]:[]),...(form.windows?['windows' as const]:[])],configuration:{}}
  const saved=await props.controller.saveTechnical(form.id,form.version,payload,async()=>{
    let delivery
    try{delivery=form.remote?await prepareRemoteDelivery(form.remote,form.windows,true):{}}
    catch(cause){const message=String((cause as Error).message??cause);throw Error(message.startsWith('remote')?cw(message):message)}
    const remote=JSON.parse(form.remote||'{}')
    if(Object.prototype.hasOwnProperty.call(remote,'email'))payload.notificationChannels!.push('email')
    if(remote.webhook)payload.notificationChannels!.push('webhook')
    if(form.expiresAt&&new Date(form.expiresAt).getTime()<=Date.now())throw new Error(cw('alertExpiryPast'))
    const script=choices.value.find(item=>item.id===form.script)
    const object=(text:string)=>{const value=JSON.parse(text);if(!value||Array.isArray(value)||typeof value!=='object')throw new Error(cw('technicalInvalidInputs'));return value}
    if(form.kind==='tpo'&&!selectedTpo.value)throw Error(cw('technicalTpoUnavailable'))
    const spec:TechnicalSpec={version:1,kind:form.kind,timeframe:form.timeframe,chart:['footprint','tpo'].includes(form.kind)?undefined:chartSettings.value,combine:form.combine,conditions:['conditions','footprint'].includes(form.kind)?conditions.value:[],initial_bars:form.initialBars,
      ...(form.kind==='tpo'?{tpo:{...selectedTpo.value!,level:form.tpoLevel},title:form.name}:form.kind==='footprint'?{footprint:{...footprint},title:form.name}:form.kind==='conditions'?{}:{source:script?.source??'',libraries:script?.libraries??capturePineLibraries(script?.source??'',pineLibraryCatalog(props.scripts)),inputs:object(form.inputs),props:object(form.props),title:form.title,strategy_events:form.strategyEvents}),
      ...(form.scope!=='symbol'?{watchlist_name:form.scope==='snapshot'?frozen.value?.watchlist_name:props.watchlists.find(list=>list.id===form.scope)?.name}:{})}
    const armed=await armTechnicalSpec(spec,[...targetSymbols.value],operation.signal,(done,total)=>{progress.value=cw('technicalCheckProgress',{done,total})})
    if(armed.warnings.length)progress.value=armed.warnings.join('\n')
    return {...payload,configuration:{chartSymbolId:primary,once:form.once,technical:JSON.stringify(armed.spec),...delivery,...(form.expiresAt?{expiresAt:new Date(form.expiresAt).toISOString()}:{})}}
  })
  if(saved){editing.value=false;if(form.remote)await syncWebPush()}
  if(abort===operation)abort=undefined
}
function pickLine(condition:TechnicalCondition,id:string){const line=trendlines.value.find(line=>line.id===id);if(line){const [a,b]=line.anchors;Object.assign(condition,{time1:a!.time,time2:b!.time,price1:a!.price,price2:b!.price,bar_key1:chartSettings.value?.type!=='heikinashi'&&chartSettings.value?a!.barKey:undefined,bar_key2:chartSettings.value?.type!=='heikinashi'&&chartSettings.value?b!.barKey:undefined,bar_offset1:a!.barOffset,bar_offset2:b!.barOffset})}}
function anchorIndex(condition:TechnicalCondition,anchor:1|2){const position=chartPointLogical(lineBars.value,{time:condition[anchor===1?'time1':'time2']!,barKey:condition[anchor===1?'bar_key1':'bar_key2'],barOffset:condition[anchor===1?'bar_offset1':'bar_offset2']});return position==null?position:Math.round(position*1e9)/1e9}
function setAnchorTime(condition:TechnicalCondition,anchor:1|2,time:number){if(anchor===1)Object.assign(condition,{time1:time,bar_key1:undefined,bar_offset1:undefined});else Object.assign(condition,{time2:time,bar_key2:undefined,bar_offset2:undefined})}
function setAnchorBar(condition:TechnicalCondition,anchor:1|2,index:number){const nearest=Math.round(index),bar=lineBars.value[nearest] as PriceChartBar|undefined;if(!bar)return;const low=Math.floor(index),first=lineBars.value[low]!,next=lineBars.value[Math.ceil(index)]!,time=first.time+(next.time-first.time)*(index-low);if(anchor===1)Object.assign(condition,{time1:time,bar_key1:bar.key,bar_offset1:index-nearest});else Object.assign(condition,{time2:time,bar_key2:bar.key,bar_offset2:index-nearest})}
function metricLabel(metric:string){return ['rsi','sma','ema'].includes(metric)?metric.toUpperCase():cw('technicalMetric_'+metric)}
function description(alert:ResearchAlertResponse){try{const spec=JSON.parse(String(alert.configuration?.technical));const type=spec.chart?.type,chartName=type?cw('priceChart'+({renko:'Renko',range:'Range',linebreak:'LineBreak',kagi:'Kagi',pnf:'Pnf',heikinashi:'Heikin'} as Record<string,string>)[type])+' · ':'';return `${spec.timeframe} · ${chartName}${spec.watchlist_name?spec.watchlist_name+' · '+spec.symbols.length:symbols.value.find(symbol=>symbol.id===alert.configuration?.chartSymbolId)?.name??alert.symbol} · ${cw('technical'+({conditions:'Conditions',pine:'Pine',strategy:'Strategy',footprint:'Footprint',tpo:'Tpo'} as const)[spec.kind as TechnicalSpec['kind']])}${spec.tpo?' · '+cw('technicalTpoCrossed',{level:cw('tposhow'+spec.tpo.level)}):''}`}catch{return ''}}
function expired(alert:ResearchAlertResponse){return !!alert.configuration?.expiresAt&&Date.parse(String(alert.configuration.expiresAt))<=Date.now()}
function dateValue(time?:number){return time!=null&&Number.isFinite(time)?new Date(time-new Date(time).getTimezoneOffset()*60000).toISOString().slice(0,16):''}
onBeforeUnmount(()=>abort?.abort())
</script>
<style scoped>
.technical-alerts{flex:1;min-height:0;overflow:auto;padding:18px;scrollbar-gutter:stable;overscroll-behavior:contain}.technical-alerts form,.technical-list,.technical-fields{display:grid;gap:16px}.technical-fields{border:0;padding:0;min-width:0}.technical-alerts label{display:grid;gap:6px;font-size:13px;min-width:0}.technical-alerts .app-control{width:100%;min-height:38px}.technical-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.technical-condition{display:grid;gap:12px;min-width:0;border:1px solid var(--app-border);border-radius:7px;padding:12px}.technical-hint,article p{font-size:12px;line-height:1.6;color:var(--ui-muted);margin:0;white-space:pre-line;overflow-wrap:anywhere}.technical-notify{display:flex;flex-wrap:wrap;gap:14px;border:0;padding:0}.technical-notify label{display:flex;align-items:center;gap:6px}.technical-notify legend{font-size:13px;margin-bottom:10px}.technical-actions,footer{display:flex;flex-wrap:wrap;gap:8px}footer{justify-content:flex-end}article{display:grid;gap:10px;border-top:1px solid var(--app-border);padding-top:16px}details label{margin-top:12px}textarea{font-family:monospace;resize:vertical}summary{font-size:13px;cursor:pointer}@media(max-width:440px){.technical-grid{grid-template-columns:1fr}}
</style>
