// A separate non-time-series seam. Raw market events stay unchanged; display,
// studies and drawing positions use an ordered, keyed sequence of real times.
import {tickPointLogical} from '../src/modules/chartWorkspace/tickCoordinates.mjs'
export function patchPriceCharts(input,name){
  let source=input
  const replace=(before,after)=>{
    if(source.includes(after))return
    if(!source.includes(before))throw new Error(`Unexpected Vela price-chart integration: ${name}: ${before.slice(0,85)}`)
    source=source.replace(before,after)
  }
  if(source.includes('  syncBarTransform(style) {')){
    if(!source.includes('      chartTypeSettings:'))replace('      chartStyle: this.priceStyle\n', '      chartStyle: this.priceStyle,\n      chartTypeSettings: this.renderer.getConfig?.().chartTypes?.[this.priceStyle]\n')
    source=source.replaceAll('chartTypeSettings: this.renderer.getConfig?.().chartTypes?.[this.priceStyle]','chartTypeSettings: this.typeSettings.get(this.priceStyle) ?? this.renderer.getConfig?.().chartTypes?.[this.priceStyle]')
    replace('    const transform = barTransformFor(style);\n    if (transform === this.barTransform) return;',
      '    const transform = barTransformFor(style);\n    const resampleStyle = chartType(style)?.resampleBars ? style : null;\n    if (transform === this.barTransform && resampleStyle === (this.resampleStyle ?? null)) return;\n    this.resampleStyle = resampleStyle;')
    replace('    this.bars = transform ? transform.full(this.rawBars) : this.rawBars;', '    this.bars = this.priceViewBars(this.rawBars);')
    replace('    this.renderer.setBars(this.bars, { preserveView: true });\n    this.reexecuteIndicators();', '    this.renderer.setBars(this.bars, { preserveView: true });\n    this.reexecuteIndicators();\n    for (const record of this.registry.all()) if (!record.hidden && record.native) record.native.instance.onBars();')
    replace('    this.bars = this.barTransform ? this.barTransform.full(raw) : raw;', '    this.bars = this.priceViewBars(raw);')
    replace('    trades: model.trades ?? []\n  };','    trades: model.trades ?? [],\n    backgrounds: model.backgrounds ?? [], fills: model.fills ?? [], barColors: model.barColors ?? []\n  };')
    replace('    if (patch.trades) model.trades = patch.trades;','    if (patch.trades) model.trades = patch.trades;\n    if (patch.backgrounds) model.backgrounds = patch.backgrounds;\n    if (patch.fills) model.fills = patch.fills;\n    if (patch.barColors) model.barColors = patch.barColors;')
    replace('    if (!record || !record.engine || !record.prepared || record.hidden) return;\n    const mode',`    if (!record || !record.engine || !record.prepared || record.hidden) return;
    if (chartType(this.priceStyle)?.resampleBars && this.bars.length === 0) { record.priceChartWaiting = true; return; }
    record.priceChartWaiting = false;
    const mode`)
    replace('      } else if (record.native) record.native.instance.onBars();',`      } else if (record.native) record.native.instance.onBars();
      else if (record.priceChartWaiting && this.bars.length) {
        const handle = this.handles.get(record.id); if (handle) this.executeIndicator(record.id, handle);
      }`)
    if(!source.includes('  priceViewBars(raw, bar) {'))replace('  setBarSeries(raw, opts) {',`  priceViewBars(raw, bar) {
    const resample = chartType(this.priceStyle)?.resampleBars;
    if (!resample) {
      this.renderer.setNativeData?.("opentrading.price-chart-status", null);
      return this.barTransform ? this.barTransform.full(raw) : raw;
    }
    return resample(raw, { owner: this, market: this.config.market,
      symbolInfo: this.feed.symbolInfo?.(this.config.market),
      settings: this.typeSettings.get(this.priceStyle) ?? this.renderer.getConfig?.().chartTypes?.[this.priceStyle] ?? {}, bar,
      status: (value) => this.renderer.setNativeData?.("opentrading.price-chart-status", value) });
  }
  refreshPriceView() {
    if (!chartType(this.priceStyle)?.resampleBars) return;
    this.bars = this.priceViewBars(this.rawBars);
    this.renderer.setBars(this.bars, { preserveView: true });
    this.notifySessionsBars("complete");
  }
  setBarSeries(raw, opts) {`)
    source=source.replace('symbolInfo: this.dataControl.symbolInfoSync(this.qualifiedSymbol()),','symbolInfo: this.feed.symbolInfo?.(this.config.market),')
    source=source.replace('settings: this.renderer.getConfig?.().chartTypes?.[this.priceStyle] ?? {}, bar,','settings: this.typeSettings.get(this.priceStyle) ?? this.renderer.getConfig?.().chartTypes?.[this.priceStyle] ?? {}, bar,')
    replace('  priceViewBars(raw, bar) {\n    const resample', '  priceViewBars(raw, bar) {\n    this.renderer.setNativeData?.("opentrading.raw-bars", raw);\n    const resample')
    replace('      this.typeEngines.get(typeId)?.onSettings?.(values);', '      this.typeEngines.get(typeId)?.onSettings?.(values);\n      if (typeId === this.priceStyle) this.refreshPriceView();')
    const resampleBranch=`    if (chartType(this.priceStyle)?.resampleBars) {
      if (last && bar.time < last.time) return;
      if (last && bar.time === last.time) this.rawBars[this.rawBars.length - 1] = bar;
      else this.rawBars.push(bar);
      this.barCause = last?.time === bar.time ? "tick" : "bar";
      this.bars = this.priceViewBars(this.rawBars, bar);
      if (!this.bars.length) this.blankIndicatorVisuals();
      this.renderer.setBars(this.bars, { preserveView: true });
      this.events.emit("bar", bar);
      if (notify) this.notifySessionsBars(this.historyState === "backfill" ? "backfill" : "complete");
      return;
    }`
    if(!source.includes('      this.bars = this.priceViewBars(this.rawBars, bar);'))replace('  applyBar(bar, notify = true) {\n    const last = this.rawBars[this.rawBars.length - 1];', '  applyBar(bar, notify = true) {\n    const last = this.rawBars[this.rawBars.length - 1];\n'+resampleBranch)
    let resampleSeen=false
    source=source.replace(/    if \(chartType\(this\.priceStyle\)\?\.resampleBars\) \{\n      if \(last && bar\.time < last\.time\) return;[\s\S]*?      return;\n    \}/g,()=>{
      if(resampleSeen)return ''
      resampleSeen=true;return resampleBranch
    })
    // A type can legitimately have no completed shapes yet, or fail its size
    // bound. Clear previous readings instead of showing the old type's output.
    replace('    this.rawBars = raw;\n    this.bars = this.priceViewBars(raw);', '    this.rawBars = raw;\n    this.bars = this.priceViewBars(raw);\n    if (chartType(this.priceStyle)?.resampleBars && !this.bars.length) this.blankIndicatorVisuals();')
    replace('    this.bars = this.priceViewBars(this.rawBars);\n    this.renderer.setBars', '    this.bars = this.priceViewBars(this.rawBars);\n    if (chartType(this.priceStyle)?.resampleBars && !this.bars.length) this.blankIndicatorVisuals();\n    this.renderer.setBars')
    source=source.replace('    this.bars = this.priceViewBars(this.rawBars);\n    this.renderer.setBars', '    this.bars = this.priceViewBars(this.rawBars);\n    if (!this.bars.length) this.blankIndicatorVisuals();\n    this.renderer.setBars')
    replace('      this.bars = this.priceViewBars(this.rawBars, bar);\n      this.renderer.setBars', '      this.bars = this.priceViewBars(this.rawBars, bar);\n      if (!this.bars.length) this.blankIndicatorVisuals();\n      this.renderer.setBars')
  }
  if(source.includes('function normalizeBars(bars) {')){
    if(!source.includes('function openTradingTickPointLogical('))replace('function normalizeBars(bars) {',tickPointLogical.toString().replace('function tickPointLogical(','function openTradingTickPointLogical(')+'\nfunction normalizeBars(bars) {')
    source=source.replaceAll('const x1 = coords.timeToX(bg.from);','const x1 = Number.isFinite(bg.fromLogical) ? coords.logicalToX(bg.fromLogical) : coords.timeToX(bg.from);')
    source=source.replaceAll('const x2 = coords.timeToX(bg.to);','const x2 = Number.isFinite(bg.toLogical) ? coords.logicalToX(bg.toLogical) : coords.timeToX(bg.to);')
    replace('function normalizeBars(bars) {\n  const sorted', `function normalizeBars(bars) {
  if (bars.length && typeof bars[0].key === "string") {
    const keys = new Set();
    return bars.filter((bar) => { if (keys.has(bar.key)) return false; keys.add(bar.key); return true; });
  }
  const sorted`)
    if(!source.includes('this.coords.priceBarKeys ='))replace('    this.coords.setBars(this.bars.map((b) => b.time));\n    for (const model', '    this.coords.setBars(this.bars.map((b) => b.time));\n    this.coords.priceBarKeys = new Map(this.bars.flatMap((b, i) => typeof b.key === "string" ? [[b.key, i]] : []));\n    for (const model')
    replace('    const prevHeadTime = prevBars[0]?.time;', '    const prevHeadTime = prevBars[0]?.time;\n    const previousLogicalView = this.coords.visibleLogicalRange();\n    const previousViewport = { ...this.coords.getViewport() };')
    replace('    const skipFit = opts?.preserveView === true && this.didInitialFit;',`    if (opts?.preserveView && prevBars[0]?.key && this.bars[0]?.key) {
      const anchor = Math.max(0, Math.min(prevBars.length - 1, Math.floor(previousLogicalView.to)));
      const index = this.coords.priceBarKeys.get(prevBars[anchor].key);
      if (previousViewport.rightOffset < 0 && index != null) this.coords.setViewport({ ...previousViewport,
        rightOffset: index + (previousLogicalView.to - anchor) - (this.bars.length - 1) });
      else this.coords.setViewport(previousViewport);
    }
    const skipFit = opts?.preserveView === true && this.didInitialFit;`)
    // Keyed logical positions are exposed alongside the existing calendar range.
    replace('      case "opentrading.exportSeries":',`      case "opentrading.priceTimeline":
        return { logicalRange: this.coords.visibleLogicalRange(), viewport: { ...this.coords.getViewport() },
          restore: (viewport) => this.applyViewport(viewport),
          pointAt: (logical, price) => this.drawingProjector().pxToPoint(this.coords.logicalToX(logical), this.coords.priceToY(price, this.scene.panes.get(PRICE_PANE_ID).scale, this.scene.panes.get(PRICE_PANE_ID).bounds), PRICE_PANE_ID),
          pointLogical: (point) => this.coords.pointToLogical(point),
          frame: (count = 60) => this.applyViewport({ barSpacing: Math.max(1, this.coords.width / Math.max(2, count + 6)), rightOffset: 6 }) };
      case "opentrading.exportSeries":`)
    if(!source.includes('case "opentrading.priceBarColors":'))replace('      case "opentrading.priceTimeline":',`      case "opentrading.priceBarColors":
        return new Map([...this.scene.indicators.values()].flatMap((model) => (model.barColors ?? []).map((point) => [point.key ?? point.time, point.color])));
      case "opentrading.priceTimeline":`)
    const pointMethod=`  pointToLogical(point) {
    if (point?.barBlend) return this.pointToLogical(point.barBlend[0]) + point.barBlend[2] * (this.pointToLogical(point.barBlend[1]) - this.pointToLogical(point.barBlend[0]));
    const index = this.priceBarKeys?.get(point?.barKey);
    if (index == null) { const tick = openTradingTickPointLogical(this.priceIndexKeys, point); if (tick != null) return tick; }
    return index == null ? this.timeToLogical(point.time) : index + (Number.isFinite(point.barOffset) ? point.barOffset : 0);
  }
`
    let pointSeen=false
    source=source.replace(/  pointToLogical\(point\) \{\n[\s\S]*?\n  \}\n(?=  (?:pointToLogical|timeToLogical)\()/g,()=>{if(pointSeen)return '';pointSeen=true;return pointMethod})
    if(!pointSeen)replace('  timeToLogical(ms) {\n    return barTimeToLogical',pointMethod+'  timeToLogical(ms) {\n    return barTimeToLogical')
    replace('    xOf: (time) => coords.timeToX(time),', '    xOf: (time, point) => point ? coords.logicalToX(coords.pointToLogical(point)) : coords.timeToX(time),')
    replace('      return { time, price };\n    },\n    paneIdAtY,',`      const logical = coords.xToLogical(x), index = Math.max(0, Math.min(coords.barCount - 1, Math.round(logical)));
      const barKey = coords.priceIndexKeys?.[index];
      return { time, price, ...(barKey ? { barKey, barOffset: logical - index } : {}) };
    },
    paneIdAtY,`)
    replace('    this.coords.priceBarKeys = new Map(this.bars.flatMap((b, i) => typeof b.key === "string" ? [[b.key, i]] : []));', '    this.coords.priceBarKeys = new Map(this.bars.flatMap((b, i) => typeof b.key === "string" ? [[b.key, i]] : []));\n    this.coords.priceIndexKeys = this.bars.map((b) => b.key);')
    replace('    barsBetween: (t1, t2) => Math.abs(coords.timeToLogical(t2) - coords.timeToLogical(t1)),', '    barsBetween: (t1, t2, a, b) => Math.abs(coords.pointToLogical(b ?? { time: t2 }) - coords.pointToLogical(a ?? { time: t1 })),')
    replace('    barsInRange: barsInRange ? (from, to) => barsInRange(from, to) : void 0,', '    barsInRange: barsInRange ? (from, to, a, b) => barsInRange(from, to, a, b) : void 0,')
    replace('      (from, to) => this.barsInTimeRange(from, to),', '      (from, to, a, b) => this.barsInTimeRange(from, to, a, b),')
    replace('  barsInTimeRange(from, to) {',`  barsInTimeRange(from, to, a, b) {
    if (this.bars[0]?.key && a) {
      const left = this.coords.pointToLogical(a), right = b ? this.coords.pointToLogical(b) : this.bars.length - 1;
      return this.bars.slice(Math.max(0, Math.ceil(Math.min(left, right))), Math.floor(Math.max(left, right)) + 1);
    }`)
    replace('Math.round(this.coords.timeToLogical(point.time))', 'Math.round(this.coords.pointToLogical(point))')
    replace('      snapped = { time: bar.time, price: point.price };', '      snapped = { time: bar.time, price: point.price, ...(bar.key ? { barKey: bar.key, barOffset: 0 } : {}) };')
    replace('      snapped = { time: bar.time, price };', '      snapped = { time: bar.time, price, ...(bar.key ? { barKey: bar.key, barOffset: 0 } : {}) };')
    replace('return d.anchors.map((a) => ({ time: a.time, price: a.price }));', 'return d.anchors.map((a) => ({ ...a }));')
    replace('  if (free === "both" || free === "x") anchor.time = pt.time;', '  if (free === "both" || free === "x") { anchor.time = pt.time; anchor.barKey = pt.barKey; anchor.barOffset = pt.barOffset; anchor.barBlend = pt.barBlend; }')
    replace('      t.d.anchors = t.d.translateBody(dt, dp, t.orig);',`      const proj = this.deps.projector();
      if (t.orig.some((point) => point.barKey || point.barBlend)) {
        const moved = t.orig.map((point) => { const py = proj.yOf(point.price, t.d.paneId); return py == null ? { ...point } : proj.pxToPoint(proj.xOf(point.time, point) + x - this.state.px, py + y - this.state.py, t.d.paneId); });
        t.d.anchors = t.d.type === "callout" ? [t.orig[0], ...moved.slice(1)] : moved;
      } else t.d.anchors = t.d.translateBody(dt, dp, t.orig);`)
    replace('    const guide = (time) => {\n      const x = proj.xOf(time);', '    const guide = (time, point) => {\n      const x = proj.xOf(time, point);')
    replace('    guide(a.time);\n    if (b) guide(b.time);', '    guide(a.time, a);\n    if (b) guide(b.time, b);')
  }
  if(source.includes('var _Drawing = class')){
    replace('this.anchors = (init.anchors ?? []).map((p) => ({ time: p.time, price: p.price }));', 'this.anchors = (init.anchors ?? []).map((p) => ({ ...p }));')
    replace('anchors: this.anchors.map((p) => ({ time: p.time, price: p.price })),', 'anchors: this.anchors.map((p) => ({ ...p })),')
    // Derived coordinates are computed in logical/pixel space, never by adding milliseconds to equal-time bricks.
    source=source.replaceAll('proj.xOf((a.time + b.time) / 2)', '(proj.xOf(a.time, a) + proj.xOf(b.time, b)) / 2')
    source=source.replaceAll('proj.xOf(a.time + lv.ratio * unit)', '(proj.xOf(a.time, a) + lv.ratio * (proj.xOf(b.time, b) - proj.xOf(a.time, a)))')
    source=source.replaceAll('proj.xOf(c.time + lv.ratio * unit)', '(proj.xOf(c.time, c) + lv.ratio * (proj.xOf(b.time, b) - proj.xOf(a.time, a)))')
    source=source.replaceAll('proj.xOf(c1.time + lv.ratio * (c2.time - c1.time))', '(proj.xOf(c1.time, c1) + lv.ratio * (proj.xOf(c2.time, c2) - proj.xOf(c1.time, c1)))')
    replace('return { time: p0.time, price: (p0.price + p1.price) / 2 };', 'return { ...p0, price: (p0.price + p1.price) / 2 };')
    replace('return { time: (p0.time + p1.time) / 2, price: (p0.price + p1.price) / 2 };', 'return { time: (p0.time + p1.time) / 2, barBlend: [{ ...p0 }, { ...p1 }, .5], price: (p0.price + p1.price) / 2 };')
    replace('const B = px({ time: (a.time + b.time) / 2, price: (a.price + b.price) / 2 });', 'const B = px({ time: (a.time + b.time) / 2, barBlend: [{ ...a }, { ...b }, .5], price: (a.price + b.price) / 2 });')
    replace('if (a && b && apex) apex.time = (a.time + b.time) / 2;', 'if (a && b && apex) { apex.time = (a.time + b.time) / 2; apex.barBlend = [{ ...a }, { ...b }, .5]; }')
    replace('proj.barsBetween(a.time, b.time)', 'proj.barsBetween(a.time, b.time, a, b)')
    source=source.replaceAll('proj.barsInRange?.(from, to)', 'proj.barsInRange?.(from, to, a, b)')
    replace('proj.barsInRange?.(a.time, Number.POSITIVE_INFINITY)', 'proj.barsInRange?.(a.time, Number.POSITIVE_INFINITY, a)')
    replace('    t0: bars[0].time,\n    t1: bars[n - 1].time,', '    t0: bars[0].time,\n    t1: bars[n - 1].time,\n    p0: { ...bars[0], barKey: bars[0].key }, p1: { ...bars[n - 1], barKey: bars[n - 1].key },')
    replace('x0: proj.xOf(f.t0),\n      x1: proj.xOf(f.t1),', 'x0: proj.xOf(f.t0, f.p0),\n      x1: proj.xOf(f.t1, f.p1),')
    replace('const endTime = proj.pxToPoint(endPx, ey, this.paneId).time;', 'const endPoint = proj.pxToPoint(endPx, ey, this.paneId), endTime = endPoint.time;')
    replace('{ time: e.time, price: e.price },\n      { time: endTime,', '{ ...e },\n      { ...endPoint, time: endTime,')
    replace('{ time: endTime, price: proj.pxToPoint(ex, targetPx, this.paneId).price }', '{ ...endPoint, time: endTime, price: proj.pxToPoint(ex, targetPx, this.paneId).price }')
    replace('const stop = {\n      time: a1.time,', 'const stop = {\n      ...a1, time: a1.time,')
    replace('bars.map((b) => ({ time: b.time, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 }))', 'bars.map((b) => ({ ...b, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 }))')
    replace('out.push({ time: b.time, mid, upper: mid + dev, lower: mid - dev });', 'out.push({ time: b.time, barKey: b.key, mid, upper: mid + dev, lower: mid - dev });')
  }
  if(source.includes('function accumulateBar(rows, min, rowH, bar) {')){
    replace(`  const side = bar.close >= bar.open ? "up" : "down";
  const hit = /* @__PURE__ */ new Set();
  for (const p of [bar.open, bar.high, bar.low, bar.close]) {
    hit.add(clampIndex(Math.floor((p - min) / rowH), n));
  }
  for (const k of hit) rows[k][side] += v;`, `  const measured = bar.key?.startsWith("tick:") && Number.isFinite(bar.buyVolume) && Number.isFinite(bar.sellVolume) && bar.buyVolume >= 0 && bar.sellVolume >= 0 && Math.abs(bar.buyVolume + bar.sellVolume - v) <= 1e-8 * Math.max(1, v);
  const up = measured ? bar.buyVolume : bar.close >= bar.open ? v : 0, down = measured ? bar.sellVolume : v - up;
  const first = clampIndex(Math.floor((bar.low - min) / rowH), n), last = clampIndex(Math.floor((bar.high - min) / rowH), n);
  if (bar.high === bar.low) { rows[first].up += up; rows[first].down += down; return; }
  for (let k = first; k <= last; k++) {
    const overlap = Math.min(bar.high, rows[k].price + rowH) - Math.max(bar.low, rows[k].price);
    if (overlap > 0) { const fraction = overlap / (bar.high - bar.low); rows[k].up += up * fraction; rows[k].down += down * fraction; }
  }`)
    replace('developingPoc.push({ time: bar.time, price:', 'developingPoc.push({ ...bar, barKey: bar.key, time: bar.time, price:')
    replace('developingVaHigh.push({ time: bar.time, price:', 'developingVaHigh.push({ ...bar, barKey: bar.key, time: bar.time, price:')
    replace('developingVaLow.push({ time: bar.time, price:', 'developingVaLow.push({ ...bar, barKey: bar.key, time: bar.time, price:')
  }
  // Projectors accept both the real market time and its optional keyed anchor.
  // This matches only a simple point member, leaving time-only calls unchanged.
  source=source.replace(/proj\.xOf\(((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\.time\)/g,'proj.xOf($1.time, $1)')
  return source
}
