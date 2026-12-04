import {shallowRef} from 'vue'
import {getLocalStorage} from '@/utils/storage'
import type {ChartSymbol} from './api'
import {backendTimeframe,customIntervalLimits,velaTimeframe,tickTimeframes,isTickTimeframe,supportsTimeframe} from './intervals.mjs'
import {cw} from './locale'

export const PERIODS_KEY='opentrading.chart.periods'
export type PeriodUnit='T'|'s'|'m'|'h'|'d'|'w'|'M'
export const periodGroups:{unit:PeriodUnit;values:string[]}[]=[
  {unit:'T',values:[...tickTimeframes]},
  {unit:'s',values:['1s','5s','10s','15s','30s','45s']},
  {unit:'m',values:['1m','2m','3m','5m','10m','15m','30m','45m']},
  {unit:'h',values:['1h','2h','3h','4h','6h','8h','12h']},
  {unit:'d',values:['1d','2d','3d']},
  {unit:'w',values:['1w','2w']},
  {unit:'M',values:['1M','3M','6M','12M']},
]
export const standardPeriods=periodGroups.flatMap(group=>group.values)
export const defaultPeriodFavorites=['1m','5m','15m','30m','1h','4h','1d','1w','1M']
type Settings={version:1;custom:string[];favorites:string[]}
function valid(value:string){if(isTickTimeframe(value))return true;const match=/^([1-9]\d*)([smhdwM])$/.exec(value);return !!match&&Number(match[1])<=(customIntervalLimits[match[2]!]??0)}
function read():Settings{
  try{
    const value=JSON.parse(getLocalStorage()?.getItem(PERIODS_KEY)??'null')
    if(value?.version===1&&Array.isArray(value.custom)&&Array.isArray(value.favorites)&&[...value.custom,...value.favorites].every(item=>typeof item==='string'&&valid(item)))
      return {version:1,custom:[...new Set<string>(value.custom.map(backendTimeframe))],favorites:[...new Set<string>(value.favorites.map(backendTimeframe))]}
  }catch{}
  return {version:1,custom:[],favorites:[...defaultPeriodFavorites]}
}
export const periodSettings=shallowRef(read())
if(typeof window!=='undefined')window.addEventListener('storage',event=>{if(event.key===PERIODS_KEY)periodSettings.value=read()})
async function update(change:(value:Settings)=>Settings){
  const save=()=>{
    const value=change(read()),storage=getLocalStorage()
    if(!storage)throw new Error(cw('browserStorageUnavailable'))
    storage.setItem(PERIODS_KEY,JSON.stringify(value));periodSettings.value=value
  }
  if(navigator.locks)await navigator.locks.request(PERIODS_KEY,save);else save()
}
export async function addCustomPeriod(value:string){
  const tf=backendTimeframe(value)
  if(!valid(tf))throw new Error(cw('customPeriodInvalid'))
  await update(settings=>({...settings,custom:standardPeriods.includes(tf)?settings.custom:[...new Set([...settings.custom,tf])]}))
  return velaTimeframe(tf)
}
export const removeCustomPeriod=(tf:string)=>update(settings=>({...settings,custom:settings.custom.filter(value=>value!==tf),favorites:settings.favorites.filter(value=>value!==tf)}))
export async function togglePeriodFavorite(value:string){
  const tf=backendTimeframe(value)
  if(!valid(tf))throw new Error(cw('customPeriodInvalid'))
  await update(settings=>({...settings,favorites:settings.favorites.includes(tf)?settings.favorites.filter(value=>value!==tf):[...settings.favorites,tf]}))
}
export function periodLabel(value:string){const tf=backendTimeframe(value);if(isTickTimeframe(tf))return cw('periodUnit_T',{count:Number(tf.slice(0,-1))});const match=/^(\d+)([smhdwM])$/.exec(tf);return match?cw('periodUnit_'+match[2],{count:Number(match[1])}):value}
export function periodShortcutLabel(value:string){const match=/^(\d+)([TsmhdwM])$/.exec(backendTimeframe(value));return match?cw('periodShortcut_'+match[2],{count:Number(match[1])}):value}
export function availablePeriodValues(symbol?:Pick<ChartSymbol,'timeframes'|'metadata'>,current?:string){
  const ticks=Array.isArray(symbol?.metadata?.tick_timeframes)?symbol.metadata.tick_timeframes as string[]:[]
  const values=[...standardPeriods,...(symbol?.timeframes??[]),...ticks,...periodSettings.value.custom,...periodSettings.value.favorites,...(current?[current]:[])]
  const units=periodGroups.map(group=>group.unit as string)
  return [...new Set(values.map(backendTimeframe))].filter(tf=>valid(tf)&&supportsTimeframe(symbol,tf)).sort((a,b)=>
    units.indexOf(a.slice(-1))-units.indexOf(b.slice(-1))||Number.parseInt(a)-Number.parseInt(b))
}
