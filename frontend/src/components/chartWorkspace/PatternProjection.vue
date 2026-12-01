<template>
  <div ref="host" class="pattern-projection" :style="{height:height+'px'}">
    <svg v-if="projection && plot" :viewBox="`0 0 ${plot.width} ${plot.height}`" role="img" :aria-label="cw('patternProjection')">
      <defs><clipPath :id="clip"><rect x="0" y="0" :width="plot.width-48" :height="plot.height" /></clipPath></defs>
      <g v-for="tick in plot.ticks" :key="tick.y" class="projection-axis"><line x1="12" :x2="plot.width-49" :y1="tick.y" :y2="tick.y" /><text :x="plot.width-40" :y="tick.y+3">{{ tick.value>=0?'+':'' }}{{ formatNumber(tick.value,1) }}%</text></g>
      <line :x1="plot.boundary" :x2="plot.boundary" y1="12" :y2="plot.height-24" class="projection-boundary" />
      <g :clip-path="`url(#${clip})`"><path :d="plot.band" class="projection-band" /><path v-for="(path,index) in plot.samples" :key="index" :d="path" class="projection-sample" /><path :d="plot.current" class="projection-query" /><path :d="plot.median" class="projection-median" /></g>
      <text :x="plot.boundary" :y="plot.height-4" text-anchor="middle" class="projection-anchor">{{ cw('patternNow') }}</text>
      <text :x="plot.width-49" :y="plot.height-4" text-anchor="end" class="projection-anchor">+{{ projection.horizon }}</text>
    </svg>
    <div v-else class="projection-empty">{{ cw('patternProjectionEmpty') }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import type { ChartBar, PatternMatch } from '@/modules/chartWorkspace/api'
import { patternProjection, projectionPlot } from '@/modules/chartWorkspace/patternPresentation'
import { cw, formatNumber } from '@/modules/chartWorkspace/locale'
const props=withDefaults(defineProps<{query:readonly ChartBar[];matches:readonly PatternMatch[];height?:number}>(),{height:204})
const host=ref<HTMLElement>(),width=ref(320)
let observer:ResizeObserver|undefined
const clip='pattern-projection-'+useId().replace(/[^a-z0-9_-]/gi,'')
const projection=computed(()=>patternProjection(props.query,props.matches))
const plot=computed(()=>projection.value&&projectionPlot(projection.value,Math.max(160,width.value),props.height))
onMounted(()=>{observer=new ResizeObserver(entries=>{if(entries[0])width.value=entries[0].contentRect.width});if(host.value)observer.observe(host.value)})
onBeforeUnmount(()=>observer?.disconnect())
</script>

<style scoped>
.pattern-projection svg{display:block;width:100%;height:100%}.projection-axis line{stroke:var(--pattern-grid)}.projection-axis text,.projection-anchor{fill:var(--ui-muted);font:10px Arial,sans-serif}.projection-boundary{stroke:var(--ui-border);stroke-dasharray:3 4}.pattern-projection path{stroke-linecap:round;stroke-linejoin:round}.projection-query{fill:none;stroke:#29bdd2;stroke-width:2}.projection-median{fill:none;stroke:#dca65d;stroke-width:2;stroke-dasharray:5 3}.projection-sample{fill:none;stroke:#dca65d;stroke-opacity:.13;stroke-width:.8}.projection-band{fill:#dca65d;fill-opacity:.12;stroke:none}.projection-empty{height:100%;box-sizing:border-box;display:grid;place-items:center;color:var(--ui-muted);font-size:12px;text-align:center;padding:24px}
</style>
