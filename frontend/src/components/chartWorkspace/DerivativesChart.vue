<template>
  <article class="derivatives-plot">
    <header><strong>{{ dt(spec.title) }}</strong><span>{{ unit==='ratio'?'':unit }}</span></header>
    <VChart :option="option" :group="group" autoresize class="derivatives-canvas" />
  </article>
</template>

<script setup lang="ts">
import {computed} from 'vue'
import {use} from 'echarts/core'
import {LineChart,BarChart} from 'echarts/charts'
import {GridComponent,TooltipComponent,LegendComponent} from 'echarts/components'
import {CanvasRenderer} from 'echarts/renderers'
import VChart from 'vue-echarts'
import type {ChartDerivatives} from '@/modules/chartWorkspace/api'
import {DERIVATIVES_CHARTS,derivativeSeries} from '@/modules/chartWorkspace/derivativesPresentation'
import {dt} from '@/modules/chartWorkspace/derivativesLocale'
import {formatNumber} from '@/modules/chartWorkspace/locale'
use([LineChart,BarChart,GridComponent,TooltipComponent,LegendComponent,CanvasRenderer])
const props=defineProps<{data:ChartDerivatives;spec:typeof DERIVATIVES_CHARTS[number];dark:boolean;group:string}>()
const unit=computed(()=>props.spec.unit==='quote'?props.data.quote_asset:props.spec.unit==='base'?props.data.base_asset:props.spec.unit)
const option=computed(()=>({
  animation:false,color:['#28a6b8','#d9a351','#ab8bdd'],
  grid:{left:66,right:14,top:29,bottom:29},
  legend:{show:props.spec.keys.length>1,left:4,top:0,itemWidth:13,itemHeight:3,textStyle:{fontSize:10,color:props.dark?'#adb6c5':'#586272'}},
  tooltip:{trigger:'axis',confine:true,axisPointer:{type:'line'},valueFormatter:(value:unknown)=>typeof value==='number'?formatNumber(value,unit.value==='%'?5:4):'—'},
  xAxis:{type:'time',min:props.data.window_start,max:props.data.as_of,axisLabel:{fontSize:10,hideOverlap:true,color:props.dark?'#95a1b2':'#748092'},axisLine:{lineStyle:{color:props.dark?'#364152':'#dce2e8'}},splitLine:{show:false}},
  yAxis:{type:'value',scale:true,axisLabel:{fontSize:10,color:props.dark?'#95a1b2':'#748092',formatter:(value:number)=>Math.abs(value)>=1e9?formatNumber(value/1e9,1)+'B':Math.abs(value)>=1e6?formatNumber(value/1e6,1)+'M':Math.abs(value)>=1e3?formatNumber(value/1e3,1)+'K':formatNumber(value,unit.value==='%'?4:3)},splitLine:{lineStyle:{color:props.dark?'#ffffff0b':'#00000009'}}},
  series:props.spec.keys.map(key=>({name:dt(key),type:props.spec.type,data:derivativeSeries(props.data,key),showSymbol:false,connectNulls:false,lineStyle:{width:1.6},barMaxWidth:8,emphasis:{disabled:true}})),
}))
</script>

<style scoped>
.derivatives-plot{min-width:0;padding:13px 12px 7px;border:1px solid var(--ui-border);border-radius:8px}.derivatives-plot header{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:10px;font-size:12px}.derivatives-plot header span{color:var(--ui-muted);font-size:10px}.derivatives-canvas{height:186px;width:100%}
</style>
