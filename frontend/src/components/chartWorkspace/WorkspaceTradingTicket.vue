<template>
  <div class="cw-ticket" :class="{'cw-ticket-docked':docked}">
    <div class="cw-ticket-quick">
      <select v-model="kind" :aria-label="cw('paperOrderType')" class="cw-ticket-kind">
        <option value="market">{{ cw('paperMarketOrder') }}</option><option value="limit">{{ cw('paperLimitOrder') }}</option><option value="stop">{{ cw('paperStopOrder') }}</option>
      </select>
      <button type="button" class="cw-replay-sell" :disabled="disabled(-1)" :aria-label="actionLabel(-1)" @click="submit(-1)"><IconArrowDownRight />{{ actionLabel(-1) }}</button>
      <WorkspaceQuantityField v-model="t.amount.value" :label="cw(t.margin.value.mode!=='cash'?'paperMarginAmount':'replayAmount')" :unit="unit" compact />
      <button type="button" class="cw-replay-buy" :disabled="disabled(1)" :aria-label="actionLabel(1)" @click="submit(1)"><IconArrowUpRight />{{ actionLabel(1) }}</button>
      <button ref="optionsToggle" type="button" class="cw-ticket-icon cw-ticket-options-toggle" :aria-label="cw('paperOrderOptions')" :title="cw('paperOrderOptions')" :aria-expanded="!!panel" @click="panel?closeOptions():toggle('options')"><IconDotsVertical /></button>
    </div>
    <div v-if="kind!=='market'" class="cw-ticket-price">
      <label>{{ cw(kind==='stop'?'paperTriggerPrice':'replayPrice') }}<input v-model="price" type="number" min="0" step="any" :placeholder="cw('paperEnterPrice')" /></label>
      <span>{{ cw(kind==='stop'?'paperStopHint':'paperLimitHint') }}</span>
    </div>
    <div v-if="panel==='options'" class="cw-ticket-options-panel">
      <div class="cw-ticket-options-grid">
        <button type="button" @click="toggle(order?'plan':'bracket')">{{ cw('paperTradingPlan') }}</button>
        <button v-if="account.pendingOrders.length" type="button" @click="toggle('orders')">{{ cw('paperWorkingOrders') }} <b>{{ account.pendingOrders.length }}</b></button>
        <button v-if="account.trades.length" type="button" class="cw-ticket-history" @click="showHistory">{{ cw('replayTrades',{count:account.trades.length}) }}</button>
      </div>
      <div class="cw-ticket-available" :title="cw('paperAvailableHint')">{{ cw('paperAvailable') }} <b>{{ formatNumber(t.capital.value.available,2) }}</b> {{ unit }}</div>
      <div v-if="t.margin.value.mode!=='cash'" class="cw-ticket-available">{{ cw('paperTradeValue') }} <b>{{ plannedNotional }}</b> {{ unit }}</div>
      <div class="cw-ticket-allocation">
        <button v-for="percent in [10,25,50,100]" :key="percent" type="button" @click="allocate(percent)">{{ percent }}%</button>
      </div>
    </div>
    <div v-else-if="panel" class="cw-ticket-panel-header"><button type="button" class="cw-ticket-back" @click="toggle('options')"><IconChevronLeft />{{ cw('paperOrderOptions') }}</button></div>
    <div v-if="panel==='options'&&(t.costs.value.spread||t.costs.value.mode==='book')" class="cw-ticket-quotes"><span>{{ cw(t.costs.value.mode==='book'?'paperBookBid':'paperSimulatedBid') }} <b>{{ formatNumber(account.executableQuote(-1,account.price,t.costs.value),8) }}</b></span><span>{{ cw(t.costs.value.mode==='book'?'paperBookAsk':'paperSimulatedAsk') }} <b>{{ formatNumber(account.executableQuote(1,account.price,t.costs.value),8) }}</b></span></div>
    <div v-if="panel==='bracket'" class="cw-ticket-body">
      <div class="cw-ticket-levels">
        <label>{{ cw('replayTP') }}<input v-model="entryTP" type="number" min="0" step="any" :placeholder="cw('paperOptional')" /></label>
        <label>{{ cw('replaySL') }}<input v-model="entrySL" type="number" min="0" step="any" :placeholder="cw('paperOptional')" /></label>
      </div>
    </div>
    <div v-if="position" class="cw-ticket-position">
      <span :class="position.side===1?'cw-ticket-positive':'cw-ticket-negative'">{{ cw(position.side===1?'replayLong':'replayShort') }}</span>
      <strong>{{ formatQuantity(position.quantity) }} <small>{{ base }}</small></strong>
      <span :title="cw('paperAveragePrice')">@ {{ formatNumber(position.price,8) }}</span>
      <span v-if="position.margin">{{ cw('paperLiquidationPrice') }} {{ formatNumber(account.liquidationPrice,8) }}</span>
      <div class="cw-ticket-position-actions">
        <button type="button" :aria-expanded="panel==='reduce'" :disabled="t.loading.value" @click="toggle('reduce')">{{ cw('paperReduce') }}</button>
        <button type="button" :aria-expanded="panel==='plan'" @click="toggle('plan')">{{ cw('paperPlan') }}</button>
        <button type="button" class="cw-ticket-close" :disabled="t.loading.value" @click="closePosition">{{ cw('paperCloseAll') }}</button>
      </div>
    </div>
    <form v-if="panel==='reduce'&&position" class="cw-ticket-body" @submit.prevent="reduce">
      <WorkspaceQuantityField v-model="closeQuantity" :max="position.quantity" :step="step" :unit="base" />
      <div class="cw-ticket-actions"><span>{{ cw('paperEstimatedPnl') }} <b :class="pnlClass(closeProfit??0)">{{ formatNumber(closeProfit) }} {{ unit }}</b></span><button type="submit" :disabled="t.loading.value||!(closeQuantity>0)">{{ cw('paperReduceAtMarket') }}</button></div>
      <p v-if="closeEstimate?.remaining" class="cw-ticket-muted">{{ cw('paperBookExecutableQuantity') }} {{ formatQuantity(closeEstimate.quantity) }} {{ base }}</p>
    </form>
    <section v-if="panel==='plan'&&order" class="cw-ticket-body" :aria-label="cw('paperTradingPlan')">
      <form @submit.prevent="saveProtection">
        <div class="cw-ticket-levels">
          <label>{{ cw('paperFullTP') }}<input v-model="planTP" type="number" min="0" step="any" :placeholder="cw('paperOptional')" /></label>
          <label>{{ cw('paperFullSL') }}<input v-model="planSL" type="number" min="0" step="any" :placeholder="cw('paperOptional')" /></label>
        </div>
        <div class="cw-ticket-actions"><button type="submit" :disabled="t.loading.value">{{ cw('paperSavePlan') }}</button></div>
      </form>
      <ul v-if="order.exits.length" class="cw-ticket-orders">
        <li v-for="exit in order.exits" :key="exit.target">
          <span :class="exit.kind==='tp'?'cw-ticket-positive':'cw-ticket-negative'">{{ cw(exit.kind==='tp'?'replayTP':'replaySL') }}</span>
          <button type="button" :title="cw('paperEditOrder')" @click="edit(exit.target,exit.price)">{{ formatNumber(exit.price,8) }}</button>
          <span>{{ exit.quantity===undefined?cw('paperEntireRemainder'):formatQuantity(exit.quantity)+' '+base }}</span>
          <button type="button" class="cw-ticket-icon" :disabled="t.loading.value" :aria-label="cw('replayCancel')" @click="account.cancel(exit.target,stamp())"><IconX /></button>
        </li>
      </ul>
      <details class="cw-ticket-partial">
        <summary>{{ cw('paperAddPartialExit') }}</summary>
        <form @submit.prevent="addPartial">
          <label>{{ cw('replayPrice') }}<input v-model="partialPrice" type="number" min="0" step="any" required /></label>
          <WorkspaceQuantityField v-model="partialQuantity" :max="order.quantity" :step="step" :unit="base" />
          <div class="cw-ticket-actions"><button type="submit" :disabled="t.loading.value||!account.exitKind(Number(partialPrice))">{{ cw(account.exitKind(Number(partialPrice))==='tp'?'replayLimitTP':'replayStopOrder') }}</button></div>
        </form>
      </details>
    </section>
    <section v-if="panel==='orders'" class="cw-ticket-body" :aria-label="cw('paperWorkingOrders')">
      <ul class="cw-ticket-orders"><li v-for="entry in account.pendingOrders" :key="entry.id">
        <span>{{ cw(entry.kind==='stop'?'paperStopOrder':'paperLimitOrder') }} · {{ cw(entry.side===1?'replayBuy':'replaySell') }}</span>
        <button type="button" :title="cw('paperEditOrder')" @click="edit(`order:${entry.id}`,entry.price)">{{ formatNumber(entry.price,8) }}</button>
        <span>{{ formatQuantity(entry.quantity) }} {{ base }}</span>
        <button type="button" class="cw-ticket-icon" :disabled="t.loading.value" :aria-label="cw('replayCancel')" @click="account.cancel(`order:${entry.id}`,stamp())"><IconX /></button>
      </li></ul>
      <div v-if="account.pendingOrders.length" class="cw-ticket-actions"><button type="button" :disabled="t.loading.value" @click="account.cancelAll(stamp())">{{ cw('paperCancelAll') }}</button></div>
      <p v-else class="cw-ticket-muted">{{ cw('paperNoWorkingOrders') }}</p>
    </section>
    <p v-if="t.costError.value" class="cw-ticket-error" role="alert">{{ t.costError.value }}</p>
    <p v-if="error" class="cw-ticket-error" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import IconArrowDownRight from '@tabler/icons-vue/icons/IconArrowDownRight'
