import { roundToTick } from './replayQuantity'
import { computed, reactive, ref, type Ref } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ResearchAlertResponse, ResearchAlertCreateCommand } from '@/modules/research/contracts'
import { enableAlertDelivery, prepareAlertAudio } from '@/modules/research/alertDelivery'
import { chartApi, type ChartSymbol } from './api'
import { cw, formatNumber, workspaceMarketLabel } from './locale'
import type { WorkspaceReplay } from './workspaceReplay'
import { finishedPriceAlert, alertCommand } from './priceAlertRules'
import { createLiveWorkspaceAlerts } from './workspaceLiveAlerts'
import { createReplayWorkspaceAlerts } from './workspaceReplayAlerts'
import { createWorkspaceAlertInteraction } from './workspaceAlertInteraction'
import { readPriceAlertDefaults, writePriceAlertDefaults } from './priceAlertDefaults'
import { freshAlertQuote } from './quoteFreshness'
import {armTechnicalSpec} from './technicalAlertRules'
import type {TechnicalSpec} from './technicalConditions.mjs'

export function createWorkspaceAlerts(deps: {
  workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>; activeCell?: Ref<string>; replay?: WorkspaceReplay
  preview?: { loading: Ref<boolean> }
}) {
  const open = ref(false), editing = ref(false), settingsOpen = ref(false), saving = ref(false), formSession = ref(''), error = ref('')
  let defaults = readPriceAlertDefaults()
  const settingsForm = reactive({ ...defaults })
  let disposed = false, paused = false
  let interaction: ReturnType<typeof createWorkspaceAlertInteraction> | undefined
  const project = () => interaction?.project()
  function fail(cause: unknown) { error.value = cause instanceof Error ? cause.message : String(cause) }
  const live = createLiveWorkspaceAlerts({ changed: project, blocked: () => saving.value || !!interaction?.draggingId.value,
    failed: cause => { if (open.value) fail(cause) }, removed: id => interaction?.prune(id) })
  const replayRules = createReplayWorkspaceAlerts(deps.replay, { changed: project, failed: fail, removed: id => interaction?.prune(id), reset: () => {
    if (formSession.value) { open.value = false; editing.value = false; formSession.value = '' }
  } })
  const alerts = live.alerts, replayAlerts = replayRules.alerts, refresh = live.refresh
  const form = reactive({ id: '', version: 0, symbolId: '', price: '', operator: 'crosses' as ResearchAlertCreateCommand['operator'], once: true, sound: true, windows: true, expiresAt:'',remote:'',deliveryDevice:'',deliveryPush:false })
  const selectedSymbol = computed(() => deps.symbols.value.find(symbol => symbol.id === form.symbolId))
  function currentReplay() {
    const cellId = deps.workspace.value?.active?.id ?? deps.activeCell?.value
    return deps.replay?.active.value && deps.replay.cellId.value === cellId ? deps.replay : undefined
  }
  const replayMode = computed(() => editing.value ? !!formSession.value : !!currentReplay())
  const visibleAlerts = computed(() => (currentReplay() ? replayAlerts.value : alerts.value)
    .filter(alert => !alert.archivedAt && !finishedPriceAlert(alert) && alert.configuration?.chartSymbolId && !alert.configuration?.technical))
  const technicalAlerts=computed(()=>alerts.value.filter(alert=>!alert.archivedAt&&!finishedPriceAlert(alert)&&alert.configuration?.technical))
  function rulesForCell(cellId: string) {
    return (deps.replay?.active.value && deps.replay.cellId.value === cellId ? replayAlerts.value : alerts.value).filter(alert=>!alert.configuration?.technical)
  }
  function roundedPrice(price: number, symbolId: string) {
    return roundToTick(price, deps.symbols.value.find(symbol => symbol.id === symbolId)?.metadata?.mintick)
  }
  function quoteBaseline(symbolId: string, quote: { price?: number | null; updated_at: number }, configuration: ResearchAlertResponse['configuration'] = {}) {
    const { initialPrice: _price, initialObservedAt: _time, ...rest } = configuration ?? {}
    return { ...rest, ...(freshAlertQuote({ id: symbolId, updated_at: quote.updated_at })
      ? { initialPrice: quote.price!, initialObservedAt: quote.updated_at } : {}) }
  }

  async function add(request?: { symbolId: string; price: number }) {
    if (saving.value || paused || disposed) return
    const current = request ?? interaction?.currentPoint()
    if (!current) return
    // Another cached chart may have changed the quick-add preferences.
    defaults = readPriceAlertDefaults()
    const draft = { id: '', version: 0, symbolId: current.symbolId,
      price: String(roundedPrice(current.price, current.symbolId)), ...defaults, expiresAt:'',remote:'',deliveryDevice:'',deliveryPush:false, session: currentReplay()?.sessionId.value ?? '' }
    if (!await saveRule(draft, true) && error.value && !disposed) {
      // A failed quick add keeps its exact price available for retry.
      const { session, ...fields } = draft
      Object.assign(form, fields); formSession.value = session
      settingsOpen.value = false; editing.value = true; open.value = true
    }
  }
  function edit(alert: ResearchAlertResponse) {
    error.value = ''
    formSession.value = replayAlerts.value.some(item => item.id === alert.id) ? deps.replay?.sessionId.value ?? '' : ''
    Object.assign(form, { id: alert.id, version: alert.version, symbolId: String(alert.configuration?.chartSymbolId), price: String(alert.threshold), operator: alert.operator,
      once: alert.configuration?.once !== false, sound: alert.notificationChannels?.includes('sound') ?? false, windows: alert.notificationChannels?.includes('windows') ?? false, expiresAt:localExpiry(alert.configuration?.expiresAt),remote:String(alert.configuration?.delivery??''),deliveryDevice:String(alert.configuration?.deliveryDevice??''),deliveryPush:alert.configuration?.deliveryPush===true })
    settingsOpen.value = false; editing.value = true; open.value = true; void prepareAlertAudio()
  }
  async function save(options?:{keepOpen?:boolean}) {
    if (await saveRule({ ...form, session: formSession.value })) { editing.value = false; if(!options?.keepOpen)open.value = false;return true }
    return false
  }
  async function saveRule(draft: typeof form & { session: string }, quick = false) {
    const symbol = deps.symbols.value.find(symbol => symbol.id === draft.symbolId), price = roundedPrice(Number(draft.price), draft.symbolId)
    if (saving.value || disposed || !symbol || !Number.isFinite(price) || price <= 0) return false
    saving.value = true
    live.invalidate()
    error.value = ''
    try {
      if(draft.expiresAt&&new Date(draft.expiresAt).getTime()<=Date.now())throw new Error(cw('alertExpiryPast'))
      void enableAlertDelivery(draft.sound, draft.windows, { requestPermission: !quick })
      const baseline = draft.session ? replayRules.baseline(draft.session) : undefined
      const quote = baseline ? { price: baseline.price, error: undefined, updated_at: 0 } : (await chartApi.quotes([symbol.id]))[0]
      if (!quote?.price || quote.error) throw new Error(quote?.error || cw('alertQuoteUnavailable'))
      const configuration = { chartSymbolId: symbol.id, once: draft.once, ...(draft.expiresAt?{expiresAt:new Date(draft.expiresAt).toISOString()}:{}),
        ...(draft.remote&&!baseline?{delivery:draft.remote,deliveryDevice:draft.deliveryDevice,deliveryPush:draft.deliveryPush}:{}),
        ...(baseline ? { initialPrice: quote.price } : quoteBaseline(symbol.id, quote)) }
      const payload: ResearchAlertCreateCommand = { symbol: symbol.name, name: `${symbol.name} · ${workspaceMarketLabel(symbol.id)} · ${formatNumber(price, 10)}`,
        metric: 'price', operator: draft.operator, threshold: price, enabled: true, cooldownMinutes: 1,
        notificationChannels: ['in_app', ...(draft.sound ? ['sound' as const] : []), ...(draft.windows ? ['windows' as const] : []),...(!baseline&&draft.remote&&Object.prototype.hasOwnProperty.call(JSON.parse(draft.remote),'email')?['email' as const]:[]),...(!baseline&&draft.remote&&JSON.parse(draft.remote).webhook?['webhook' as const]:[])], configuration }
      let saved: ResearchAlertResponse
      if (baseline) saved = replayRules.save(payload, draft.id, draft.version, draft.session)
      else saved = await live.save(draft.id, draft.version, payload)
      if (disposed) return false
      if (!baseline) live.upsert(saved)
      project(); return true
    } catch (cause) {
      if (missing(cause) && draft.id) { removeLocal(draft.id); editing.value = false }
      else fail(cause)
      return false
    } finally { saving.value = false }
  }
  function showSettings() {
    if (saving.value) return
    Object.assign(settingsForm, defaults)
    error.value = ''; formSession.value = ''; editing.value = false; settingsOpen.value = true; open.value = true
  }
  function saveSettings() {
    try { defaults = writePriceAlertDefaults(settingsForm) }
    catch { error.value = cw('alertSettingsSaveFailed'); return }
    error.value = ''; settingsOpen.value = false
    void enableAlertDelivery(defaults.sound, defaults.windows)
  }
  function removeLocal(id: string) { live.discard(id); replayRules.remove(id); interaction?.prune(id) }
  const missing = (cause: unknown) => (cause as { status?: number })?.status === 404
  async function change(alert: ResearchAlertResponse) {
    if (saving.value) return
    saving.value = true; live.invalidate(); error.value = ''
    let failed = false
    try {
      if (replayAlerts.value.some(item => item.id === alert.id)) {
        replayRules.toggle(alert); project(); return
      }
      const payload = alertCommand(alert)
      if (!alert.enabled) {
        await enableAlertDelivery(alert.notificationChannels?.includes('sound') ?? false, alert.notificationChannels?.includes('windows') ?? false)
        if(alert.configuration?.technical){
          const spec=JSON.parse(String(alert.configuration.technical)) as TechnicalSpec
          const armed=await armTechnicalSpec(spec,spec.symbols?.length?spec.symbols:[String(alert.configuration.chartSymbolId)])
          const {technicalState:_state,technicalError:_error,technicalErrors:_errors,...configuration}=alert.configuration
          payload.configuration={...configuration,technical:JSON.stringify(armed.spec)}
        }else{
          const quote = (await chartApi.quotes([String(alert.configuration?.chartSymbolId)]))[0]
          if (!quote?.price || quote.error) throw new Error(quote?.error || cw('alertQuoteUnavailable'))
          payload.configuration = quoteBaseline(String(alert.configuration?.chartSymbolId), quote, alert.configuration)
        }
        if(payload.configuration?.expiresAt&&Date.parse(String(payload.configuration.expiresAt))<=Date.now())throw new Error(cw('alertExpiryPast'))
      }
      const saved = await live.save(alert.id, alert.version, { ...payload, enabled: !alert.enabled })
      if (!disposed) { live.upsert(saved); project() }
    } catch (cause) {
      if (missing(cause)) removeLocal(alert.id)
      else { fail(cause); failed = true }
    } finally { saving.value = false; if (failed) void refresh() }
  }
  async function remove(alert: ResearchAlertResponse) {
    if (saving.value) return
    saving.value = true; live.invalidate(); error.value = ''
    let failed = false
    try {
      if (replayAlerts.value.some(item => item.id === alert.id)) { removeLocal(alert.id); return }
      await live.remove(alert)
      if (!disposed) removeLocal(alert.id)
    } catch (cause) {
      if (missing(cause)) removeLocal(alert.id)
      else { fail(cause); failed = true }
    } finally { saving.value = false; if (failed) void refresh() }
  }
  function editId(id: string) { const alert = visibleAlerts.value.find(alert => alert.id === id); if (alert && !saving.value) edit(alert) }
  function removeId(id: string) { const alert = visibleAlerts.value.find(alert => alert.id === id); if (alert) void remove(alert) }
  async function movePrice(alert: ResearchAlertResponse, price: number) {
    if (saving.value || price === alert.threshold) { project(); return }
    if (replayAlerts.value.some(item => item.id === alert.id)) {
      replayRules.move(alert, price); project(); return
    }
    saving.value = true; live.invalidate(); error.value = ''
    // Keep the preview visible until the persisted rule replaces it.
    const previous = alert.threshold
    live.preview(alert.id, price)
    project()
    let failed = false
    try {
      const id = String(alert.configuration?.chartSymbolId), symbol = deps.symbols.value.find(symbol => symbol.id === id)
      const quote = (await chartApi.quotes([id]))[0]
      if (!quote?.price || quote.error) throw new Error(quote?.error || cw('alertQuoteUnavailable'))
      const name = symbol ? `${symbol.name} · ${workspaceMarketLabel(symbol.id)} · ${formatNumber(price, 10)}` : alert.name
      const saved = await live.save(alert.id, alert.version, { ...alertCommand(alert), name, threshold: price,
        configuration: quoteBaseline(id, quote, alert.configuration) })
      if (!disposed) live.upsert(saved)
    } catch (cause) {
      if (missing(cause)) removeLocal(alert.id)
      else {
        live.preview(alert.id, previous)
        fail(cause); failed = true
      }
    } finally { saving.value = false; project(); if (failed) void refresh() }
  }
  function show() { if (!paused && !disposed) { error.value = ''; open.value = true; editing.value = false; settingsOpen.value = false; void refresh() } }
  async function saveTechnical(id:string,version:number,payload:ResearchAlertCreateCommand,prepare:()=>Promise<ResearchAlertCreateCommand>){
    if(saving.value||disposed)return false
    saving.value=true;live.invalidate();error.value=''
    try{
      await enableAlertDelivery(payload.notificationChannels?.includes('sound')??false,payload.notificationChannels?.includes('windows')??false)
      const command=await prepare()
      const saved=await live.save(id,version,{...payload,...command})
      if(!disposed)live.upsert(saved)
      return true
    }catch(cause){fail(cause);return false}finally{saving.value=false}
  }
  interaction = createWorkspaceAlertInteraction({ workspace: deps.workspace, rulesForCell, roundPrice: roundedPrice,
    busy: () => saving.value || !!deps.preview?.loading.value, invalidate: live.invalidate, attached: () => { if (!paused) live.start() }, add, edit, editId, removeId, movePrice })
  // The full workspace owns the global manager. Previews edit individual lines.
  if (!deps.preview) window.addEventListener('opentrading:open-alerts', show)
  function pause() { paused = true; live.pause(); replayRules.pause(); interaction?.pause() }
  function resume() { if (disposed || !paused) return; paused = false; interaction?.resume(); replayRules.resume(); live.start() }
  function dispose() {
    disposed = true; live.dispose(); replayRules.dispose(); interaction?.dispose()
    window.removeEventListener('opentrading:open-alerts', show)
  }
  const { overlays, selectedId, draggingId } = interaction
  return { alerts: visibleAlerts, technicalAlerts, saveTechnical, workspace:deps.workspace, symbols:deps.symbols, replayMode, overlays, selectedId, draggingId, project, remove, editId, removeId, open, editing, settingsOpen, settingsForm, showSettings, saveSettings,
    live, roundedPrice, quoteBaseline, saving, error, form, selectedSymbol, refresh, add, edit, save, change, show, pause, resume, dispose }
}
function localExpiry(value:unknown){const time=Date.parse(String(value??''));return Number.isFinite(time)?new Date(time-new Date(time).getTimezoneOffset()*60000).toISOString().slice(0,16):''}
