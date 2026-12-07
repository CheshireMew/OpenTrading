<template>
  <Teleport v-if="host" :to="host">
    <div class="cw-paper-settings">
      <p class="cw-paper-market">{{ symbolName(t.symbol.value) }} · {{ cw(replay ? 'replay' : 'paperTrading') }}</p>
      <nav class="cw-paper-sections" :aria-label="cw('paperTradingSettingsSection')">
        <button v-for="item in sections" :key="item.id" type="button" :aria-pressed="section===item.id" @click="select(item.id)">{{ cw(item.label) }}</button>
      </nav>
      <form v-if="section==='capital'" data-trading-settings="capital" @submit.prevent="saveCapital">
        <dl><dt>{{ cw('paperEquity') }}</dt><dd>{{ formatNumber(t.capital.value.equity,2) }} {{ unit }}</dd><dt>{{ cw('paperPositionCapital') }}</dt><dd>{{ formatNumber(t.capital.value.used,2) }}</dd><dt>{{ cw('paperReserved') }}</dt><dd>{{ formatNumber(t.capital.value.reserved,2) }}</dd><dt>{{ cw('paperAvailable') }}</dt><dd>{{ formatNumber(t.capital.value.available,2) }} {{ unit }}</dd></dl>
        <label>{{ cw('paperTotalCapital') }} ({{ unit }})<input v-model="initialCapital" type="number" min="0" step="any" required :disabled="!t.capital.value.canConfigure" /></label>
        <p v-if="!t.capital.value.canConfigure" class="cw-paper-hint">{{ cw('paperCapitalLocked') }}</p>
        <div class="cw-paper-actions"><button type="submit" :disabled="!t.capital.value.canConfigure||t.loading.value">{{ cw('save') }}</button></div>
      </form>
      <form v-else-if="section==='costs'" data-trading-settings="costs" @submit.prevent="saveCosts">
        <label v-if="!replay">{{ cw('paperExecutionModel') }}<select v-model="executionMode" :disabled="locked"><option value="assumed">{{ cw('paperAssumedExecution') }}</option><option value="book" :disabled="!bookMarket(t.symbol.value)">{{ cw('paperBookExecution') }}</option></select></label>
        <div class="cw-paper-fields"><label v-if="executionMode!=='book'">{{ cw('paperMakerFee') }} (%)<input v-model="makerFee" type="number" min="0" max="10" step="any" required :disabled="locked" /></label><label>{{ cw('paperTakerFee') }} (%)<input v-model="takerFee" type="number" min="0" max="10" step="any" required :disabled="locked" /></label></div>
        <div v-if="executionMode!=='book'" class="cw-paper-fields cw-paper-execution"><label>{{ cw('paperSpread') }} (%)<input v-model="spreadRate" type="number" min="0" max="10" step="any" required :disabled="locked" /></label><label>{{ cw('paperSlippage') }} (%)<input v-model="slippageRate" type="number" min="0" max="10" step="any" required :disabled="locked" /></label><label class="cw-paper-depth">{{ cw('paperImpactDepth') }} ({{ unit }})<input v-model="impactDepth" type="number" min="0" step="any" required :disabled="locked" /></label></div>
        <p class="cw-paper-hint">{{ cw(executionMode==='book'?'paperBookExecutionHint':'paperExecutionHint') }}</p>
        <label v-if="fundingMarket(t.symbol.value)" class="cw-paper-checkbox"><input v-model="chargeFunding" type="checkbox" :disabled="locked" />{{ cw('paperChargeFunding') }}</label>
        <p class="cw-paper-hint">{{ cw(locked?'paperCostsLocked':'paperCostsHint') }}</p>
        <dl><dt>{{ cw('paperFeesPaid') }}</dt><dd>{{ formatNumber(account.fees,8) }} {{ unit }}</dd><dt>{{ cw('paperFundingPaid') }}</dt><dd>{{ formatNumber(account.funding.reduce((sum,row)=>sum+row.payment,0),8) }} {{ unit }}</dd></dl>
        <dl v-if="account.priceCosts.spread||account.priceCosts.slippage||account.priceCosts.impact"><dt>{{ cw('paperSpreadCost') }}</dt><dd>{{ formatNumber(account.priceCosts.spread,8) }} {{ unit }}</dd><dt>{{ cw('paperSlippageCost') }}</dt><dd>{{ formatNumber(account.priceCosts.slippage,8) }} {{ unit }}</dd><dt>{{ cw('paperImpactCost') }}</dt><dd>{{ formatNumber(account.priceCosts.impact,8) }} {{ unit }}</dd></dl>
        <div class="cw-paper-actions"><button type="submit" :disabled="locked||t.loading.value||saving">{{ cw('save') }}</button></div>
      </form>
      <form v-else data-trading-settings="margin" @submit.prevent="saveMargin">
        <div class="cw-paper-fields"><label>{{ cw('paperMarginSettings') }}<select v-model="marginMode" :disabled="locked"><option value="cash">{{ cw('paperCashMargin') }}</option><option value="isolated">{{ cw('paperIsolated') }}</option><option value="cross">{{ cw('paperCross') }}</option></select></label><label v-if="marginMode!=='cash'">{{ cw('paperLeverage') }}<input v-model="leverage" type="number" min="1" max="100" step="any" required :disabled="locked" /></label></div>
        <label v-if="marginMode!=='cash'">{{ cw('paperMaintenanceRate') }} (%)<input v-model="maintenance" type="number" min="0" :max="100/Number(leverage)" step="any" required :disabled="locked" /></label>
        <dl v-if="account.position?.margin"><dt>{{ cw(account.position.margin.mode==='cross'?'paperCrossUsed':'paperIsolatedCollateral') }}</dt><dd>{{ formatNumber(account.used,4) }} {{ unit }}</dd><dt>{{ cw(account.position.margin.mode==='cross'?'paperCrossEquity':'paperMarginEquity') }}</dt><dd>{{ formatNumber(account.marginEquity,4) }} {{ unit }}</dd><dt>{{ cw('paperLiquidationRequired') }}</dt><dd>{{ formatNumber(account.marginRequirement,4) }} {{ unit }}</dd><dt>{{ cw('paperLiquidationPrice') }}</dt><dd>{{ formatNumber(account.liquidationPrice,8) }}</dd></dl>
        <p class="cw-paper-hint">{{ cw(locked?'paperCostsLocked':'paperMarginHint') }}</p>
        <div class="cw-paper-actions"><button type="submit" :disabled="locked||t.loading.value">{{ cw('save') }}</button></div>
      </form>
      <p v-if="error||t.costError.value" class="cw-paper-error" role="alert">{{ error||t.costError.value }}</p>
      <p v-else-if="saved" class="cw-paper-saved" role="status">{{ cw('saved') }}</p>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { WorkspaceReplay } from '@/modules/chartWorkspace/workspaceReplay'
