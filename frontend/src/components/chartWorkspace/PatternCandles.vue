<template>
  <div ref="host" class="pattern-candles" :style="{height:height+'px'}" :data-candles="bars.length" :data-future="future.length">
    <canvas ref="canvas" role="img" :aria-label="label" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ChartBar } from '@/modules/chartWorkspace/api'
import { useTheme } from '@/composables/useTheme'
import { formatNumber } from '@/modules/chartWorkspace/locale'

const props = withDefaults(defineProps<{ bars: readonly ChartBar[]; future?: readonly ChartBar[]; height?: number; timeZone: string; label: string; live?: boolean }>(), {future:()=>[],height:184,live:false})
const host=ref<HTMLElement>(),canvas=ref<HTMLCanvasElement>(),{theme}=useTheme()
let observer:ResizeObserver|undefined,frame=0
function paint(){
  const element=canvas.value,root=host.value
  if(!element||!root)return
  const width=root.clientWidth,height=props.height,dpr=Math.min(2,window.devicePixelRatio||1)
  element.width=Math.max(1,Math.round(width*dpr));element.height=Math.round(height*dpr)
  const ctx=element.getContext('2d');if(!ctx)return
  ctx.scale(dpr,dpr);ctx.clearRect(0,0,width,height)
  const rows=[...props.bars,...props.future];if(!rows.length||width<80)return
  const dark=theme.value==='dark',left=10,right=width-61,top=12,bottom=height-27
  let low=Infinity,high=-Infinity
  for(const bar of rows){low=Math.min(low,bar.low);high=Math.max(high,bar.high)}
  const margin=Math.max((high-low)*.12,high*.0001);low-=margin;high+=margin
  const y=(price:number)=>bottom-(price-low)/(high-low)*(bottom-top),pitch=(right-left)/rows.length
  const x=(index:number)=>left+(index+.5)*pitch
  ctx.font='10px Arial, "Microsoft YaHei", sans-serif';ctx.textBaseline='middle'
  ctx.lineWidth=1;ctx.strokeStyle=dark?'#ffffff0b':'#0000000a';ctx.fillStyle=dark?'#707982':'#929aa3'
  for(let i=0;i<3;i++){
    const price=low+(high-low)*(i+.5)/3,at=y(price)
    ctx.beginPath();ctx.moveTo(left,Math.round(at)+.5);ctx.lineTo(right,Math.round(at)+.5);ctx.stroke()
    ctx.fillText(formatNumber(price,high<2?5:2),right+7,at)
  }
  if(props.future.length){
    const at=left+props.bars.length*pitch
    ctx.fillStyle=dark?'#eab76b08':'#d1923407';ctx.fillRect(at,top,right-at,bottom-top)
    ctx.strokeStyle=dark?'#68717c88':'#9aa3ad88';ctx.setLineDash([3,4]);ctx.beginPath();ctx.moveTo(at,top);ctx.lineTo(at,bottom);ctx.stroke();ctx.setLineDash([])
  }
  const body=Math.max(.8,Math.min(props.live?12:8,pitch*.64))
  rows.forEach((bar,index)=>{
    const at=x(index),rise=bar.close>=bar.open
    ctx.strokeStyle=rise?'#12b99a':'#f26776';ctx.fillStyle=ctx.strokeStyle;ctx.lineWidth=1
    ctx.beginPath();ctx.moveTo(Math.round(at)+.5,y(bar.high));ctx.lineTo(Math.round(at)+.5,y(bar.low));ctx.stroke()
    const a=y(bar.open),b=y(bar.close);ctx.fillRect(at-body/2,Math.min(a,b),body,Math.max(1,Math.abs(a-b)))
  })
  if(props.live){
    const last=rows[rows.length-1]!,at=y(last.close)
    ctx.strokeStyle=last.close>=last.open?'#12b99a':'#f26776';ctx.setLineDash([2,3])
    ctx.beginPath();ctx.moveTo(left,at);ctx.lineTo(right,at);ctx.stroke();ctx.setLineDash([])
  }
  const time=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:props.timeZone})
  ctx.fillStyle=dark?'#707982':'#929aa3';ctx.textBaseline='bottom'
  ctx.fillText(time.format(rows[0]!.time),left,height-4)
  ctx.textAlign='center';ctx.fillText(time.format(rows[Math.floor((rows.length-1)/2)]!.time),(left+right)/2,height-4)
  ctx.textAlign='right';ctx.fillText(time.format(rows[rows.length-1]!.time),right,height-4)
}
function schedule(){cancelAnimationFrame(frame);frame=requestAnimationFrame(paint)}
onMounted(()=>{observer=new ResizeObserver(schedule);if(host.value)observer.observe(host.value);schedule()})
watch(()=>[props.bars,props.future,props.timeZone,props.height,props.live,theme.value],schedule)
onBeforeUnmount(()=>{observer?.disconnect();cancelAnimationFrame(frame)})
</script>

<style scoped>
.pattern-candles{position:relative;width:100%;min-width:0;overflow:hidden}.pattern-candles canvas{display:block;width:100%;height:100%}
</style>