import IconArrowUpRight from '@tabler/icons-vue/icons/IconArrowUpRight'
import IconDotsVertical from '@tabler/icons-vue/icons/IconDotsVertical'
import IconX from '@tabler/icons-vue/icons/IconX'
import IconChevronLeft from '@tabler/icons-vue/icons/IconChevronLeft'
import type { WorkspaceReplay } from '@/modules/chartWorkspace/workspaceReplay'
import type { WorkspacePaper } from '@/modules/chartWorkspace/workspacePaper'
import type { WorkspaceTradingOrders } from '@/modules/chartWorkspace/workspaceTradingOrders'
import type { OrderKind, OrderTarget, Side } from '@/modules/chartWorkspace/replayModel'
import { cw, symbolUnit, formatNumber } from '@/modules/chartWorkspace/locale'
import { formatQuantity, quantityAtPercent,quantityForOrder } from '@/modules/chartWorkspace/replayQuantity'
import WorkspaceQuantityField from './WorkspaceQuantityField.vue'
import { executionFill,orderReference } from '@/modules/chartWorkspace/executionCosts'
import { rememberPreferences } from '@/composables/rememberPreferences'

const props=defineProps<{target:WorkspaceReplay|WorkspacePaper;orders:WorkspaceTradingOrders;time?:number;docked?:boolean}>()
const emit=defineEmits<{history:[]}>()
const t=computed(()=>props.target),account=computed(()=>t.value.account),position=computed(()=>account.value.position),order=computed(()=>account.value.order)
const unit=computed(()=>t.value.symbol.value?.metadata?.quote_unit==='points'?symbolUnit(t.value.symbol.value):t.value.symbol.value?.currency??''),base=computed(()=>String(t.value.symbol.value?.metadata?.basecurrency??''))
const step=computed(()=>Number(t.value.symbol.value?.metadata?.mincontract)||0.00000001)
const kind=ref<OrderKind>('market'),price=ref(''),panel=ref<'options'|'bracket'|'plan'|'reduce'|'orders'>(),error=ref('')
rememberPreferences('trading-ticket', { kind }, { kind: value => ['market', 'limit', 'stop'].includes(value) })
const optionsToggle=ref<HTMLButtonElement>()
const plannedNotional=computed(()=>{
  void account.value.liquidityRevision
  const target=t.value,reference=account.value.price,level=kind.value==='market'?reference:Number(price.value),settings=target.costs.value
  const sides:Side[]=position.value?[position.value.side]:[-1,1]
  const values=sides.map(side=>{
    const quantity=quantityForOrder(target.amount.value,side,kind.value,level,reference,settings,target.margin.value,step.value,account.value.liquidity)
    if(settings.mode==='book'&&kind.value==='market'){const plan=account.value.liquidity?.plan(side,quantity);return plan?plan.execution.price*plan.quantity:NaN}
    return executionFill(orderReference(kind.value,side,level,reference,settings),side,quantity,settings,kind.value==='limit').price*quantity
  }).filter(Number.isFinite)
  const low=Math.min(...values),high=Math.max(...values)
  return values.length?Math.abs(high-low)<.005?formatNumber(low,2):`${formatNumber(low,2)}–${formatNumber(high,2)}`:'—'
})
const entryTP=ref(''),entrySL=ref(''),planTP=ref(''),planSL=ref(''),partialPrice=ref(''),partialQuantity=ref(0),closeQuantity=ref(0)
const stamp=()=>props.time??Date.now()
const reducing=(side:Side)=>!!position.value&&position.value.side!==side
const actionLabel=(side:Side)=>cw(position.value?(reducing(side)?'paperReduce':'paperAdd'):(side===1?'replayBuy':'replaySell'))
const disabled=(side:Side)=>!t.value.symbol.value||t.value.loading.value||(!position.value&&account.value.side!==undefined&&account.value.side!==side)
const pnlClass=(value:number)=>value>0?'cw-ticket-positive':value<0?'cw-ticket-negative':''
const closeEstimate=computed(()=>{void account.value.liquidityRevision;return account.value.estimateClose(closeQuantity.value)})
const closeProfit=computed(()=>closeEstimate.value?.profit)
const level=(value:string|number)=>String(value).trim()?t.value.roundedPrice(Number(value)):undefined
function toggle(next:typeof panel.value){
  error.value=''
  if(panel.value===next){panel.value=undefined;return}
  panel.value=next
  if(next==='reduce')closeQuantity.value=position.value?.quantity??0
  if(next==='plan'){
    planTP.value=String(order.value?.exits.find(exit=>exit.kind==='tp'&&exit.quantity===undefined)?.price??'')
    planSL.value=String(order.value?.exits.find(exit=>exit.kind==='sl'&&exit.quantity===undefined)?.price??'')
    partialQuantity.value=quantityAtPercent(order.value?.quantity??0,25,step.value)
  }
}
function closeOptions(){panel.value=undefined;void nextTick(()=>optionsToggle.value?.focus({preventScroll:true}))}
function allocate(percent:number){t.value.amount.value=Number((Math.max(0,t.value.capital.value.available)*percent/100).toFixed(8));closeOptions()}
function showHistory(){closeOptions();emit('history')}
async function submit(side:Side){
  error.value=''
  const protection=!reducing(side)&&panel.value==='bracket'?{takeProfit:level(entryTP.value),stopLoss:level(entrySL.value)}:{}
  const success=await props.orders.place(side,kind.value,kind.value==='market'?account.value.price:t.value.roundedPrice(Number(price.value)),protection)
  if(success&&panel.value==='bracket')panel.value=undefined
}
async function reduce(){error.value='';if(await props.orders.reduce(closeQuantity.value))panel.value=undefined}
async function closePosition(){if(position.value&&await props.orders.reduce(position.value.quantity))panel.value=undefined}
function saveProtection(){
  error.value=''
  if(!account.value.setProtection({takeProfit:level(planTP.value),stopLoss:level(planSL.value)},stamp()))error.value=cw(account.value.lastError||'paperInvalidProtection')
  else panel.value=undefined
}
function addPartial(){
  error.value=''
  if(!account.value.addExit(t.value.roundedPrice(Number(partialPrice.value)),stamp(),partialQuantity.value))error.value=cw('paperInvalidPartialExit')
  else partialPrice.value=''
}
function edit(target:OrderTarget,price:number){props.orders.openEditor(target,price);panel.value=undefined}
watch(kind,value=>{error.value='';if(value!=='market'&&account.value.price>0)price.value=String(t.value.roundedPrice(account.value.price))})
watch(()=>[props.target,props.target.symbol.value?.id],()=>{panel.value=undefined;price.value='';entryTP.value=entrySL.value='';error.value=''})
watch(()=>position.value?.quantity,quantity=>{if(quantity!==undefined)closeQuantity.value=Math.min(closeQuantity.value,quantity);else if(panel.value==='reduce'||panel.value==='plan')panel.value=undefined})
</script>