import type { WorkspacePaper } from '@/modules/chartWorkspace/workspacePaper'
import { TRADING_SETTINGS_SECTION } from '@/modules/chartWorkspace/chartPresentation'
import { cw, symbolName, symbolUnit, formatNumber } from '@/modules/chartWorkspace/locale'
import { fundingMarket,bookMarket } from '@/modules/chartWorkspace/executionCosts'

const props=defineProps<{workspace?:VelaWorkspace;target:WorkspaceReplay|WorkspacePaper;replay:boolean}>()
const t=computed(()=>props.target),account=computed(()=>t.value.account)
const unit=computed(()=>symbolUnit(t.value.symbol.value))
const locked=computed(()=>!!account.value.position||!!account.value.pendingOrders.length)
const sections=[{id:'capital',label:'paperTotalCapital'},{id:'costs',label:'paperCosts'},{id:'margin',label:'paperMarginSettings'}] as const
type Section=typeof sections[number]['id']
const section=ref<Section>('capital'),host=shallowRef<HTMLElement>()
const initialCapital=ref(''),makerFee=ref(''),takerFee=ref(''),chargeFunding=ref(false)
const spreadRate=ref(''),slippageRate=ref(''),impactDepth=ref('')
const executionMode=ref<'assumed'|'book'>('assumed')
const marginMode=ref<'cash'|'isolated'|'cross'>('cash'),leverage=ref('10'),maintenance=ref('0.5')
const error=ref(''),saved=ref(false),saving=ref(false)

