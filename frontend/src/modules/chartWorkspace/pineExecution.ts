import { ref } from 'vue'
import type { IndicatorHandle, Vela } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { PineDocuments } from './pineDocuments'
import { findScriptIndicators, markScript } from './persistence'
import { checkPine } from './pineCompatibility.mjs'
import { cw } from './locale'
import type { WorkspaceDocument } from './api'
import {capturePineLibraries,pineLibraryCatalog,rememberPineLibraries,rememberedPineLibraries} from './pineLibraryCatalog'
import {pineLibraryTitle} from './pineLibrarySyntax.mjs'
import {preferredPineSettings} from './indicatorPreferences'

export function createPineExecution(deps: {
  workspace: () => VelaWorkspace | undefined
  documents: Pick<PineDocuments, 'scripts' | 'selectedScript' | 'source' | 'scriptDirty' | 'scriptLoading' | 'saveScript' | 'selectionEpoch'>
  onError: (error: unknown) => void
  log: (message: string) => void
  dirty: () => void
}) {
  const executing = ref(false), scriptRunning = ref('')
  const pineError = ref<{ message: string; line?: number; column?: number } | null>(null)
  const pending = new Set<() => void>()
  let disposed = false, runEpoch = 0
  async function addPine() {
    return execute(async epoch => {
      const workspace = deps.workspace(), cell = workspace?.active, docs = deps.documents
      if (!cell || docs.scriptLoading.value) return
      const documentEpoch = docs.selectionEpoch()
      let script = docs.selectedScript.value
      if (docs.scriptDirty.value || !script) { script = await docs.saveScript(false); if (!script) return }
      if (disposed || epoch !== runEpoch || documentEpoch !== docs.selectionEpoch() || deps.workspace()?.active !== cell || docs.source.value !== script.data.source) return
      return runScript(workspace!, cell, script, epoch)
    })
  }
  async function addSavedScript(script: WorkspaceDocument) {
    return execute(async epoch => {
      const workspace = deps.workspace(), cell = workspace?.active
      if (workspace && cell) return runScript(workspace, cell, script, epoch)
    })
  }
  async function execute(action: (epoch: number) => Promise<boolean | undefined>) {
    if (disposed || executing.value) return
    const epoch = ++runEpoch
    executing.value = true
    pineError.value = null
    try {
      return await action(epoch)
    } catch (error) {
      if (disposed || epoch !== runEpoch) return
      const value = error as Error & { line?: number; column?: number }
      pineError.value = { message: value.message ?? String(error), line: value.line, column: value.column }
      scriptRunning.value = cw('keptPrevious')
      deps.onError(error)
      return false
    } finally { executing.value = false }
  }
  async function runScript(workspace: VelaWorkspace, cell: NonNullable<VelaWorkspace['active']>, script: WorkspaceDocument, epoch: number) {
    const code = String(script.data.source), chart = cell.chart
    if(pineLibraryTitle(code))throw new Error(cw('libraryCannotAdd'))
    const libraries=capturePineLibraries(code,pineLibraryCatalog(deps.documents.scripts.value))
    checkPine(code,libraries)
    const matches = findScriptIndicators(chart, script.id)
    let handle: IndicatorHandle | undefined = matches[matches.length - 1]
    const updating = !!handle
    if (handle) {
      if (handle.source !== code) {
        const previous = { source: handle.source!, libraries: rememberedPineLibraries(handle.id, handle.source!) ?? {},
          inputs: { ...handle.inputValues() }, props: { ...handle.propValues() } }
        rememberPineLibraries(handle.id,code,libraries)
        try {
          await waitForIndicator(chart, handle, code)
          if (disposed || epoch !== runEpoch) throw new Error(cw('runCancelled'))
        } catch (error) {
          // A runtime failure happens after preparation. Restore the last working
          // source and settings on the same handle; a failed edit must not remove it.
          if (chart.indicators().includes(handle)) {
            rememberPineLibraries(handle.id,previous.source,previous.libraries)
            if (handle.source !== previous.source) {
              handle.setInputs(previous.inputs); handle.setProps(previous.props)
              await waitForIndicator(chart, handle, previous.source, false)
            } else handle.updateCode(previous.source) // Supersede an unfinished prepare after cancellation.
            deps.dirty()
          }
          throw error
        }
      }
    } else {
      const id = crypto.randomUUID()
      rememberPineLibraries(id,code,libraries)
      const preferred=preferredPineSettings(script.id)
      workspace.context().addIndicator({ script: code, name: script.name, id, language: 'pine',inputs:preferred?.inputs,props:preferred?.props })
      handle = chart.indicators().find(item => item.id === id)
      if (!handle) throw new Error(cw('cannotCreateIndicator'))
      await waitForIndicator(chart, handle)
      if (disposed || epoch !== runEpoch) { handle.remove(); return }
    }
    markScript(chart, handle.id, script.id, script.version)
    // Clean up copies produced by the previous always-add behavior, only after
    // the selected script has applied successfully. Other scripts stay separate.
    for (const copy of findScriptIndicators(chart, script.id)) if (copy !== handle) copy.remove()
    scriptRunning.value = cw(updating ? 'scriptUpdated' : 'scriptAdded', { version: script.version, cell: cell.id })
    deps.log(cw('scriptRunLog', { name: script.name, version: script.version, cell: cell.id }))
    deps.dirty()
    return true
  }
  function waitForIndicator(chart: Vela, handle: IndicatorHandle, source?: string, cancellable = true) {
    return new Promise<IndicatorHandle>((resolve, reject) => {
      let settled = false
      const offs: (() => void)[] = []
      let poll: ReturnType<typeof setTimeout> | undefined
      const finish = (error: Error | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer); clearTimeout(poll); offs.forEach(off => off()); pending.delete(cancel)
        if (error) { if (source === undefined) handle.remove(); reject(error) } else resolve(handle)
      }
      const cancel = () => finish(new Error(cw('runCancelled')))
      const timer = setTimeout(() => finish(new Error(cw('scriptTimeout'))), 65000)
      offs.push(handle.on('error', ({ error }) => finish(error)),
        chart.on('indicator:removed', ({ id }) => { if (id === handle.id) cancel() }))
      if (cancellable) pending.add(cancel)
      if (source === undefined) offs.push(handle.on('ready', () => finish(null)))
      else {
        // A reused handle emits ready only once; code updates finish with a run.
        offs.push(chart.on('script:run', event => {
          if (event.id === handle.id && event.cause === 'code' && handle.source === source) finish(null)
        }))
        const checkHidden = () => {
          if (settled) return
          if (!handle.visible && handle.source === source) finish(null)
          else poll = setTimeout(checkHidden, 20)
        }
        try { handle.updateCode(source); checkHidden() }
        catch (error) { finish(error as Error) }
      }
    })
  }
  function cancelPine() {
    runEpoch++
    for (const cancel of pending) cancel()
    pending.clear()
    if (!disposed) deps.log(cw('stoppedAdding'))
  }
  function dispose() { disposed = true; cancelPine() }
  return { executing, scriptRunning, pineError, addPine, addSavedScript, cancelPine, dispose }
}
