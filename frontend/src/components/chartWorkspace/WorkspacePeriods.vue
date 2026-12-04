<template>
  <div class="cw-periods">
    <div v-if="favorites.length" class="cw-period-favorites"><button v-for="tf in favorites" :key="tf" type="button" :data-timeframe="tf" :class="{active:backendTimeframe(current)===tf}" :aria-pressed="backendTimeframe(current)===tf" :aria-label="periodLabel(tf)" :disabled="busy" @pointerenter="emit('preload',velaTimeframe(tf))" @focus="emit('preload',velaTimeframe(tf))" @click="select(tf)">{{ periodShortcutLabel(tf) }}</button></div>
    <WorkspacePopover ref="menu" :label="cw('timeframe')">
      <template #trigger><span :class="{'sr-only':favorites.includes(backendTimeframe(current))}">{{ periodShortcutLabel(current) }}</span><ClockIcon class="cw-period-menu-icon" aria-hidden="true" /></template>
      <div class="cw-period-menu">
        <div v-if="units.length" class="cw-period-custom">
          <button type="button" class="cw-period-add" data-add-custom-period :aria-expanded="customOpen" @click="customOpen=!customOpen"><PlusIcon aria-hidden="true" />{{ cw('customPeriodMenu') }}</button>
          <form v-if="customOpen" class="cw-custom-period" @submit.prevent="add"><input v-model.number="count" type="number" min="1" :max="limits[unit]" step="1" required :aria-label="cw('customPeriodCount')" /><select v-model="unit" :aria-label="cw('customPeriodUnit')"><option v-for="value in units" :key="value" :value="value">{{ cw('periodType_'+value) }}</option></select><button type="submit" :disabled="busy">{{ cw('addCustomPeriod') }}</button></form>
        </div>
        <section v-for="group in groups" :key="group.unit" class="cw-period-group" :data-period-unit="group.unit" :aria-label="cw('periodType_'+group.unit)">
          <button type="button" class="cw-period-heading" :aria-expanded="!collapsed.has(group.unit)" @click="toggleGroup(group.unit)"><span>{{ cw('periodType_'+group.unit) }}</span><PlusIcon v-if="collapsed.has(group.unit)" aria-hidden="true" /><MinusIcon v-else aria-hidden="true" /></button>
          <div v-show="!collapsed.has(group.unit)">
            <div v-for="tf in group.values" :key="tf" class="cw-period-row" :class="{selected:backendTimeframe(current)===tf}" :data-timeframe="tf">
              <button type="button" class="cw-period-option" :aria-pressed="backendTimeframe(current)===tf" :disabled="busy" @click="select(tf)">{{ periodLabel(tf) }}</button>
              <button type="button" class="cw-period-favorite" data-period-favorite :aria-pressed="periodSettings.favorites.includes(tf)" :aria-label="cw(periodSettings.favorites.includes(tf)?'removePeriodFavorite':'addPeriodFavorite',{period:periodLabel(tf)})" @click="change(()=>togglePeriodFavorite(tf))"><StarIcon aria-hidden="true" /></button>
              <button v-if="periodSettings.custom.includes(tf)&&!standardPeriods.includes(tf)" type="button" class="cw-period-remove" :aria-label="cw('removeCustomPeriod',{period:periodLabel(tf)})" @click="change(()=>removeCustomPeriod(tf))"><XMarkIcon aria-hidden="true" /></button>
            </div>
          </div>
        </section>
      </div>
    </WorkspacePopover>
  </div>
