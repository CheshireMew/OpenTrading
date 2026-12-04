import {registerWidgetAction} from '@luxalgo/vela/plugin'
import type {Vela} from '@luxalgo/vela'
import type {TpoData,TpoHit} from './tpoEngine'
import {cw} from './locale'
const pending=new WeakMap<Vela,{data:TpoData;hit:TpoHit}>()
let current:{data:TpoData;hit:TpoHit}|undefined
for(const action of ['split','merge','expand','reset'] as const)registerWidgetAction({id:'opentrading-tpo-'+action,target:'context:body',order:10,
  get label(){return cw(action==='split'?'tpoSplit':action==='merge'?'tpoMerge':action==='reset'?'tpoReset':current?.data.settings.expanded?'tpoCollapse':'tpoExpand')},
  when:context=>{
    const selected=pending.get(context.chart);if(!selected?.data.active)return false;current=selected
    const profile=selected.data.profiles.find(profile=>profile.id===selected.hit.profile)
    return action==='split'?!!profile&&selected.hit.block!=null&&selected.hit.block>0&&selected.hit.block<profile.blocks.length:action==='merge'?!!profile&&selected.data.profiles.findIndex(value=>value.id===profile.id)>0:action==='reset'?!!(selected.data.settings.splits.length||selected.data.settings.merges.length):true
  },run:context=>{const selected=pending.get(context.chart);if(selected)selected.data.edit(action,selected.hit)},
})
export function installTpoInteraction(chart:Vela,plot:HTMLElement,sources:Map<string,TpoData>){
  const capture=(event:MouseEvent)=>{
    pending.delete(chart);current=undefined
    if(chart.drawings.getTool()||chart.drawings.getMode())return
    const bounds=plot.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top
    const candidates=[...chart.indicators().map(handle=>sources.get(handle.id)).filter((source):source is TpoData=>!!source).reverse(),sources.get('tpo')]
    for(const source of candidates){if(!source?.active)continue;const hit=source.hit?.(x,y);if(hit){current={data:source,hit};pending.set(chart,current);break}}
  }
  plot.addEventListener('contextmenu',capture,true)
  return()=>{plot.removeEventListener('contextmenu',capture,true);pending.delete(chart)}
}