<style scoped>


.cw-ticket{flex:1;min-width:0;font-variant-numeric:tabular-nums}.cw-ticket button,.cw-ticket select,.cw-ticket input{font:inherit;color:inherit;box-sizing:border-box;min-height:29px;border:1px solid var(--cw-border);border-radius:5px;background:var(--cw-input);outline:none}.cw-ticket button{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:4px 8px;cursor:pointer;white-space:nowrap}.cw-ticket button:hover{background:var(--cw-hover)}.cw-ticket button:disabled{opacity:.4;cursor:default}.cw-ticket :is(button,input,select):focus-visible{outline:2px solid var(--cw-accent);outline-offset:1px}.cw-ticket input{width:100%;min-width:0;padding:5px 8px}.cw-ticket select{padding:4px 6px;cursor:pointer}.cw-ticket svg{width:15px;height:15px;flex-shrink:0;stroke-width:1.7}.cw-ticket label{display:grid;gap:5px;color:var(--cw-muted);font-size:11px}.cw-ticket input{color:var(--cw-text);font-size:12px}.cw-ticket-quick{display:flex;align-items:center;gap:5px;min-width:0}.cw-ticket-kind{max-width:90px;flex-shrink:0}.cw-ticket-quick :deep(.cw-quantity-field){flex:1;width:132px;min-width:60px}.cw-ticket-quick :deep(label){display:flex;align-items:center;gap:5px}.cw-ticket-quick :deep(.cw-quantity-label){display:none}.cw-ticket-quick :deep(input){width:100%;min-width:0;min-height:29px;border:1px solid var(--cw-border);border-radius:5px;background:var(--cw-input);color:inherit;font:inherit;padding:4px 7px}.cw-ticket .cw-replay-sell{color:var(--ui-negative);background:color-mix(in srgb,var(--ui-negative) 8%,var(--cw-panel));border-color:color-mix(in srgb,var(--ui-negative) 35%,transparent)}.cw-ticket .cw-replay-buy{color:var(--ui-positive);background:color-mix(in srgb,var(--ui-positive) 8%,var(--cw-panel));border-color:color-mix(in srgb,var(--ui-positive) 35%,transparent)}.cw-ticket .cw-ticket-icon{width:26px;min-width:26px;padding:3px;border-color:transparent;background:transparent}.cw-ticket-price{display:flex;gap:12px;align-items:center;padding-top:9px}.cw-ticket-price label{display:flex;align-items:center;gap:8px;white-space:nowrap}.cw-ticket-price input{width:130px}.cw-ticket-price>span{font-size:10px;color:var(--cw-muted);max-width:180px;line-height:1.5}.cw-ticket-options-grid{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:6px;font-size:10px;color:var(--cw-muted)}.cw-ticket-options-grid button{font-size:10px;min-height:20px;padding:0;border:0;background:transparent;color:var(--cw-muted)}.cw-ticket-options-grid b{font-weight:500;color:var(--cw-text)}.cw-ticket-allocation{display:flex;gap:5px;align-items:center;padding-top:8px}.cw-ticket-allocation button{flex:1;min-height:24px;font-size:10px;color:var(--cw-muted);background:transparent}.cw-ticket-allocation>span{color:var(--cw-muted);font-size:10px}.cw-ticket-position{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:9px;margin-top:7px;border-top:1px solid var(--cw-border);font-size:11px}.cw-ticket-position strong{font-weight:500}.cw-ticket-position small,.cw-ticket-position>span:nth-of-type(2){color:var(--cw-muted);font-size:10px}.cw-ticket-position-actions{display:flex;gap:5px;margin-left:auto}.cw-ticket-position-actions button{font-size:10px;min-height:24px;background:transparent;padding:2px 6px}.cw-ticket .cw-ticket-close{color:var(--ui-negative);border-color:transparent}.cw-ticket-body{margin-top:9px;padding-top:10px;border-top:1px solid var(--cw-border)}.cw-ticket-levels{display:grid;grid-template-columns:1fr 1fr;gap:12px}.cw-ticket-actions{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:9px}.cw-ticket-actions>span{margin-right:auto;font-size:10px;color:var(--cw-muted)}.cw-ticket-actions b{font-weight:500}.cw-ticket-actions button{background:var(--cw-accent);color:var(--cw-on-accent);border-color:transparent;font-size:11px}.cw-ticket-orders{list-style:none;padding:0;margin:8px 0 0;max-height:190px;overflow:auto}.cw-ticket-orders li{display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--cw-border);padding:5px 0;font-size:10px}.cw-ticket-orders li>span:nth-last-child(2){margin-left:auto;color:var(--cw-muted)}.cw-ticket-orders li>button:not(.cw-ticket-icon){border-color:transparent;background:transparent;padding:0;font-size:11px}.cw-ticket-partial{margin-top:12px}.cw-ticket-partial summary{color:var(--cw-muted);font-size:11px;cursor:pointer}.cw-ticket-partial form{display:grid;gap:9px;margin-top:10px}.cw-ticket-muted{margin:9px 0 0;color:var(--cw-muted);font-size:10px;line-height:1.6}.cw-ticket-error{margin:8px 0 0;color:var(--ui-negative);font-size:11px;line-height:1.6}.cw-ticket-positive{color:var(--ui-positive)}.cw-ticket-negative{color:var(--ui-negative)}@media(max-width:500px){.cw-ticket-quick{gap:3px}.cw-ticket-quick button{padding-inline:5px}.cw-ticket-quick .cw-replay-buy svg,.cw-ticket-quick .cw-replay-sell svg{display:none}.cw-ticket-price{align-items:flex-start}.cw-ticket-price>span{display:none}.cw-ticket-options-grid{column-gap:10px}.cw-ticket-quick :deep(.cw-quantity-field){width:90px}.cw-ticket-position{gap:6px}}
.cw-ticket-quick{gap:4px}
.cw-ticket-quick>.cw-ticket-kind{width:64px;max-width:64px;padding-inline:4px}
.cw-ticket-quick>.cw-replay-sell,.cw-ticket-quick>.cw-replay-buy{min-width:40px;padding-inline:6px;flex-shrink:0}
.cw-ticket-quick>.cw-replay-sell svg,.cw-ticket-quick>.cw-replay-buy svg{display:none}
.cw-ticket-quick :deep(.cw-quantity-field){flex:1;min-width:48px;width:100px}
.cw-ticket-quick>.cw-ticket-options-toggle{flex:0 0 24px;width:24px;min-width:24px}
.cw-ticket-options-toggle[aria-expanded=true]{color:var(--cw-accent);background:var(--cw-hover)}
.cw-ticket-price{padding-top:5px;gap:8px}.cw-ticket-price input{width:104px}
.cw-ticket-options-panel{margin-top:8px;padding-top:8px;border-top:1px solid var(--cw-border)}
.cw-ticket-options-panel .cw-ticket-options-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0}
.cw-ticket-options-panel .cw-ticket-options-grid button{justify-content:flex-start;min-height:29px;padding:4px 6px;border:1px solid var(--cw-border);font-size:11px;text-align:left}
.cw-ticket-available{margin-top:10px;font-size:11px;color:var(--cw-muted)}.cw-ticket-available b{font-weight:500;color:var(--cw-text)}
.cw-ticket-panel-header{margin-top:7px}.cw-ticket .cw-ticket-back{padding:2px 0;min-height:23px;border:0;background:transparent;font-size:11px;color:var(--cw-muted)}
.cw-ticket-panel-header+.cw-ticket-body{margin-top:4px;padding-top:7px}
.cw-ticket-quotes{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:5px;font-size:10px;color:var(--cw-muted)}
.cw-ticket-docked .cw-ticket-quick { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr) 28px; gap: 6px; }
.cw-ticket-docked .cw-ticket-quick > .cw-ticket-kind { grid-area: 1 / 1; width: 100%; max-width: none; min-height: 32px; padding-inline-start: 7px; }
.cw-ticket-docked .cw-ticket-quick :deep(.cw-quantity-field) { grid-area: 1 / 2 / 2 / 4; width: auto; min-width: 0; }
.cw-ticket-docked .cw-ticket-quick :deep(input) { min-height: 32px; }
.cw-ticket-docked .cw-ticket-quick > .cw-replay-sell { grid-area: 2 / 1; min-height: 32px; }
.cw-ticket-docked .cw-ticket-quick > .cw-replay-buy { grid-area: 2 / 2; min-height: 32px; }
.cw-ticket-docked .cw-ticket-quick > .cw-ticket-options-toggle { grid-area: 2 / 3; width: 28px; min-width: 28px; min-height: 32px; }
.cw-ticket-docked .cw-ticket-price { flex-wrap: wrap; }
.cw-ticket-docked .cw-ticket-price > span { max-width: none; }
</style>
