// Keep OpenTrading's rendering and interaction corrections on Vela 0.7.6.
// Vela strokes every plot segment separately. At fractional pixel
// positions, translucent joins acquire repeating antialiasing seams. Stroke
// each connected, same-color run once, preserving gaps and color changes.
import fs from 'node:fs'
import crypto from 'node:crypto'
import { patchChartFeedback } from './vela-feedback.mjs'
import { patchWorkspaceNavigation } from './vela-navigation.mjs'
import { patchPriceCharts } from './vela-price-charts.mjs'
import { patchPinePriceCharts } from './vela-pine-price-charts.mjs'
import { patchSecondIntervals } from './vela-second-intervals.mjs'
import { patchTickCharts } from './vela-tick-charts.mjs'
import { patchPresetColors } from './vela-preset-colors.mjs'

const root = new URL('../node_modules/@luxalgo/vela/', import.meta.url)
const meta = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'))
if (meta.version !== '0.7.6') throw new Error('Revalidate OpenTrading Vela corrections before upgrading')

const signature = '  drawPolyline(ctx, s, pane, coords, i0, i1, step, off = 0) {'
const expected = '4a25c0179b6444967369c25acc7c0e00a5453b493ea25d763349d08cc7b067af'
const candleSignature = 'var CANDLE_BODY_MIN_SPACING = 3;'
const candleExpected = '5f9512c4853e610b3676e0fc21a1f3f04d979cfa22c963b79dfce2ea8e406f7a'
const candlePrevious = 'b8efbf9169bbecdb98e5b4264bc84d57ff8801f8d37c687c19685ae8f68a28f0'
const candleReplacement = `${candleSignature}
var CANDLE_WICK_W = 1;
var CANDLE_AGG_MAX_SPACING = 1;
function wickWidth(spacing) {
  return Math.min(CANDLE_WICK_W, spacing / 3);
}
function candleTier(spacing, dpr = 1) {
  if (spacing < CANDLE_AGG_MAX_SPACING) return "aggregate";
  if (spacing * dpr < CANDLE_BODY_MIN_SPACING) return "wick";
  return "full";
}
function snapY(yCss, dpr) {
  return Math.round(yCss * dpr) / dpr;
}
function candleGeometry(xCss, spacing, dpr, bodyScale = 1) {
  // Reserve a device-pixel gap between bodies. Keep their centers aligned with
  // thin wicks instead of rounding the body out over its neighboring candle.
  const wickDev = Math.max(1, Math.floor(wickWidth(spacing) * dpr));
  const wickLeftDev = Math.round(xCss * dpr - wickDev / 2);
  const maximum = Math.max(wickDev, Math.floor(spacing * dpr) - 1);
  let bodyDev = Math.max(wickDev, Math.min(maximum, Math.round(spacing * 0.85 * bodyScale * dpr)));
  if ((bodyDev - wickDev) % 2 !== 0) bodyDev -= 1;
  const sideDev = (bodyDev - wickDev) / 2;
  return {
    wickX: wickLeftDev / dpr,
    wickW: wickDev / dpr,
    bodyX: (wickLeftDev - sideDev) / dpr,
    bodyW: bodyDev / dpr,
    center: (wickLeftDev + wickDev / 2) / dpr
  };
}`
const strokedWick = `        ctx.globalAlpha = this.candleStructureAlpha;
        ctx.strokeStyle = wick;
        ctx.lineWidth = g.wickW;
        ctx.beginPath();
        if (drawBody) {
          ctx.moveTo(x, hY);
          ctx.lineTo(x, top);
          ctx.moveTo(x, top + bodyH);
          ctx.lineTo(x, lY);
        } else {
          ctx.moveTo(x, hY);
          ctx.lineTo(x, lY);
        }
        ctx.stroke();`
const crispWick = `        ctx.globalAlpha = this.candleStructureAlpha;
        ctx.fillStyle = wick;
        // Rectangles have exact, square endpoints regardless of a preceding
        // indicator's line-cap setting. Match the WebGL wick geometry.
        if (drawBody) {
          ctx.fillRect(g.wickX, hY, g.wickW, Math.max(0, top - hY));
          ctx.fillRect(g.wickX, top + bodyH, g.wickW, Math.max(0, lY - (top + bodyH)));
        } else {
          ctx.fillRect(g.wickX, hY, g.wickW, Math.max(0, lY - hY));
        }`
const replacement = `${signature}
    // OpenTrading: connected same-color plots share one antialiased stroke.
    ctx.save();
    ctx.lineWidth = Math.max(0.5, s.style.width);
    ctx.lineJoin = "round";
    ctx.lineCap = "butt";
    setDash(ctx, s.style.lineStyle);
    let have = false;
    let color;
    let startX = 0, startY = 0, lastX = 0, lastY = 0;
    let pending = false;
    // Redundant collinear vertices also trigger Chromium's thin-stroke
    // antialiasing artifacts. Keep the identical geometry with fewer vertices.
    const lineTo = (x, y) => {
      if (pending) {
        const ax = lastX - startX, ay = lastY - startY;
        const bx = x - lastX, by = y - lastY;
        if (Math.abs(ax * by - ay * bx) > 1e-8 || ax * bx + ay * by < 0) {
          ctx.lineTo(lastX, lastY);
          startX = lastX;
          startY = lastY;
        }
      }
      lastX = x;
      lastY = y;
      pending = true;
    };
    const flush = () => {
      if (have) {
        if (pending) ctx.lineTo(lastX, lastY);
        ctx.stroke();
      }
      have = false;
      pending = false;
    };
    for (let i = Math.max(1, i0 - 1); i <= i1; i += 1) {
      const p = s.points[i - off];
      const pv = s.points[i - 1 - off];
      if (!p || p.value === null || !pv || pv.value === null) {
        flush();
        continue;
      }
      const x = coords.logicalToX(i);
      const y = coords.priceToY(p.value, pane.scale, pane.bounds);
      const nextColor = p.color ?? s.style.color;
      if (!have || color !== nextColor) {
        flush();
        color = nextColor;
        ctx.strokeStyle = color;
        ctx.beginPath();
        startX = coords.logicalToX(i - 1);
        startY = coords.priceToY(pv.value, pane.scale, pane.bounds);
        ctx.moveTo(startX, startY);
      }
      if (step) lineTo(x, coords.priceToY(pv.value, pane.scale, pane.bounds));
      lineTo(x, y);
      have = true;
    }
    flush();
    ctx.restore();
  }`

