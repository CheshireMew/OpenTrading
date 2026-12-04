// Count-based source bars share keyed coordinates with price charts. Never
// turn a trade ID into a timestamp, or merge distinct trades by millisecond.
export function patchTickCharts(input,name){
  let source=input
  const replace=(before,after)=>{
    if(source.includes(after))return
    if(!source.includes(before))throw Error(`Unexpected Vela tick integration: ${name}: ${before.slice(0,90)}`)
    source=source.replace(before,after)
  }
  if(source.includes('function timeframeToMs(timeframe)')){
    if(!source.includes('function openTradingTickTimeframe(value)'))replace('function timeframeToMs(timeframe) {','function openTradingTickTimeframe(value) { return /^(1|10|100|1000)T$/.test(value ?? ""); }\nfunction timeframeToMs(timeframe) {')
    replace('  const tf = timeframe.trim();\n  if (NAMED_TF_MS[tf])','  const tf = timeframe.trim();\n  if (openTradingTickTimeframe(tf)) return 0;\n  if (NAMED_TF_MS[tf])')
    replace('  async loadRange(cfg, range) {\n    if (!this.inner.loadRange)','  async loadRange(cfg, range) {\n    if (cfg.symbol?.startsWith("opentrading:") && openTradingTickTimeframe(cfg.timeframe)) return this.inner.loadRange(cfg, range);\n    if (!this.inner.loadRange)')
    replace('    const requested = market.bars ?? 500;','    const requested = openTradingTickTimeframe(market.timeframe) ? Math.min(market.bars ?? 500, 40000) : market.bars ?? 500;')
    replace('  extendDepth(gen, requested) {','  extendDepth(gen, requested) {\n    if (openTradingTickTimeframe(this.config.market.timeframe)) requested = Math.min(requested, 40000);')
    replace('          to: this.rawBars[0].time,\n          // overlap-by-one:', '          to: this.rawBars[0].time,\n          ...(openTradingTickTimeframe(this.config.market.timeframe) ? { beforeKey: this.rawBars[0].key } : {}),\n          // overlap-by-one:')
    replace('        const head = chunk.filter((b) => b.time < oldest);','        const head = openTradingTickTimeframe(this.config.market.timeframe)\n          ? chunk.filter((b) => BigInt(b.firstTradeId) < BigInt(this.rawBars[0].firstTradeId))\n          : chunk.filter((b) => b.time < oldest);')
    replace('          if (head[i].time <= head[i - 1].time) {','          if (openTradingTickTimeframe(this.config.market.timeframe) ? BigInt(head[i].firstTradeId) <= BigInt(head[i - 1].lastTradeId) : head[i].time <= head[i - 1].time) {')
    replace('  canHeal() {\n    return !!this.feed.loadRange','  canHeal() {\n    if (openTradingTickTimeframe(this.config.market.timeframe)) return false;\n    return !!this.feed.loadRange')
    replace('    const resample = chartType(this.priceStyle)?.resampleBars;\n    if (!resample) {','    const resample = chartType(this.priceStyle)?.resampleBars;\n    this.renderer.setNativeData?.("opentrading.tick-timeframe", openTradingTickTimeframe(this.config.market.timeframe) ? this.config.market.timeframe : null);\n    if (!resample) {')
    replace('  setBarSeries(raw, opts) {\n    this.rawBars = raw;',`  setBarSeries(raw, opts) {
    if (openTradingTickTimeframe(this.config.market.timeframe)) raw = raw.slice(-40000);
    this.tickRawStart = 0;
    this.tickRawKeys = new Map(raw.flatMap((b, i) => b.key ? [[b.key, i]] : []));
    this.rawBars = raw;`)
    const tickBranch=`    if (openTradingTickTimeframe(this.config.market.timeframe)) {
      const ordinal = this.tickRawKeys?.get(bar.key);
      const index = ordinal == null ? -1 : ordinal - (this.tickRawStart ?? 0);
      if (index >= 0) {
        const old = this.rawBars[index];
        if (BigInt(old.lastTradeId) > BigInt(bar.lastTradeId) || old.closed && !bar.closed) return;
        this.rawBars[index] = bar;
      } else {
        if (last && BigInt(bar.firstTradeId) <= BigInt(last.firstTradeId)) return;
        this.tickRawKeys ??= new Map();
        this.tickRawKeys.set(bar.key, this.rawBars.length + (this.tickRawStart ?? 0));
        this.rawBars.push(bar);
        if (this.rawBars.length > 40000) {
          const removed = this.rawBars.splice(0, this.rawBars.length - 40000);
          for (const old of removed) this.tickRawKeys.delete(old.key);
          this.tickRawStart = (this.tickRawStart ?? 0) + removed.length;
        }
      }
      this.barCause = last?.key === bar.key ? "tick" : "bar";
      this.tickNotify = this.tickNotify || notify;
      if (this.tickRaf == null) {
        const generation = this.generation;
        this.tickRaf = requestAnimationFrame(() => {
          this.tickRaf = null;
          if (this.generation !== generation) return;
          this.bars = this.priceViewBars(this.rawBars);
          this.renderer.setBars(this.bars, { preserveView: true });
          const pending = this.tickNotify; this.tickNotify = false;
          if (pending) this.notifySessionsBars(this.historyState === "backfill" ? "backfill" : "complete");
        });
      }
      this.events.emit("bar", bar);
      return;
    }`
    replace('  applyBar(bar, notify = true) {\n    const last = this.rawBars[this.rawBars.length - 1];','  applyBar(bar, notify = true) {\n    const last = this.rawBars[this.rawBars.length - 1];\n'+tickBranch)
    replace('  bumpGeneration() {','  bumpGeneration() {\n    if (this.tickRaf != null) cancelAnimationFrame(this.tickRaf);\n    this.tickRaf = null; this.tickNotify = false;')
    if(!source.includes('    rawOpen: raw.open,')){
      const before=source.includes('    ...raw,\n    time: raw.time,\n    open: haOpen,')?'    ...raw,\n    time: raw.time,\n    open: haOpen,':'    time: raw.time,\n    open: haOpen,'
      replace(before,'    ...raw,\n    rawOpen: raw.open, rawHigh: raw.high, rawLow: raw.low, rawClose: raw.close,\n    time: raw.time,\n    open: haOpen,')
    }
    if(!source.includes('function openTradingTickAxis(scene, coords, target)'))replace('function formatTimeStamp(ms, timeZone, barIntervalMs) {',`function openTradingTickAxis(scene, coords, target) {
  if (!scene.nativeData.get("opentrading.tick-timeframe")) return null;
  const range = coords.visibleLogicalRange(), out = [];
  const first = Math.max(0, Math.ceil(range.from)), last = Math.min(scene.bars.length - 1, Math.floor(range.to));
  const step = Math.max(1, Math.ceil((last - first + 1) / Math.max(1, target)));
  for (let index = Math.ceil(first / step) * step; index <= last; index += step) {
    const bar = scene.bars[index], date = zonedDate(bar.time, scene.timezone);
    const label = pad2(date.getUTCHours()) + ":" + pad2(date.getUTCMinutes()) + ":" + pad2(date.getUTCSeconds()) + "." + String(date.getUTCMilliseconds()).padStart(3, "0");
    out.push({ time: bar.time, x: coords.logicalToX(index), label, major: false });
  }
  return out;
}
function formatTimeStamp(ms, timeZone, barIntervalMs, tickBased = false) {`)
    replace('barIntervalMs < MIN || barIntervalMs % MIN !== 0 ? ":" + pad2(d.getUTCSeconds()) : ""','tickBased || barIntervalMs < MIN || barIntervalMs % MIN !== 0 ? ":" + pad2(d.getUTCSeconds()) + (tickBased ? "." + String(d.getUTCMilliseconds()).padStart(3, "0") : "") : ""')
    replace('formatTimeStamp(coords.logicalToTime(logical), scene.timezone, coords.barInterval)','formatTimeStamp(coords.logicalToTime(logical), scene.timezone, coords.barInterval, !!scene.nativeData.get("opentrading.tick-timeframe"))')
    replace('formatTimeStamp(ext.time, scene.timezone, coords.barInterval)','formatTimeStamp(ext.time, scene.timezone, coords.barInterval, !!scene.nativeData.get("opentrading.tick-timeframe"))')
    replace('const ticks = timeTicks(tr.from, tr.to, target, offset).map((tick) => ({ ...tick, x: coords.timeToX(tick.time), half:', 'const ticks = (openTradingTickAxis(scene, coords, target) ?? timeTicks(tr.from, tr.to, target, offset)).map((tick) => ({ ...tick, x: tick.x ?? coords.timeToX(tick.time), half:')
    replace('for (const tick of timeTicks(tr.from, tr.to, 8, offset)) {\n        const x = Math.round(coords.timeToX(tick.time)) + 0.5;', 'for (const tick of openTradingTickAxis(scene, coords, 8) ?? timeTicks(tr.from, tr.to, 8, offset)) {\n        const x = Math.round(tick.x ?? coords.timeToX(tick.time)) + 0.5;')
    replace('const cdText = scene.showCountdown ? countdownText(', 'const cdText = scene.showCountdown && !scene.nativeData.get("opentrading.tick-timeframe") ? countdownText(')
    replace('      this.userDrawings?.seriesGateway ? (tf, from, to) => this.userDrawings.seriesGateway.seriesInRange(tf, from, to) : void 0', '      this.userDrawings?.seriesGateway ? (tf, from, to, a, b) => this.userDrawings.seriesGateway.seriesInRange(tf, from, to, a, b) : void 0')
    replace('    const chartBars = proj.barsBetween ? proj.barsBetween(from, to) : 0;', '    const tickBased = /^tick:/.test(a.barKey ?? "") && /^tick:/.test(b.barKey ?? "");\n    const chartBars = proj.barsBetween ? proj.barsBetween(from, to, a, b) : 0;')
    replace('    const res = proj.seriesInRange && chartMs > 0 && w > 1 && h > 1 ? proj.seriesInRange(d.magnifier.timeframe, from, to + chartMs) : void 0;', '    const res = proj.seriesInRange && (chartMs > 0 || tickBased) && w > 1 && h > 1 ? proj.seriesInRange(d.magnifier.timeframe, from, to + chartMs, a, b) : void 0;')
    replace('      const halfPitch = (proj.xOf(from + chartMs) - proj.xOf(from)) / 2;', '      const halfPitch = tickBased ? 0 : (proj.xOf(from + chartMs) - proj.xOf(from)) / 2;')
    replace('      const cx0 = proj.xOf(bar.time, bar) - halfPitch;\n      const cx1 = proj.xOf(bar.time + barMs) - halfPitch;', '      const cx0 = bar.barKey ? proj.xOf(bar.time, { ...bar, barOffset: -.5 }) : proj.xOf(bar.time, bar) - halfPitch;\n      const cx1 = bar.barKey ? proj.xOf(bar.time, { ...bar, barOffset: .5 }) : proj.xOf(bar.time + barMs) - halfPitch;')
    replace('      pts.push([proj.xOf(bar.time + barMs / 2) - halfPitch, y]);', '      pts.push([bar.barKey ? proj.xOf(bar.time, bar) : proj.xOf(bar.time + barMs / 2) - halfPitch, y]);')
    replace('  seriesInRange(timeframe, from, to) {\n    if (!this.deps.canFetch())', `  tickSeriesInRange(timeframe, a, b) {
    if (!this.deps.canFetch()) return { state: "unavailable", reason: "no-source" };
    const count = Number(this.deps.chartTimeframe().slice(0, -1));
    if (count === 1) return { state: "unavailable", reason: "none-lower" };
    const lower = timeframe === "auto" || !timeframe.trim() ? String(count / 10) + "T" : timeframe;
    if (!openTradingTickTimeframe(lower) || Number(lower.slice(0, -1)) >= count) return { state: "unavailable", reason: "not-lower" };
    const parse = (point) => /^tick:(\\d+):(\\d+):(1|10|100|1000)$/.exec(point?.barKey ?? "");
    const left = parse(a), right = parse(b);
    if (!left || !right) return { state: "unavailable", reason: "not-lower" };
    const low = BigInt(left[2]) < BigInt(right[2]) ? BigInt(left[2]) : BigInt(right[2]);
    const leftEnd = BigInt(left[2]) + BigInt(left[3]), rightEnd = BigInt(right[2]) + BigInt(right[3]);
    const high = leftEnd > rightEnd ? leftEnd : rightEnd, step = Number(lower.slice(0, -1));
    const limit = Math.ceil(Number(high - low) / step) + 2;
    if (limit > MAX_BARS) return { state: "unavailable", reason: "too-wide" };
    this.tickCache ??= new Map();
    const key = this.deps.marketKey() + "|" + lower + "|" + low + "|" + high;
    let entry = this.tickCache.get(key);
    if (entry && (!entry.retry || Date.now() < entry.retry)) return entry.result;
    const result = { state: "loading", bars: entry?.result.bars ?? [], timeframe: lower, barMs: 0 };
    entry = { result, retry: 0 }; this.tickCache.set(key, entry);
    while (this.tickCache.size > MAX_ENTRIES) this.tickCache.delete(this.tickCache.keys().next().value);
    void this.deps.fetchBars(lower, { beforeKey: "tick:" + left[1] + ":" + high + ":" + step, limit }).then((bars) => {
      const selected = bars.filter((bar) => BigInt(bar.firstTradeId) < high && BigInt(bar.lastTradeId) >= low).map((bar) => ({ ...bar, barKey: bar.key }));
      entry.result = { state: "ready", bars: selected, timeframe: lower, barMs: 0 };
      entry.retry = selected.at(-1)?.closed === false ? Date.now() + 3000 : 0;
      this.fire();
    }).catch(() => { entry.result = { state: "unavailable", reason: "no-source" }; entry.retry = Date.now() + RETRY_MS; this.fire(); });
    return result;
  }
  seriesInRange(timeframe, from, to, a, b) {
    if (openTradingTickTimeframe(this.deps.chartTimeframe())) return this.tickSeriesInRange(timeframe, a, b);
    if (!this.deps.canFetch())`)
  }
  if(source.includes('function parseTimeframe(text) {')){
    replace('  S: 1e3,\n  MIN:', '  T: NaN,\n  S: 1e3,\n  MIN:')
    replace('  S: "second",\n  MIN:', '  T: "tick",\n  S: "second",\n  MIN:')
    replace('var UNIT_SHORT = { S: "s",','var UNIT_SHORT = { T: "T", S: "s",')
    replace('return letter === "S" || letter === "H"','return letter === "T" || letter === "S" || letter === "H"')
    replace('  if (key === "S") return `${count}S`;','  if (key === "T") return `${count}T`;\n  if (key === "S") return `${count}S`;')
    replace('  if (!Number.isFinite(count) || count < 1) return { valid: false };','  if (!Number.isFinite(count) || count < 1 || key === "T" && ![1, 10, 100, 1000].includes(count)) return { valid: false };')
  }
  return source
}
