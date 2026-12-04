<template>
  <div class="calculation-fields">
    <label>{{ cw('technicalChartCalculation') }}<select class="app-control" :value="modelValue?.type??'standard'" @change="choose(($event.target as HTMLSelectElement).value)"><option value="standard">{{ cw('technicalStandardChart') }}</option><option v-for="type in types" :key="type" :value="type">{{ name(type) }}</option></select></label>
    <div v-if="rows.length" class="calculation-grid">
      <template v-for="row in rows" :key="row.key">
        <label v-if="visible(row)" :class="{check:row.kind==='toggle'}">{{ row.label }}
          <select v-if="row.kind==='select'" class="app-control" :value="value(row.key)" @change="patch(row.key,($event.target as HTMLSelectElement).value)"><option v-for="option in row.options" :key="typeof option==='string'?option:option[0]" :value="typeof option==='string'?option:option[0]">{{ typeof option==='string'?option:option[1] }}</option></select>
          <input v-else-if="row.kind==='toggle'" type="checkbox" :checked="!!value(row.key)" @change="patch(row.key,($event.target as HTMLInputElement).checked)" />
          <input v-else class="app-control" type="number" :value="value(row.key) as number" :min="row.min" :max="row.max" :step="['atrLength','rangeTicks','reversal','lines'].includes(row.key)?1:'any'" required @input="patch(row.key,($event.target as HTMLInputElement).valueAsNumber)" />
        </label>
      </template>
    </div>
    <p v-if="modelValue" class="calculation-hint">{{ cw('technicalChartFrozen') }}</p>
  </div>
</template>
<script setup lang="ts">
import {computed} from 'vue'
import {cw} from '@/modules/chartWorkspace/locale'
import {chartSeriesForStyle,syntheticChartTypes,type ChartSeriesSettings} from '@/modules/chartWorkspace/chartSeriesContext.mjs'
import {priceChartSettingRows} from '@/modules/chartWorkspace/priceChartTypes'
import type {SettingsRowDescriptor} from '@luxalgo/vela/plugin'
const props=defineProps<{modelValue?:ChartSeriesSettings}>(),emit=defineEmits<{(event:'update:modelValue',value:ChartSeriesSettings|undefined):void}>()
const types=syntheticChartTypes
type Row=Extract<SettingsRowDescriptor,{kind:'number'|'select'|'toggle'}>
const rows=computed(()=>props.modelValue&&props.modelValue.type!=='heikinashi'?priceChartSettingRows(props.modelValue.type).filter((row):row is Row=>['number','select','toggle'].includes(row.kind)):[])
const value=(key:string)=>(props.modelValue as Record<string,unknown>|undefined)?.[key]
const name=(type:string)=>cw('priceChart'+({renko:'Renko',range:'Range',linebreak:'LineBreak',kagi:'Kagi',pnf:'Pnf',heikinashi:'Heikin'} as Record<string,string>)[type])
function choose(type:string){emit('update:modelValue',chartSeriesForStyle(type))}
function patch(key:string,next:unknown){emit('update:modelValue',{...props.modelValue,[key]:next} as ChartSeriesSettings)}
function visible(row:Row){const conditions=row.when?(Array.isArray(row.when)?row.when:[row.when]):[];return conditions.every(condition=>condition.anyOf?condition.anyOf.includes(value(condition.key) as string):value(condition.key)===condition.equals)}
</script>
<style scoped>
.calculation-fields{display:grid;gap:12px}.calculation-fields label{display:grid;gap:6px;font-size:13px}.calculation-fields .app-control{width:100%;min-height:38px}.calculation-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.calculation-fields .check{display:flex;align-items:center;gap:8px}.calculation-hint{font-size:12px;line-height:1.6;color:var(--ui-muted);margin:0}@media(max-width:440px){.calculation-grid{grid-template-columns:1fr}}
</style>