const glSignature = '  emitPolyline(b, s, pane, coords, i0, i1, step, off = 0) {'
const glExpected = '397d84728223d565fd8026257d215b31fb99ef9662c43690c7c96acfe7361d31'
const glReplacement = `${glSignature}
    // OpenTrading: adjacent solid segments share mesh edges. Round circles at
    // every vertex overpaint translucent segments and appear as bright dots.
    const w = Math.max(0.5, s.style.width);
    const hw = w / 2;
    const pattern = DASH[s.style.lineStyle] ?? null;
    if (pattern || step) {
      for (let i = Math.max(1, i0 - 1); i <= i1; i += 1) {
        const p = s.points[i - off], pv = s.points[i - 1 - off];
        if (!p || p.value === null || !pv || pv.value === null) continue;
        const x = coords.logicalToX(i), y = coords.priceToY(p.value, pane.scale, pane.bounds);
        const px = coords.logicalToX(i - 1), py = coords.priceToY(pv.value, pane.scale, pane.bounds);
        const c = parseColor(p.color ?? s.style.color);
        if (step) {
          b.dashedSeg(px, py, x, py, w, c, pattern);
          b.dashedSeg(x, py, x, y, w, c, pattern);
        } else b.dashedSeg(px, py, x, y, w, c, pattern);
      }
      return;
    }
    let run = [];
    const flush = () => {
      if (run.length < 2) { run = []; return; }
      const normals = [];
      for (let i = 1; i < run.length; i += 1) {
        const dx = run[i].x - run[i - 1].x, dy = run[i].y - run[i - 1].y;
        const length = Math.hypot(dx, dy) || 1;
        normals.push({ x: -dy / length, y: dx / length });
      }
      const edges = run.map((p, i) => {
        const a = normals[Math.max(0, i - 1)], z = normals[Math.min(i, normals.length - 1)];
        const mx = a.x + z.x, my = a.y + z.y;
        const denominator = mx * z.x + my * z.y;
        const factor = denominator > 1e-6 ? Math.min(hw / denominator, 4 * hw / Math.hypot(mx, my)) : 0;
        const nx = factor ? mx * factor : z.x * hw, ny = factor ? my * factor : z.y * hw;
        return { lx: p.x + nx, ly: p.y + ny, rx: p.x - nx, ry: p.y - ny };
      });
      for (let i = 1; i < run.length; i += 1) {
        const a = edges[i - 1], z = edges[i];
        b.quad(a.lx, a.ly, z.lx, z.ly, z.rx, z.ry, a.rx, a.ry, parseColor(run[i].color));
      }
      run = [];
    };
    for (let i = Math.max(1, i0 - 1); i <= i1; i += 1) {
      const p = s.points[i - off], pv = s.points[i - 1 - off];
      if (!p || p.value === null || !pv || pv.value === null) { flush(); continue; }
      if (!run.length) run.push({ x: coords.logicalToX(i - 1), y: coords.priceToY(pv.value, pane.scale, pane.bounds), color: pv.color ?? s.style.color });
      run.push({ x: coords.logicalToX(i), y: coords.priceToY(p.value, pane.scale, pane.bounds), color: p.color ?? s.style.color });
    }
    flush();
  }`

// Keep the version-specific scene projection here. App code receives only pixel
// geometry and the existing legend actions, never a private renderer instance.
const pickingMarker = '      case "opentrading.indicatorPicking":'
const pickingBridge = `${pickingMarker}
        return {
          selected: () => this.inputsUI.selectedId,
          select: (id) => id ? this.inputsUI.selectRow(id) : this.inputsUI.clearSelection(),
          menu: (id, x, y) => this.inputsUI.openRowMenu(id, x, y),
          blocked: (x, y) => Boolean(this.userDrawings?.cursorAt(x, y)),
          geometry: (onlyId) => {
            const out = [], r = this.coords.visibleLogicalRange();
            const models = [...this.scene.indicators.values()].sort((a, b) => this.scene.zOf(a.id) - this.scene.zOf(b.id));
            for (const model of models) {
              if (model.legend === false || onlyId && model.id !== onlyId) continue;
              const home = this.scene.panes.get(model.paneId ?? PRICE_PANE_ID);
              if (!home || home.collapsed || home.bounds.height <= 0) continue;
              const offset = this.scene.offsetOf(model.id);
              for (const series of model.series) {
                if (!("points" in series) || !seriesShownOn(series, "pane")) continue;
                const pane = series.overlay ? this.scene.panes.get(PRICE_PANE_ID) : home;
                if (!pane || pane.collapsed || pane.bounds.height <= 0) continue;
                const scale = series.overlay ? pane.scale : this.scene.scaleFor(model, pane);
                const i0 = Math.max(0, Math.floor(r.from) - offset - 1);
                const i1 = Math.min(series.points.length - 1, Math.ceil(r.to) - offset + 1);
                const points = [];
                for (let i = i0; i <= i1; i++) {
                  const p = series.points[i];
                  const y = p && p.value != null ? this.coords.priceToY(p.value, scale, pane.bounds) : NaN;
                  points.push(Number.isFinite(y) ? { x: this.coords.logicalToX(i + offset), y, color: p.color ?? series.style.color } : null);
                }
                out.push({ id: model.id, kind: series.kind, points, width: series.style.width,
                  top: pane.bounds.top, bottom: pane.bounds.top + pane.bounds.height, right: this.coords.width,
                  halfWidth: columnHalfWidth(this.coords.bodySpacing()),
                  base: this.coords.priceToY(series.style.base ?? 0, scale, pane.bounds) });
              }
              if (model.native?.type === "volume" && this.volumeActive && !this.volumeHidden && this.scene.volumeLayer) {
                const i0 = Math.max(0, Math.floor(r.from)), i1 = Math.min(this.bars.length - 1, Math.ceil(r.to));
                let max = 0;
                for (let i = i0; i <= i1; i++) max = Math.max(max, this.bars[i].volume ?? 0);
                if (max <= 0) continue;
                const data = this.scene.volumeLayer, bottom = home.bounds.top + home.bounds.height;
                const height = home.bounds.height * (home.kind === "price" ? data.heightFrac : VOLUME_PANE_FILL_FRAC);
                const points = [];
                for (let i = i0; i <= i1; i++) {
                  const b = this.bars[i];
                  points.push({ x: this.coords.logicalToX(i), y: bottom - (b.volume ?? 0) / max * height,
                    color: b.close >= b.open ? data.upColor : data.downColor });
                }
                out.push({ id: model.id, kind: "columns", points, width: 1, top: home.bounds.top,
                  bottom, right: this.coords.width, base: bottom, halfWidth: columnHalfWidth(this.coords.bodySpacing()) });
              }
            }
            return out;
          }
        };
      case "opentrading.measurementHover":
        return {
          at: (x, y) => {
            const controller = this.userDrawings;
            if (!controller || controller.activeTool || controller.measureMode || controller.eraserMode || controller.interaction.isPlacing() || controller.interaction.isDragging()) return null;
            const proj = this.drawingProjector();
            const paneId = proj.paneIdAtY(y);
            const drawing = topDrawingAt(controller.drawings.filter((d) => d.paneId === paneId), x, y, proj, 0);
            if (drawing?.type !== "datepricerange") return null;
            return { id: drawing.id, price: drawing.priceLabel(), period: drawing.timeLabel(proj) };
          }
        };
      case "opentrading.visibleCandleRange": {
        const range = this.coords.visibleLogicalRange();
        const first = this.bars[Math.max(0, Math.floor(range.from))];
        const last = this.bars[Math.min(this.bars.length - 1, Math.ceil(range.to))];
        return first && last ? { from: first.time, to: last.time } : null;
      }
      case "opentrading.viewport":
        return this.coords.barCount > 0 && this.coords.width > 0 ? {
          range: this.coords.visibleTimeRange(),
          rightOffset: this.coords.getViewport().rightOffset,
          setRightMargin: (bars) => this.applyViewport({ ...this.coords.getViewport(), rightOffset: bars })
        } : null;
      case "opentrading.priceScale": {
        const pane = this.scene.panes.get(PRICE_PANE_ID);
        return {
          range: pane?.manualScale ? { min: pane.manualScale.min, max: pane.manualScale.max } : null,
          onlyPrice: this.openTradingScalePriceOnly !== false,
          restore: (range) => {
            if (!pane) return;
            if (range) this.setManualScale(pane, { ...range, log: paneLogScale(this.scene, pane) });
            else {
              pane.manualScale = null;
              pane.initialized = false;
              this.scheduler?.invalidate(4 /* Full */);
            }
            this.axisScaleButtons?.reposition();
          }
        };
      }
      case "scalePriceOnly":
        return this.openTradingScalePriceOnly !== false;
      case "opentrading.paneScaleAtClient":
        return (clientY) => {
          const y = clientY - this.plot.getBoundingClientRect().top;
          return this.paneScaleInfos().find((p) => y >= p.top && y < p.top + p.height) ?? null;
        };
`

