import { ref, watch, toRef, type Ref } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { type ChartSymbol } from './api'
import { velaSymbol, timeframes } from './provider'
import type { ReplayAccount } from './replayModel'
import { cw } from './locale'
import type { PaperJournal } from './paperJournal'
import { readReplayCheckpoint, type ReplayCheckpoint } from './replaySession'
import type { PaperRecord } from './paperJournalModel'
import { supportsTimeframe } from './intervals.mjs'
import type { createReplayTrading } from './replayTrading'

export function createReplaySession(deps: {
  journal?: PaperJournal
  workspace: Ref<VelaWorkspace | undefined>
  symbols: Ref<ChartSymbol[]>
  symbol: Ref<ChartSymbol | undefined>
  timeframe: Ref<string>; cellId: Ref<string>; now: Ref<number>
  open: Ref<boolean>; active: Ref<boolean>; loading: Ref<boolean>; error: Ref<string>
  account: ReturnType<typeof createReplayTrading>['account']
  amount: Ref<number>; speed: Ref<number>
  readonly disposed: boolean
  stepping(): boolean
  start(date: number, autoplay: boolean, options: {exact: boolean}): Promise<void>
  setSpeed(speed: number): void
  report(cause: unknown): void
  changed?(): void
}) {
  const { account, amount, symbol, timeframe, cellId, now, open, active, loading, error, speed,
    start, setSpeed, report } = deps
  const sessionId = ref('')
  const synchronized=ref(false),stepInterval=ref('source')
  const stopReplayPreferences = rememberPreferences('replay', { speed, amount, synchronized, stepInterval, initialBalance: toRef(account, 'initialBalance') }, {
    speed: value => [1, 2, 5, 10, 30, 60, 120].includes(value), amount: value => value > 0, initialBalance: value => value > 0,
    stepInterval: value => value === 'source' || /^[1-9]\d*[smhdwM]$/.test(value),
  })
  let journalTracker:ReturnType<PaperJournal['track']>|undefined
  let lastCheckpoint:ReplayCheckpoint|undefined,restoringSession=false,failedRestore:ReplayCheckpoint|undefined
  function bindJournal(restored?:PaperRecord){
    journalTracker?.dispose()
    account.onChange=undefined
    journalTracker=deps.journal?.track(account,()=>symbol.value?{mode:'replay',sessionId:sessionId.value,symbol:symbol.value,timeframe:timeframe.value}:undefined,restored,now.value)
    const listener=account.onChange as ReplayAccount['onChange']
    account.onChange=change=>{listener?.(change);changed()}
  }
  bindJournal()
  function changed(){
    if(loading.value||restoringSession||deps.stepping())return
    lastCheckpoint=active.value&&symbol.value?{version:1,symbol:symbol.value.id,timeframe:timeframe.value,cellId:cellId.value,time:now.value,sessionId:sessionId.value,synchronized:synchronized.value,stepInterval:stepInterval.value,speed:speed.value,amount:amount.value,account:account.snapshot(),journalRecordId:journalTracker?.recordId}:failedRestore
    deps.changed?.()
  }
  const stopPreferences=watch([amount,speed,stepInterval],changed)
  async function restoreSession(payload:unknown){
    const saved=readReplayCheckpoint(payload)
    if(!saved||deps.disposed||restoringSession||active.value)return
    restoringSession=true;lastCheckpoint=saved;failedRestore=saved
    try{
      await deps.journal?.ready
      const locks=typeof navigator!=='undefined'?await navigator.locks?.query():undefined
      if(locks?.held?.some(lock=>lock.name==='opentrading-paper-replay:'+saved.sessionId))throw new Error(cw('replayOwnedElsewhere'))
      const cell=deps.workspace.value?.cells().find(cell=>cell.id===saved.cellId)??deps.workspace.value?.active
      const info=deps.symbols.value.find(info=>info.id===saved.symbol)
      if(!cell||!info||!supportsTimeframe(info,saved.timeframe))throw new Error(cw('replayRestoreInvalid'))
      deps.workspace.value?.setActiveCell(cell.id)
      await cell.chart.setMarket({symbol:velaSymbol(info.id),timeframe:Object.keys(timeframes).find(key=>timeframes[key]===saved.timeframe)??saved.timeframe,data:undefined})
      synchronized.value=saved.synchronized
      await start(saved.time,false,{exact:true})
      if(!active.value||error.value)throw new Error(error.value||cw('replayRestoreInvalid'))
      sessionId.value=saved.sessionId;account.restore(saved.account);amount.value=saved.amount;setSpeed(saved.speed);stepInterval.value=saved.stepInterval??'source'
      const record=deps.journal?.records.value.find(record=>record.id===saved.journalRecordId&&record.sessionId===saved.sessionId)
      bindJournal(account.position||account.pending?record:undefined)
      failedRestore=undefined
    }catch(cause){failedRestore=saved;report(cause);open.value=true}
    finally{restoringSession=false;changed()}
  }

  function finish() { journalTracker?.finish(now.value) }
  function exit() {
    failedRestore = undefined
    lastCheckpoint = undefined
    finish()
  }
  function dispose() {
    stopPreferences()
    stopReplayPreferences()
    finish()
    journalTracker?.dispose()
    account.onChange = undefined
  }
  return {
    sessionId, synchronized, stepInterval, changed, restoreSession,
    snapshot: () => lastCheckpoint, get failedRestore() { return failedRestore },
    finish, exit, dispose,
  }
}