</template>
<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {ClockIcon,MinusIcon,PlusIcon,StarIcon,XMarkIcon} from '@heroicons/vue/24/outline'
import WorkspacePopover from './WorkspacePopover.vue'
import type {ChartSymbol} from '@/modules/chartWorkspace/api'
import {backendTimeframe,velaTimeframe,supportsTimeframe} from '@/modules/chartWorkspace/intervals.mjs'
import {standardPeriods,periodGroups,periodSettings,periodLabel,periodShortcutLabel,availablePeriodValues,addCustomPeriod,removeCustomPeriod,togglePeriodFavorite,type PeriodUnit} from '@/modules/chartWorkspace/customPeriods'
import {cw} from '@/modules/chartWorkspace/locale'
const props=defineProps<{symbol?:ChartSymbol;current:string;apply:(value:string)=>Promise<unknown>}>()
const emit=defineEmits<{error:[cause:unknown];preload:[timeframe:string]}>()
const menu=ref<InstanceType<typeof WorkspacePopover>>(),count=ref(7),unit=ref('m'),busy=ref(false),customOpen=ref(false),collapsed=ref(new Set<PeriodUnit>())
const limits=computed(()=>(props.symbol?.metadata?.custom_timeframes??{}) as Record<string,number>),units=computed(()=>Object.keys(limits.value))
watch(units,value=>{if(!value.includes(unit.value))unit.value=value[0]??'m'},{immediate:true})
const options=computed(()=>availablePeriodValues(props.symbol,props.current))
const groups=computed(()=>periodGroups.map(group=>({unit:group.unit,values:options.value.filter(tf=>tf.endsWith(group.unit))})).filter(group=>group.values.length))
const favorites=computed(()=>periodSettings.value.favorites.filter(tf=>supportsTimeframe(props.symbol,tf)))
function toggleGroup(unit:PeriodUnit){const value=new Set(collapsed.value);if(value.has(unit))value.delete(unit);else value.add(unit);collapsed.value=value}
async function select(value:string){if(busy.value)return;busy.value=true;try{await props.apply(velaTimeframe(value));menu.value?.close()}catch(cause){emit('error',cause)}finally{busy.value=false}}
async function change(action:()=>Promise<unknown>){try{await action()}catch(cause){emit('error',cause)}}
async function add(){if(busy.value)return;busy.value=true;try{const value=String(count.value)+unit.value;if(!Number.isSafeInteger(count.value)||count.value<1||count.value>limits.value[unit.value]!||!supportsTimeframe(props.symbol,value))throw new Error(cw('customPeriodInvalid'));const tf=await addCustomPeriod(value);await props.apply(tf);customOpen.value=false;menu.value?.close()}catch(cause){emit('error',cause)}finally{busy.value=false}}
</script>
<style scoped>
.cw-periods{display:flex;align-items:center;gap:1px;min-width:0}
.cw-period-favorites{display:flex;align-items:center;gap:1px}
.cw-periods .cw-period-favorites>button{white-space:nowrap;border:0;background:transparent;padding:5px 6px;font:inherit;color:var(--cw-muted);cursor:pointer}
.cw-periods .cw-period-favorites>button[aria-pressed=true]{color:var(--cw-text);background:var(--cw-hover)}
.cw-periods :deep(summary){display:flex;align-items:center;gap:5px;list-style:none;min-height:30px;padding:3px 5px;cursor:pointer;white-space:nowrap;border-radius:4px}
.cw-periods :deep(summary::-webkit-details-marker){display:none}.cw-periods :deep(summary:hover){background:var(--cw-hover)}
.cw-period-menu-icon{width:17px;height:17px;flex:none}
.cw-period-menu{width:max-content;min-width:160px;max-height:min(680px,calc(100dvh - 96px))!important;padding:4px 0;background:var(--cw-panel);color:var(--cw-text);border:1px solid var(--cw-border);border-radius:7px;box-shadow:0 8px 24px #0003;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
.cw-period-custom{position:sticky;top:-4px;z-index:1;padding:2px 6px 6px;background:var(--cw-panel);border-bottom:1px solid var(--cw-border)}
.cw-periods .cw-period-add{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:6px 8px;border:0;font-weight:400;text-align:left}
.cw-period-add>svg{width:19px;height:19px;flex:none}
.cw-period-group+.cw-period-group{border-top:1px solid var(--cw-border);margin-top:4px;padding-top:4px}
.cw-periods .cw-period-heading{display:flex;align-items:center;justify-content:space-between;width:100%;min-height:30px;padding:6px 14px;border:0;background:transparent;color:var(--cw-muted);font-size:11px;font-weight:500;text-align:left}
.cw-period-heading>svg{width:14px;height:14px}
.cw-period-row{display:flex;align-items:center;gap:0;min-height:34px;margin:0 6px;border-radius:4px}
.cw-period-row.selected{color:var(--cw-accent);background:var(--cw-hover)}
.cw-periods .cw-period-row>button{display:flex;align-items:center;justify-content:center;min-height:34px;padding:6px 8px;border:0;background:transparent;color:inherit;font:inherit;font-weight:400;cursor:pointer}
.cw-periods .cw-period-row>.cw-period-option{flex:1;justify-content:flex-start;text-align:left}
.cw-periods .cw-period-row>.cw-period-favorite{flex:none;width:32px;padding:7px;opacity:0}
.cw-periods .cw-period-row>.cw-period-favorite[aria-pressed=true],.cw-period-row:is(:hover,:focus-within)>.cw-period-favorite{opacity:1}
.cw-period-favorite>svg{width:17px;height:17px}.cw-period-favorite[aria-pressed=true]>svg{fill:currentColor}
.cw-periods .cw-period-row>.cw-period-remove{flex:none;width:28px;padding:6px;color:var(--cw-muted)}.cw-period-remove>svg{width:15px;height:15px}
.cw-custom-period{display:flex;gap:5px;padding:6px 2px 2px}.cw-custom-period input{width:56px;min-width:0}.cw-custom-period select{flex:1;min-width:0}
.cw-periods .cw-custom-period :is(input,select,button){border:1px solid var(--cw-border);background:var(--cw-input,var(--cw-panel));border-radius:4px;padding:5px;color:var(--cw-text);font:inherit;font-size:12px;min-height:30px}
@media(pointer:coarse){.cw-periods .cw-period-row>button{min-height:44px}.cw-periods .cw-period-row>.cw-period-favorite{opacity:1}}
</style>