// All application entry points must use the same correction. Validate every
// target before writing so unexpected upstream bytes fail without partial edits.
const files = ['chunk-JSVCWYBF.js', 'index.cjs', 'widget.cjs', 'workspace.cjs']
const updates = []
const numberSliderBefore = '          else if (hr.kind === "color") body.append(this.colorRow(hr.label, hr.get(), (v) => hr.set(v)));'
const numberSliderAfter = numberSliderBefore + `
          else if (hr.kind === "number-slider") {
            const controls = document.createElement("div");
            controls.className = "cw-number-slider";
            const slider = document.createElement("input");
            slider.type = "range";
            slider.min = String(hr.min); slider.max = String(hr.max); slider.step = String(hr.step);
            slider.value = String(hr.get()); slider.setAttribute("aria-label", hr.label);
            const field = buildFieldControl({
              kind: "number", value: hr.get(), min: hr.min, max: hr.max, step: hr.step,
              fill: false, commit: "live", steppers: true,
              onChange: (v) => { hr.set(v); slider.value = String(hr.get()); }
            });
            const input = field.el.querySelector("input");
            input.setAttribute("aria-label", hr.label);
            // An empty/incomplete edit keeps the last applied value until blur.
            input.addEventListener("input", (event) => {
              if (input.value.trim() === "") event.stopImmediatePropagation();
            }, true);
            const sync = () => { field.setValue(hr.get()); slider.value = String(hr.get()); };
            input.addEventListener("blur", sync);
            input.addEventListener("change", sync);
            slider.addEventListener("input", () => { hr.set(Number(slider.value)); sync(); });
            controls.append(slider, field.el);
            body.append(this.rowWith(hr.label, controls));
          }`