function select(next:Section){
  section.value=next;error.value='';saved.value=false
  const target=t.value
  initialCapital.value=String(target.capital.value.initial)
  makerFee.value=String(target.costs.value.maker*100);takerFee.value=String(target.costs.value.taker*100)
  chargeFunding.value=target.costs.value.funding
  executionMode.value=target.costs.value.mode??'assumed'
  spreadRate.value=String((target.costs.value.spread??0)*100);slippageRate.value=String((target.costs.value.slippage??0)*100);impactDepth.value=String(target.costs.value.impactDepth??0)
  marginMode.value=target.margin.value.mode;leverage.value=String(marginMode.value==='cash'?10:target.margin.value.leverage);maintenance.value=String(marginMode.value==='cash'?.5:target.margin.value.maintenance*100)
}
function result(success:boolean){saved.value=success;error.value=success?'':t.value.error.value}
function saveCapital(){result(t.value.setInitialBalance(Number(initialCapital.value)))}
async function saveCosts(){
  saving.value=true;error.value='';saved.value=false
  try { result(await t.value.setCosts({maker:Number(makerFee.value)/100,taker:Number(takerFee.value)/100,funding:chargeFunding.value,
    ...(executionMode.value==='book'?{mode:'book' as const}: {
    ...(Number(spreadRate.value)!==0?{spread:Number(spreadRate.value)/100}:{}),
    ...(Number(slippageRate.value)!==0?{slippage:Number(slippageRate.value)/100}:{}),
    ...(Number(impactDepth.value)!==0?{impactDepth:Number(impactDepth.value)}:{})})})) }
  finally {saving.value=false}
}
function saveMargin(){result(t.value.setMargin(marginMode.value==='cash'?{mode:'cash',leverage:1,maintenance:0}:{mode:marginMode.value,leverage:Number(leverage.value),maintenance:Number(maintenance.value)/100}))}
watch(()=>[props.target,props.target.symbol.value?.id,host.value],()=>select('capital'))
watch(()=>props.workspace,(workspace,_old,cleanup)=>{
  host.value=undefined
  if(!workspace)return
  const root=workspace.context().host
  let paneObserver:MutationObserver|undefined,observedPane:Element|undefined
  const scan=()=>{
    const dialog=root.querySelector<HTMLElement>('.vela-dialog--settings')
    const tabs=dialog?[...dialog.querySelectorAll<HTMLButtonElement>('.vela-sd-rail>.vela-sd-tab')]:[]
    const index=tabs.findIndex(tab=>[TRADING_SETTINGS_SECTION,cw('paperTradingSettingsSection')].includes(tab.textContent??''))
    const pane=index<0?undefined:dialog?.querySelector('.vela-sd-pane')?.children[index]
    if(!pane){host.value=undefined;paneObserver?.disconnect();observedPane=undefined;return}
    if(pane!==observedPane){
      paneObserver?.disconnect();observedPane=pane
      const update=()=>dialog?.classList.toggle('cw-paper-settings-active',(pane as HTMLElement).style.display==='block')
      paneObserver=new MutationObserver(update);paneObserver.observe(pane,{attributes:true,attributeFilter:['style']});update()
    }
    let target=pane.querySelector<HTMLElement>(':scope>.cw-paper-settings-host')
    if(!target){target=root.ownerDocument.createElement('div');target.className='cw-paper-settings-host';pane.replaceChildren(target)}
    host.value=target
  }
  const observer=new MutationObserver(scan)
  observer.observe(root,{childList:true,subtree:true});scan()
  cleanup(()=>{observer.disconnect();paneObserver?.disconnect();host.value=undefined})
},{immediate:true,flush:'post'})
</script>

<style>
.cw-paper-settings{color:var(--vela-fg);font:13px/1.5 Arial,"Microsoft YaHei",sans-serif;padding-top:6px}
.cw-paper-market{margin:0 0 16px;color:var(--vela-fg-muted);font-size:12px}
.cw-paper-sections{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:20px;border-bottom:1px solid var(--vela-border);padding-bottom:8px}
.cw-paper-settings button{font:inherit;color:inherit;cursor:pointer;border:1px solid transparent;border-radius:4px;background:transparent;padding:5px 10px;min-height:30px}
.cw-paper-settings button:hover,.cw-paper-sections button[aria-pressed=true]{background:var(--vela-hover)}
.cw-paper-sections button[aria-pressed=true]{color:var(--vela-fg-bright)}
.cw-paper-settings form{display:grid;gap:16px}
.cw-paper-settings label{display:grid;gap:6px;min-width:0;font-size:12px;color:var(--vela-fg-muted)}
.cw-paper-settings :is(input,select){width:100%;min-width:0;box-sizing:border-box;min-height:32px;padding:5px 8px;font:inherit;color:var(--vela-fg);background:var(--vela-surface-sunken);border:1px solid var(--vela-border-strong);border-radius:4px}
.cw-paper-settings :is(button,input,select):disabled{opacity:.5;cursor:default}
.cw-paper-settings :is(button,input,select):focus-visible{outline:2px solid var(--vela-focus);outline-offset:1px}
.cw-paper-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.cw-paper-depth{grid-column:1/-1}
.cw-paper-settings .cw-paper-checkbox{display:flex;align-items:center;gap:8px}
.cw-paper-checkbox input{width:15px;min-height:15px;margin:0;accent-color:var(--vela-selected-bg)}
.cw-paper-settings dl{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 12px;margin:0;font-size:12px}
.cw-paper-settings dt{color:var(--vela-fg-muted)}.cw-paper-settings dd{margin:0;text-align: left}
.cw-paper-hint{margin:0;color:var(--vela-fg-muted);font-size:11px;line-height:1.7}
.cw-paper-actions{display:flex;justify-content:flex-end}
.cw-paper-actions button{background:var(--vela-selected-bg);color:var(--vela-selected-fg)}
.cw-paper-error,.cw-paper-saved{margin:12px 0 0;font-size:12px}.cw-paper-error{color:var(--ui-negative)}.cw-paper-saved{color:var(--vela-fg-muted)}
.cw-paper-settings-active>.vela-dialog-footer{display:none}
@media(max-width:600px){.cw-paper-fields{grid-template-columns:minmax(0,1fr)}.cw-paper-settings :is(button,input,select){min-height:36px}}
</style>
