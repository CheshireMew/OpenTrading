// Keep every shell entry (keyboard, status line, range chips and sync) on the
// host's validated asynchronous market transition. Unhandled events retain the
// library's behavior; handled requests never mutate the cell optimistically.
export function patchWorkspaceNavigation(source, name) {
  for (const [before, after] of [
    ['      if (setting && ![...this.cellsById.values()].some((c) => c.chart.renderer.supportsExternalCrosshair)) {',
      '      if (setting && this.cellsById.size > 0 && ![...this.cellsById.values()].some((c) => c.chart.renderer.supportsExternalCrosshair)) {'],
    ['  setSymbol(symbol) {\n    if (!this.inner || symbol === this.symbol) return;',
      '  setSymbol(symbol) {\n    if (!this.inner || symbol === this.symbol) return;\n    if (!this.host.dispatchEvent(new CustomEvent("opentrading:market-request", { bubbles: true, cancelable: true, detail: { cellId: this.id, symbol } }))) return;'],
    ['  setTimeframe(timeframe) {\n    if (!this.inner || timeframe === this.timeframe) return;',
      '  setTimeframe(timeframe) {\n    if (!this.inner || timeframe === this.timeframe) return;\n    if (!this.host.dispatchEvent(new CustomEvent("opentrading:market-request", { bubbles: true, cancelable: true, detail: { cellId: this.id, timeframe } }))) return;'],
    ['  applyRange(preset) {\n    if (!this.inner || this.destroyed) return;',
      '  applyRange(preset) {\n    if (!this.inner || this.destroyed) return;\n    if (!this.host.dispatchEvent(new CustomEvent("opentrading:market-request", { bubbles: true, cancelable: true, detail: { cellId: this.id, timeframe: preset.tf, range: preset } }))) return;'],
    ['  propagateMarket(originId) {\n    if (this.syncBusy || this.destroyed) return;',
      '  propagateMarket(originId) {\n    if (this.syncBusy || this.destroyed) return;\n    if (!this.root.dispatchEvent(new CustomEvent("opentrading:market-sync", { bubbles: true, cancelable: true, detail: { cellId: originId } }))) return;'],
    ['    if (hit.target === "symbol") this.symbolPicker.type(hit.text);',
      '    if (hit.target === "symbol") {\n      if (this.root.dispatchEvent(new CustomEvent("opentrading:symbol-search", { bubbles: true, cancelable: true, detail: { query: hit.text } }))) this.symbolPicker.type(hit.text);\n    }'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela market navigation: ${name}`)
    source = source.replace(before, after)
  }
  return source
}