for (const name of files) {
  const file = new URL('dist/' + name, root)
  const original = fs.readFileSync(file, 'utf8')
  let source = original
  for (const [before, after] of [
    [numberSliderBefore, numberSliderAfter],
    ['        if (this.factoryConfig) this.applyConfig(this.factoryResetDocument(this.factoryConfig));',
      '        if (this.factoryConfig) this.applyConfig(this.factoryResetDocument(this.factoryConfig));\n        for (const section of this.hostSettingsSections) for (const row of section.rows) if (row.kind === "number-slider") row.reset?.();'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela host settings: ${name}`)
    source = source.replace(before, after)
  }
  // Comparison symbols switch between the shared percent scale and their own
  // price scale in place. Preserve the SDK's defaults for all other moves.
  const moveBefore = '      return { paneId: "price", ownScale: !model.overlay };'
  const moveAfter = '      return { paneId: "price", ownScale: typeof target === "object" && typeof target.ownScale === "boolean" ? target.ownScale : !model.overlay };'
  if (!source.includes(moveAfter)) {
    if (!source.includes(moveBefore)) throw new Error(`Unexpected Vela pane scale routing: ${name}`)
    source = source.replace(moveBefore, moveAfter)
  }
  const candleStart = source.indexOf(candleSignature), candleEnd = source.indexOf('\nfunction aggregateCandleColumns', candleStart)
  if (candleStart < 0 || candleEnd < 0) throw new Error(`Unexpected Vela candle geometry: ${name}`)
  const geometry = source.slice(candleStart, candleEnd)
  if (geometry !== candleReplacement) {
    if (![candleExpected, candlePrevious].includes(crypto.createHash('sha256').update(geometry).digest('hex'))) throw new Error(`Unexpected upstream Vela candle bytes: ${name}`)
    source = source.slice(0, candleStart) + candleReplacement + source.slice(candleEnd)
  }
  // All four native price paths use the same physical-pixel detail thresholds.
  source = source.replaceAll('candleTier(spacing)', 'candleTier(spacing, coords.dpr)')
  if (!source.includes(crispWick)) {
    if (!source.includes(strokedWick)) throw new Error(`Unexpected Vela candle wick: ${name}`)
    source = source.replace(strokedWick, crispWick)
  }
  // On an inverted scale the high is below the low. Normalize screen bounds
  // before splitting wicks around the body in both Canvas and WebGL.
  for (const bar of ['b', 'bar']) {
    const before = `        const hY = snapY(coords.priceToY(${bar}.high, pane.scale, pane.bounds), coords.dpr);
        const lY = snapY(coords.priceToY(${bar}.low, pane.scale, pane.bounds), coords.dpr);`
    const normalized = `        const highY = snapY(coords.priceToY(${bar}.high, pane.scale, pane.bounds), coords.dpr);
        const lowY = snapY(coords.priceToY(${bar}.low, pane.scale, pane.bounds), coords.dpr);
        const hY = Math.min(highY, lowY);
        const lY = Math.max(highY, lowY);`
    const after = normalized.replace('Math.max(highY, lowY)', `${bar}.high === ${bar}.low ? hY + 1 / coords.dpr : Math.max(highY, lowY)`)
    if (source.includes(after)) continue
    const current = source.includes(normalized) ? normalized : before
    if (!source.includes(current)) throw new Error(`Unexpected Vela candle wick bounds: ${name}`)
    source = source.replace(current, after)
  }
  // A flat bar still represents a real time slot. Full candles already
  // have a one-device-pixel minimum body. Keep compressed bars visible too.
  for (const [before, after, count] of [
    ['if (!bar || bar.high <= bar.low) continue;', 'if (!bar || bar.high < bar.low) continue;', 2],
    ['if (!b || b.high <= b.low) continue;', 'if (!b || b.high < b.low) continue;', 3],
    ['b.rect(s.x - 0.5, hY, 1, yOf(s.lo) - hY, c);',
      'b.rect(s.x - 0.5, hY, 1, s.hi === s.lo ? 1 / coords.dpr : yOf(s.lo) - hY, c);', 1],
    ['ctx.lineTo(x, yOf(s.lo));', 'ctx.lineTo(x, yOf(s.lo) + (s.hi === s.lo ? 1 / coords.dpr : 0));', 1],
    ['b.rect(x - 0.5, hY, 1, lY - hY, c);\n      if (drawTicks)',
      'b.rect(x - 0.5, hY, 1, bar.high === bar.low ? 1 / coords.dpr : lY - hY, c);\n      if (drawTicks)', 1],
    ['ctx.lineTo(x, lY);\n      if (drawTicks)',
      'ctx.lineTo(x, b.high === b.low ? hY + 1 / coords.dpr : lY);\n      if (drawTicks)', 1],
  ]) {
    if (source.split(after).length === count + 1) continue
    if (source.split(before).length !== count + 1) throw new Error(`Unexpected Vela flat bar: ${name} ${before}`)
    source = source.replaceAll(before, after)
  }
  // Every Vela constructor registers its built-ins. Keep the app's extended
  // MA/EMA descriptors when another chart is created in the same session.
  const classicsBefore = '  for (const spec of classicSpecs) registerNativeIndicator(classicDescriptor(spec));'
  const classicsAfter = '  for (const spec of classicSpecs) if (!getNativeIndicator(spec.type)) registerNativeIndicator(classicDescriptor(spec));'
  if (!source.includes(classicsAfter)) {
    if (!source.includes(classicsBefore)) throw new Error(`Unexpected Vela classic indicator registration: ${name}`)
    source = source.replace(classicsBefore, classicsAfter)
  }
  const profileBefore = '  registerNativeIndicator(vpvrDescriptor);'
  const profileAfter = '  if (!getNativeIndicator("vpvr")) registerNativeIndicator(vpvrDescriptor);'
  if (!source.includes(profileAfter)) {
    if (!source.includes(profileBefore)) throw new Error(`Unexpected Vela volume-profile registration: ${name}`)
    source = source.replace(profileBefore, profileAfter)
  }
  // A frozen price window keeps its bounds, but must use the selected mapping.
  // Boolean feature writes (axis menu / shortcuts) and applyConfig otherwise leave
  // its old log flag behind. A linear window crossing zero needs positive bounds
  // from the existing autoscale path before it can be displayed logarithmically.
  const scaleLoopBefore = `    for (const pane of panes) {
      if (pane.manualScale) {
        pane.scaleTarget = pane.manualScale;
        pane.scale = { ...pane.manualScale };
        pane.initialized = true;
        continue;
      }
      const models = this.scene.indicatorsForPane(pane.id);
      const masterModels = models.filter((m) => m.ownScale !== true);`
  const scaleLoopAfter = `    for (const pane of panes) {
      const models = this.scene.indicatorsForPane(pane.id);
      const masterModels = models.filter((m) => m.ownScale !== true);
      pane.percentBaseline = pane.kind === "price" ? this.bars[i0]?.close ?? 0 : this.firstVisibleValue(masterModels, i0);
      const log = paneLogScale(this.scene, pane);
      const keepManual = !!pane.manualScale;
      if (pane.manualScale && (!log || pane.manualScale.min > 0)) {
        pane.manualScale.log = log;
        pane.scaleTarget = pane.manualScale;
        pane.scale = { ...pane.manualScale };
        pane.initialized = true;
        continue;
      }`
  if (!source.includes('      const priceOnly = pane === pricePane')) for (const [before, after] of [
    [scaleLoopBefore, scaleLoopAfter],
    ['      pane.scaleTarget = computePaneScale(masterModels, this.bars, includeCandles, i0, i1, dr, paneLogScale(this.scene, pane), (id) => this.scene.offsetOf(id));\n      pane.percentBaseline = pane.kind === "price" ? this.bars[i0]?.close ?? 0 : this.firstVisibleValue(masterModels, i0);',
      '      pane.scaleTarget = computePaneScale(masterModels, this.bars, includeCandles, i0, i1, dr, log, (id) => this.scene.offsetOf(id));'],
    ['      if (!animating || !pane.initialized) {\n        pane.scale = { ...pane.scaleTarget };',
      '      if (keepManual) pane.manualScale = { ...pane.scaleTarget };\n      if (!animating || !pane.initialized) {\n        pane.scale = { ...pane.scaleTarget };'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela price-scale mapping: ${name}`)
    source = source.replace(before, after)
  }
  // Fit the visible price series by default. Distant study levels/drawings must
  // not flatten candles; comparison symbols remain price series on their shared
  // scale, and independent indicator scales keep their own autoscale pass.
  for (const [before, after] of [
    ['"paneScales", "autoScale", "timezone"', '"paneScales", "autoScale", "scalePriceOnly", "timezone"'],
    ['      case "autoScale":\n        for (const pane of this.scene.panes.values()) {\n          pane.manualScale = value ? null : { ...pane.scale };\n        }\n        break;',
      `      case "scalePriceOnly":
        this.openTradingScalePriceOnly = Boolean(value);
        break;
      case "autoScale": {
        const scoped = value && typeof value === "object";
        const automatic = scoped ? Boolean(value.value) : Boolean(value);
        const panes = scoped ? [this.scene.panes.get(value.pane)] : this.scene.panes.values();
        for (const pane of panes) {
          if (!pane) continue;
          pane.manualScale = automatic ? null : { ...pane.scale };
          if (automatic) pane.initialized = false;
        }
        this.axisScaleButtons?.reposition();
        break;
      }`],
    ['      let dr = this.chrome.paneDrawingsRange(masterModels, this.scene, pane === pricePane, vr);',
      `      const priceOnly = pane === pricePane && this.openTradingScalePriceOnly !== false && !this.scene.candlesHidden;
      const scaleModels = priceOnly ? masterModels.filter((m) => m.native?.type === "opentrading-comparison") : masterModels;
      let dr = priceOnly ? null : this.chrome.paneDrawingsRange(masterModels, this.scene, pane === pricePane, vr);`],
    ['        const or = overlaySeriesRange(this.scene.indicators.values(), i0, i1, (id) => this.scene.offsetOf(id));',
      '        const overlays = priceOnly ? [...this.scene.indicators.values()].filter((m) => m.native?.type === "opentrading-comparison") : this.scene.indicators.values();\n        const or = overlaySeriesRange(overlays, i0, i1, (id) => this.scene.offsetOf(id));'],
    ['      pane.scaleTarget = computePaneScale(masterModels, this.bars, includeCandles, i0, i1, dr, log, (id) => this.scene.offsetOf(id));',
      '      pane.scaleTarget = computePaneScale(scaleModels, this.bars, includeCandles, i0, i1, dr, log, (id) => this.scene.offsetOf(id));'],
    ['      if (pane === pricePane && this.scene.tradeMarkers.visible && pane.bounds.height > 0) {',
      '      if (pane === pricePane && !priceOnly && this.scene.tradeMarkers.visible && pane.bounds.height > 0) {'],
    ['        pane.initialized = true;\n        continue;\n      }\n      const priceOnly =',
      '        pane.initialized = true;\n      } else {\n      const priceOnly ='],
    ['        pane.initialized = true;\n      }\n      for (const model of this.scene.ownScaleIndicatorsForPane(pane.id)) {',
      '        pane.initialized = true;\n      }\n      }\n      for (const model of this.scene.ownScaleIndicatorsForPane(pane.id)) {'],
    ['      invert: paneInvert(this.scene, p)\n    }));',
      '      invert: paneInvert(this.scene, p),\n      auto: p.manualScale == null\n    }));'],
    ['    pane.manualScale = pane.manualScale == null ? { ...pane.scale } : null;\n    this.scheduler?.invalidate(4 /* Full */);',
      '    pane.manualScale = pane.manualScale == null ? { ...pane.scale } : null;\n    if (!pane.manualScale) pane.initialized = false;\n    this.scheduler?.invalidate(4 /* Full */);'],
    ['  setHoverPane(paneId) {\n    if (this.hoverPaneId === paneId) return;',
      '  setHoverPane(paneId) {\n    paneId ??= PRICE_PANE_ID;\n    if (this.hoverPaneId === paneId) return;'],
    ['    this.plot.addEventListener("pointerleave", this.onPlotLeave);\n  }\n  button(label, title, onClick) {',
      '    this.plot.addEventListener("pointerleave", this.onPlotLeave);\n    this.setHoverPane(PRICE_PANE_ID);\n  }\n  button(label, title, onClick) {'],
    ['    this.autoBtn.classList.toggle("vela-axis-on", pane.auto);\n    this.logBtn.classList.toggle("vela-axis-on", pane.log);',
      '    this.autoBtn.classList.toggle("vela-axis-on", pane.auto);\n    this.autoBtn.setAttribute("aria-pressed", String(pane.auto));\n    this.logBtn.classList.toggle("vela-axis-on", pane.log);\n    this.logBtn.setAttribute("aria-pressed", String(pane.log));'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela autoscale path: ${name}`)
    source = source.replace(before, after)
  }
  // OpenTrading owns its live market previews. The SDK's cache is closed-only,
  // evicts inactive symbols, and never receives stream ticks; replay/Pine ranged
  // history continues through the SDK's existing closed-history cache.
  for (const [before, after] of [
    ['  async load(cfg) {\n    if (cfg.data && cfg.data.length > 0) return this.inner.load(cfg);',
      '  async load(cfg) {\n    if (cfg.symbol?.startsWith("opentrading:")) return this.inner.load(cfg);\n    if (cfg.data && cfg.data.length > 0) return this.inner.load(cfg);'],
    ['  async loadProgressive(cfg, onBatch, opts) {\n    if (cfg.data && cfg.data.length > 0) return this.inner.load(cfg);',
      '  async loadProgressive(cfg, onBatch, opts) {\n    if (cfg.symbol?.startsWith("opentrading:")) return this.inner.loadProgressive?.(cfg, onBatch, opts) ?? null;\n    if (cfg.data && cfg.data.length > 0) return this.inner.load(cfg);'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela primary market cache: ${name}`)
    source = source.replace(before, after)
  }
  const warmBefore = '    if (cached && lastCached && cached.length >= n - 1 && this.inner.loadRange) return this.load(cfg);'
  const warmAfter = '    if (cached && lastCached && cached.length >= n - 1 && this.inner.loadRange) {\n      // OpenTrading: paint known history before refreshing its live tail.\n      onBatch(cached.slice(-n));\n      return this.load(cfg);\n    }'
  if (!source.includes(warmAfter)) {
    if (!source.includes(warmBefore)) throw new Error(`Unexpected Vela warm-history path: ${name}`)
    source = source.replace(warmBefore, warmAfter)
  }
  const progressiveBefore = '      console.warn(`[vela] progressive fetch failed for ${ticker} ${cfg.timeframe ?? "60"} \\u2014 ${e instanceof Error ? e.message : String(e)}`);\n      return [];'
  const progressiveAfter = '      console.warn(`[vela] progressive fetch failed for ${ticker} ${cfg.timeframe ?? "60"} \\u2014 ${e instanceof Error ? e.message : String(e)}`);\n      // OpenTrading: retain the painted preview and report interrupted history.\n      throw e;'
  if (!source.includes(progressiveAfter)) {
    if (!source.includes(progressiveBefore)) throw new Error(`Unexpected Vela progressive error path: ${name}`)
    source = source.replace(progressiveBefore, progressiveAfter)
  }
  const rangeBefore = '    console.warn(`[vela] data fetch failed for ${ticker} ${tf} \\u2014 ${e instanceof Error ? e.message : String(e)}`);\n    return [];'
  const rangeAfter = '    console.warn(`[vela] data fetch failed for ${ticker} ${tf} \\u2014 ${e instanceof Error ? e.message : String(e)}`);\n    // OpenTrading: a failed request is not the beginning of market history.\n    throw e;'
  if (!source.includes(rangeAfter)) {
    if (!source.includes(rangeBefore)) throw new Error(`Unexpected Vela history error path: ${name}`)
    source = source.replace(rangeBefore, rangeAfter)
  }
  const retryBefore = '    const depthChanged = next.bars !== void 0 && next.bars !== m.bars;'
  const retryAfter = '    // OpenTrading: the same requested depth can resume an interrupted load.\n    const depthChanged = next.bars !== void 0 && (next.bars !== m.bars || this.historyCompleted && this.rawBars.length < next.bars);'
  if (!source.includes(retryAfter)) {
    if (!source.includes(retryBefore)) throw new Error(`Unexpected Vela history retry path: ${name}`)
    source = source.replace(retryBefore, retryAfter)
  }
  if (source.includes(pickingMarker)) {
    const start = source.indexOf(pickingMarker), end = source.indexOf('      case "logScale":', start)
    if (end < 0) throw new Error(`Unexpected Vela indicator bridge boundary: ${name}`)
    source = source.slice(0, start) + pickingBridge + source.slice(end)
  } else {
    const marker = '  readFeature(key) {\n    switch (key) {\n'
    if (!source.includes(marker)) throw new Error(`Unexpected Vela renderer feature bridge: ${name}`)
    source = source.replace(marker, marker + pickingBridge)
  }
  // Measurement appearance belongs to its saved style, just like a rectangle.
  // The app supplies the delayed hover readout instead of a permanent canvas label.
  for (const [before, after] of [
    ['    const color = d.isUp() ? BULLISH : BEARISH;', '    const color = d.style.lineColor || (d.isUp() ? BULLISH : BEARISH);'],
    ['    ctx.globalAlpha = 0.12 * ctx.globalAlpha;\n    ctx.fillStyle = color;\n    ctx.fillRect(x, y, w, h);', '    if (!d.style.fillColor) ctx.globalAlpha *= 0.12;\n    ctx.fillStyle = d.style.fillColor ?? color;\n    ctx.fillRect(x, y, w, h);'],
    ['    const lines = d.measureLabel(proj);', '    if (d.type === "datepricerange") return;\n    const lines = d.measureLabel(proj);'],
    ['swatch("Line color", BRUSH_ICON, (d) => d.style.lineColor', 'swatch(every((d) => d.type === "datepricerange") ? "Border color" : "Line color", BRUSH_ICON, (d) => d.style.lineColor'],
    ['swatch("Fill", BUCKET_ICON, (d) => effectiveFillColor', 'swatch(every((d) => d.type === "datepricerange") ? "Fill color" : "Fill", BUCKET_ICON, (d) => effectiveFillColor'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela measurement appearance: ${name}`)
    source = source.replace(before, after)
  }
  // Migrate the first help hook, which ran after the dialog had captured stale inputs.
  source = source.replace(
    '    const tabDefs = tabInputs(row.inputs);\n    const help = { id: row.id, tabs: [] };\n    host.dispatchEvent(new CustomEvent("opentrading:indicator-settings", { bubbles: true, detail: help }));\n    tabDefs.push(...help.tabs);',
    '    const tabDefs = tabInputs(row.inputs);\n    tabDefs.push(...help.tabs);',
  )
  source = source.replace(
    '    const help = { id: row.id, tabs: [], values: row.values, propValues: row.propValues };',
    '    const help = { id: row.id, tabs: [], values: row.values, propValues: row.propValues, commit: (key, value) => this.commit(row, { key }, value) };',
  )
  source = source.replace(
    '    const tabDefs = tabInputs(row.inputs);\n    tabDefs.push(...help.tabs);',
    '    const tabDefs = tabInputs(row.inputs);\n    if (help.inputBody && tabDefs[0]) tabDefs[0].body = help.inputBody;\n    tabDefs.push(...help.tabs);',
  )
  for (const [before, after] of [
    ['    this.openId = row.id;\n    this.snapshot = { ...row.values };', '    this.openId = row.id;\n    const help = { id: row.id, tabs: [], values: row.values, propValues: row.propValues, commit: (key, value) => this.commit(row, { key }, value) };\n    this.host.container.dispatchEvent(new CustomEvent("opentrading:indicator-settings", { bubbles: true, detail: help }));\n    row.values = { ...help.values };\n    row.propValues = { ...help.propValues };\n    this.snapshot = { ...row.values };'],
    ['    const tabDefs = tabInputs(row.inputs);', '    const tabDefs = tabInputs(row.inputs);\n    if (help.inputBody && tabDefs[0]) tabDefs[0].body = help.inputBody;\n    tabDefs.push(...help.tabs);'],
    ['      bodies.push(this.buildTabBody(def.inputs, row, gates));', '      bodies.push(def.body ?? this.buildTabBody(def.inputs, row, gates));'],
    ['      if (def.inputs.every((d) => d.when)) {', '      if (def.inputs.length > 0 && def.inputs.every((d) => d.when)) {'],
    ['    this.rowMenuId = id;\n    const items = [{', '    this.rowMenuId = id;\n    const items = [{ id: "settings", label: "Settings\u2026" }, {'],
    ['          if (itemId !== "values" || !this.rowMenuId) return;', '          if (itemId === "settings" && this.rowMenuId) { this.openDialog(this.rowMenuId); return; }\n          if (itemId !== "values" || !this.rowMenuId) return;'],
  ]) {
    const menuSource = source.replace(/    this.customCancel = help\.onCancel;\n    this.customReset = help\.onReset;\n(?:    this.customClose = help\.onClose;\n)?/, '')
    if (menuSource.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela indicator menu: ${name}: ${before.slice(0, 120)}`)
    source = source.replace(before, after)
  }
  // Keep the menu chevron at the outer edge instead of reserving a second
  // full button column. Migrate the earlier wide gutter as well as upstream.
  source = source.replace(
    'var TOOLBAR_WIDTH = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 88 : 68;',
    'var TOOLBAR_WIDTH = 44;',
  )
  source = source.replace('var TOOLBAR_WIDTH = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 56 : 44;', 'var TOOLBAR_WIDTH = 44;')
  source = source.replace('var TOOLBAR_WIDTH = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 56 : 52;', 'var TOOLBAR_WIDTH = 44;')
  for (const [before, after] of [
    ['var TOOLBAR_WIDTH = 44;', 'var TOOLBAR_WIDTH = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 56 : 44;'],
    ['var TOOLBAR_COLLAPSED_WIDTH = 16;', 'var TOOLBAR_COLLAPSED_WIDTH = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 44 : 32;'],
  ]) {
    if(source.includes(after))continue
    if(!source.includes(before))throw new Error(`Unexpected Vela toolbar sizing: ${name}`)
    source=source.replace(before,after)
  }
  for (const [startMarker, endMarker, hash, corrected] of [
    [signature, '\n  drawArea(', expected, replacement],
    [glSignature, '\n  emitArea(', glExpected, glReplacement],
  ]) {
    const start = source.indexOf(startMarker), end = source.indexOf(endMarker, start)
    if (start < 0 || end < 0 || source.indexOf(startMarker, start + 1) >= 0) throw new Error(`Unexpected Vela polyline method: ${name}`)
    const method = source.slice(start, end)
    if (method === corrected) continue
    const previous = corrected.replace('Math.max(0.5, s.style.width)', 'Math.max(1, s.style.width)')
    if (method !== previous && crypto.createHash('sha256').update(method).digest('hex') !== hash) throw new Error(`Unexpected upstream Vela polyline bytes: ${name}`)
    source = source.slice(0, start) + corrected + source.slice(end)
  }
  if (source !== original) updates.push({ file, source, name })
}
// Keep chart inversion and price alerts in the menu model so keyboard and
// pointer order agree. Reuse the native invert action and its checked state.
for (const name of ['chunk-EMB53WNQ.js', 'widget.cjs', 'workspace.cjs']) {
  const file = new URL('dist/' + name, root)
  const queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const before = `    const chart = this.chart;
    return [
      ...bodyItems({
        drawings: chart?.drawings.supported ? chart.drawings.all().length : 0,
        indicators: chart?.indicators().length ?? 0
      }),
      ...this.contributed("body")
    ];`
  const previous = `    const chart = this.chart;
    const contributed = this.contributed("body");
    const alerts = contributed.filter(item => item.id.startsWith("action:opentrading-price-alert-"));
    const remaining = contributed.filter(item => !alerts.includes(item));
    if (remaining.length) remaining[0].separatorBefore = true;
    const items = bodyItems({
      drawings: chart?.drawings.supported ? chart.drawings.all().length : 0,
      indicators: chart?.indicators().length ?? 0
    });
    items.splice(1, 0, ...alerts.map(item => ({ ...item, separatorBefore: false })));
    return [...items, ...remaining];`
  const after = previous.replace('    items.splice(1, 0, ...alerts',
    '    items.splice(1, 0, { id: "invert", label: "Invert chart", checked: this.flag("invertScale") }, ...alerts')
  const priorOrder = previous.replace('    items.splice(1, 0, ...alerts.map(item => ({ ...item, separatorBefore: false })));',
    `    items.splice(1, 0, ...alerts.map(item => ({ ...item, separatorBefore: false })),
      { id: "invert", label: "Invert chart", checked: this.flag("invertScale") });`)
  if (original.includes(after)) continue
  const target = [priorOrder, previous, before].find(value => original.includes(value))
  if (!target) throw new Error(`Unexpected Vela chart context menu: ${name}`)
  const source = original.replace(target, after)
  if (queued) queued.source = source
  else updates.push({ file, source, name })
}
// Price-axis actions address the pane under the pointer, never every pane or
// the active chart by proxy. Resetting the price scale leaves the time zoom put.
for (const name of ['chunk-EMB53WNQ.js', 'widget.cjs', 'workspace.cjs']) {
  const file = new URL('dist/' + name, root)
  const queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  let source = original
  for (const [before, after] of [
    ['function priceAxisItems(s) {\n  return [\n    { id: "auto", label: "Auto (fits data to screen)", checked: s.auto },',
      'function priceAxisItems(s) {\n  return [\n    { id: "reset-price-scale", label: "Reset price scale" },\n    { id: "auto", label: "Auto (fits data to screen)", checked: s.auto },\n    ...(s.priceOnly === void 0 ? [] : [{ id: "toggle:scalePriceOnly", label: "Scale price chart only", checked: s.priceOnly }]),'],
    ['  paneAt(e) {\n    const panes = this.chart?.renderer.get("paneScales");',
      '  paneAt(e) {\n    const atClient = this.chart?.renderer.get("opentrading.paneScaleAtClient");\n    if (typeof atClient === "function") return atClient(e.clientY);\n    const panes = this.chart?.renderer.get("paneScales");'],
    ['          auto: this.chart?.renderer.get("autoScale") !== false,',
      '          auto: pane?.auto ?? this.chart?.renderer.get("autoScale") !== false,\n          priceOnly: mainScale(pane) ? this.chart?.renderer.get("scalePriceOnly") : void 0,'],
    ['    } else if (id === "auto") {\n      chart.renderer.set("autoScale", chart.renderer.get("autoScale") === false);',
      '    } else if (id === "auto" || id === "reset-price-scale") {\n      const pane = this.lastPane;\n      chart.renderer.set("autoScale", { pane: pane?.id ?? "price", value: id === "reset-price-scale" || !(pane?.auto ?? chart.renderer.get("autoScale") !== false) });'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela price-axis menu: ${name}`)
    source = source.replace(before, after)
  }
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
const moveTypesFile = new URL('dist/options-D1AJKsn_.d.ts', root)
const moveTypes = fs.readFileSync(moveTypesFile, 'utf8')
const moveTypeBefore = "type MoveTarget = 'price' | {\n    pane: string;\n}"
const moveTypeAfter = "type MoveTarget = 'price' | {\n    pane: string;\n    /** Override the target pane's default scale attachment. */\n    ownScale?: boolean;\n}"
if (!moveTypes.includes(moveTypeAfter)) {
  if (!moveTypes.includes(moveTypeBefore)) throw new Error('Unexpected Vela MoveTarget declaration')
  updates.push({ file: moveTypesFile, source: moveTypes.replace(moveTypeBefore, moveTypeAfter), name: 'MoveTarget types' })
}
for (const name of ['chunk-BFA32GOU.js', 'chunk-EMB53WNQ.js', ...files]) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const source = patchChartFeedback(original, name)
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
for (const name of ['chunk-EMB53WNQ.js', 'widget.cjs', 'workspace.cjs']) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const source = patchWorkspaceNavigation(original, name)
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
for (const name of files) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const marker = '      case "opentrading.exportSeries":'
  if (original.includes(marker)) continue
  if (!original.includes(pickingMarker)) throw new Error(`Unexpected Vela data export bridge: ${name}`)
  const source = original.replace(pickingMarker, `${marker}
        return [...this.scene.indicators.values()].flatMap(model => model.series.flatMap(series => {
          const title = model.title + " / " + (series.title || series.id);
          if ("points" in series) return [{ id: model.id + ":" + series.id, title, points: series.points.map(p => ({ time: p.time, value: p.value })) }];
          if ("bars" in series) return ["open", "high", "low", "close"].map(field => ({ id: model.id + ":" + series.id + ":" + field, title: title + " / " + field, points: series.bars.map(p => ({ time: p.time, value: p[field] })) }));
          return [];
        }));
${pickingMarker}`)
  if (queued) queued.source = source
  else updates.push({ file, source, name })
}
// Drawing subclasses serialize only their declared tool props. Preserve the
// host's two link fields at the base boundary so edits survive undo, templates,
// market dictionaries and a fresh browser session without leaking into tool UI.
for (const name of ['chunk-BFA32GOU.js', 'index.cjs', 'widget.cjs', 'workspace.cjs']) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  let source = original
  for (const [before, after] of [
    ['    if (init.props) this.readProps(init.props);', '    if (init.props) this.applyProps(init.props);'],
    ['  applyProps(props) {\n    this.readProps(props);\n  }',
      '  applyProps(props) {\n    if (props && ("__opentradingSync" in props || "__opentradingRevision" in props)) this.openTradingIdentity = { ...this.openTradingIdentity, ...Object.fromEntries(Object.entries(props).filter(([key]) => key === "__opentradingSync" || key === "__opentradingRevision")) };\n    this.readProps(props);\n  }'],
    ['      props: this.writeProps()\n    };', '      props: this.openTradingIdentity ? { ...this.writeProps(), ...this.openTradingIdentity } : this.writeProps()\n    };'],
  ]) {
    if (source.includes(after)) continue
    if (!source.includes(before)) throw new Error(`Unexpected Vela drawing identity: ${name}`)
    source = source.replace(before, after)
  }
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
for (const name of ['chunk-BFA32GOU.js', ...files]) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const source = patchTickCharts(patchSecondIntervals(patchPriceCharts(original, name), name), name)
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
for(const name of ['chunk-EMB53WNQ.js']){
  const file=new URL('dist/'+name,root),queued=updates.find(update=>update.name===name),original=queued?.source??fs.readFileSync(file,'utf8'),source=patchTickCharts(original,name)
  if(source!==original){if(queued)queued.source=source;else updates.push({file,source,name})}
}
const priceTypesFile = new URL('dist/options-D1AJKsn_.d.ts', root)
const priceTypesQueued=updates.find(update=>update.file.href===priceTypesFile.href)
let priceTypes=priceTypesQueued?.source??fs.readFileSync(priceTypesFile,'utf8')
for(const [before,after] of [
  ['interface DrawingPoint {','interface DrawingPoint {\n    /** Stable identity on a price-based timeline; the time remains a real epoch value. */\n    barKey?: string;\n    barOffset?: number;\n    barBlend?: [DrawingPoint, DrawingPoint, number];'],
  ['xOf(time: number): number;','xOf(time: number, point?: DrawingPoint): number;'],
  ['barsBetween?(t1: number, t2: number): number;','barsBetween?(t1: number, t2: number, a?: DrawingPoint, b?: DrawingPoint): number;'],
  ['barsInRange?(from: number, to: number):','barsInRange?(from: number, to: number, a?: DrawingPoint, b?: DrawingPoint):'],
]){
  if(priceTypes.includes(after))continue
  if(!priceTypes.includes(before))throw new Error('Unexpected Vela keyed drawing types')
  priceTypes=priceTypes.replace(before,after)
}
if(priceTypesQueued)priceTypesQueued.source=priceTypes
else if(priceTypes!==fs.readFileSync(priceTypesFile,'utf8'))updates.push({file:priceTypesFile,source:priceTypes,name:'keyed drawing types'})
const pineRoot=new URL('../node_modules/@luxalgo/vela-pinets/',import.meta.url)
if(JSON.parse(fs.readFileSync(new URL('package.json',pineRoot),'utf8')).version!=='0.2.12')throw new Error('Revalidate Vela Pine price-chart integration before upgrading')
for(const name of ['index.js','index.cjs']){
  const file=new URL('dist/'+name,pineRoot),original=fs.readFileSync(file,'utf8'),source=patchPinePriceCharts(original,name)
  if(source!==original)updates.push({file,source,name:'vela-pinets/'+name})
}
for (const name of ['chunk-BKHSQ4YM.js', 'ui.cjs', 'index.cjs', 'widget.cjs', 'workspace.cjs']) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8'), source = patchPresetColors(original, name)
  if (source !== original) {
    if (queued) queued.source = source
    else updates.push({ file, source, name })
  }
}
// A warm-up can prepend indicator points without changing the chart's bars.
// Vela counts points before the first candle to find the signed offset. Count
// the incoming series, including when a backfill keeps the same first time.
const oldAnchorUpdate = `    if (patch.kind === "value" && patch.anchorTime !== void 0) {
      const next = patch.anchorTime ?? void 0;
      if (next !== model.anchorTime) {
        model.anchorTime = next;
        this.refreshAnchorOffset(model);
      }
    }
    applyPatch(model, patch);`
const alignedAnchorUpdate = `    applyPatch(model, patch);
    if (patch.kind === "value" && patch.anchorTime !== void 0) {
      const next = patch.anchorTime ?? void 0;
      if (next !== model.anchorTime || next != null && next < this.bars[0]?.time) {
        model.anchorTime = next;
        this.refreshAnchorOffset(model);
      }
    }`
for (const name of files) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  if (original.includes(alignedAnchorUpdate)) continue
  if (!original.includes(oldAnchorUpdate)) throw new Error(`Unexpected Vela indicator alignment: ${name}`)
  const source = original.replace(oldAnchorUpdate, alignedAnchorUpdate)
  if (queued) queued.source = source
  else updates.push({ file, source, name })
}
// Bounded native computations use the same model anchor as Pine. Carry it
// through the native-model bridge so indexes address the matching chart bars.
for (const name of files) {
  const file = new URL('dist/' + name, root), queued = updates.find(update => update.name === name)
  const original = queued?.source ?? fs.readFileSync(file, 'utf8')
  const before = '      ...out.paneAxis != null ? { paneAxis: out.paneAxis } : {},\n      series: out.series ?? [],'
  const after = '      ...out.paneAxis != null ? { paneAxis: out.paneAxis } : {},\n      ...out.anchorTime != null ? { anchorTime: out.anchorTime } : {},\n      series: out.series ?? [],'
  if (original.includes(after)) continue
  if (!original.includes(before)) throw new Error(`Unexpected Vela native history anchor: ${name}`)
  const source = original.replace(before, after)
  if (queued) queued.source = source
  else updates.push({ file, source, name })
}
const nativeOutputFile = new URL('dist/contributions-C7Wsm_S9.d.ts', root)
const nativeOutputTypes = fs.readFileSync(nativeOutputFile, 'utf8')
const nativeOutputBefore = 'interface NativeIndicatorOutput {'
const nativeOutputAfter = 'interface NativeIndicatorOutput {\n    /** First computed bar; aligns a bounded native window to the chart timeline. */\n    anchorTime?: number;'
if (!nativeOutputTypes.includes(nativeOutputAfter)) {
  if (!nativeOutputTypes.includes(nativeOutputBefore)) throw new Error('Unexpected Vela native output declaration')
  updates.push({ file: nativeOutputFile, source: nativeOutputTypes.replace(nativeOutputBefore, nativeOutputAfter), name: 'NativeIndicatorOutput types' })
}
for (const name of ['index.d.ts', 'index.d.cts']) {
  const file = new URL('dist/' + name, root), original = fs.readFileSync(file, 'utf8')
  const before = 'type HostSettingsRow = {'
  const after = `type HostSettingsRow = {
    kind: 'number-slider';
    label: string;
    id?: string;
    min: number;
    max: number;
    step: number;
    get: () => number;
    set: (value: number) => void;
    reset?: () => void;
} | {`
  if (original.includes(after)) continue
  if (!original.includes(before)) throw new Error(`Unexpected Vela host settings types: ${name}`)
  updates.push({ file, source: original.replace(before, after), name })
}
for (const { file, source, name } of updates) {
  // Later validated extensions can restore bytes normalized by an earlier
  // pass. Preserve the file timestamp when the final result is unchanged.
  if (fs.readFileSync(file, 'utf8') === source) continue
  fs.writeFileSync(file, source)
  console.log('Applied OpenTrading Vela corrections:', name)
}
