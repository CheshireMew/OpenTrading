// Small, validated renderer seams. Models and data loading remain in app source.
export function patchChartFeedback(source, name) {
  const replace = (before, after) => {
    if (source.includes(after)) return
    if (!source.includes(before)) throw new Error(`Unexpected Vela feedback integration: ${name}: ${before.slice(0, 75)}`)
    source = source.replace(before, after)
  }
  if (source.includes('function inputDeltas(schema, values) {')) replace(
    'function inputDeltas(schema, values) {\n  const out = {};',
    'function inputDeltas(schema, values) {\n  const out = {};\n  if (typeof values.__opentrading_visibility === "string") out.__opentrading_visibility = values.__opentrading_visibility;',
  )
  if (source.includes('  applyNativeLedgerEntry(handle, entry) {')) replace(
    '    if (handle.visible !== visible) handle.setVisible(visible);\n  }\n  addNative(type)',
    '    if (handle.visible !== visible) handle.setVisible(visible);\n    const scope = typeof wanted?.__opentrading_visibility === "string" ? wanted.__opentrading_visibility :\n      typeof handle.inputValues().__opentrading_visibility === "string" ? JSON.stringify({ periods: null, visible }) : void 0;\n    if (scope !== void 0 && handle.inputValues().__opentrading_visibility !== scope) handle.setInput("__opentrading_visibility", scope);\n  }\n  addNative(type)',
  )
  // Renderer edit intents carry complete documents. An absent text block in a
  // restored snapshot means clear it; the store's public partial-update API
  // deliberately treats undefined as "leave unchanged".
  if (source.includes('this.store.update(i.doc.id,')) replace('this.store.update(i.doc.id, i.doc)', 'this.store.update(i.doc.id, { ...i.doc, text: i.doc.text ?? null })')
  if (source.includes('this.store.update(doc.id,')) replace('this.store.update(doc.id, doc)', 'this.store.update(doc.id, { ...doc, text: doc.text ?? null })')
  if (source.includes('  onIntent(i) {')) {
    // Use the same preferences for the placement preview, gesture and API.
    // Loading a document and resetting a drawing still use the original factory.
    replace('type ? this.lastStyle.get(type) : void 0', 'type ? this.styleForTool(type) : void 0')
    replace('    const last = this.lastStyle.get(type);', '    const last = this.styleForTool(type);')
    replace('const last = this.lastStyle.get(i.doc.type);', 'const last = this.styleForTool(i.doc.type);')
    replace(`  captureStyle(id) {
    const d = this.store.get(id);
    if (d) this.lastStyle.set(d.type, { ...d.style });
  }`, `  styleForTool(type) {
    const style = this.lastStyle.get(type);
    const colors = getDrawingType(type)?.workspaceColors?.read();
    return colors ? { ...style, ...colors } : style;
  }
  captureStyle(id, before) {
    const d = this.store.get(id);
    if (!d || this.workspaceSettingsEdit?.id === id) return;
    this.lastStyle.set(d.type, { ...d.style });
    getDrawingType(d.type)?.workspaceColors?.save(d.style, before?.drawings.find(doc => doc.id === id)?.style);
  }`)
    replace('      this.captureStyle(id);', '      this.captureStyle(id, before);')
    replace('          this.captureStyle(i.doc.id);', '          this.captureStyle(i.doc.id, before);')
    source = source.replace('            this.history.record(before);\n          }\n        }\n        break;\n      }\n      case "arm":',
      '            this.history.record(before);\n            this.events.emit("drawing:edited", { id: i.id });\n          }\n        }\n        break;\n      }\n      case "arm":')
    source = source.replace('            this.history.record(before);\n            this.events.emit("drawing:edited", { id: i.id });',
      '            this.history.record(before);\n            this.captureStyle(i.id, before);\n            this.events.emit("drawing:edited", { id: i.id });')
    replace('  onIntent(i) {\n    switch (i.kind) {\n      case "arm":', `  onIntent(i) {
    switch (i.kind) {
      case "settings-edit": {
        if (i.phase === "begin") {
          const drawing = this.store.get(i.id);
          this.workspaceSettingsEdit = drawing ? { id: i.id, before: clonePlain(drawing.serialize()) } : null;
        } else if (this.workspaceSettingsEdit?.id === i.id) {
          const transaction = this.workspaceSettingsEdit;
          this.workspaceSettingsEdit = null;
          const drawing = this.store.get(i.id);
          if (i.commit && drawing && drawing.createdAt === transaction.before.createdAt && JSON.stringify(drawing.serialize()) !== JSON.stringify(transaction.before)) {
            const before = this.store.serialize();
            before.drawings = before.drawings.map(doc => doc.id === i.id ? transaction.before : doc);
            this.history.record(before);
            this.captureStyle(i.id, before);
            this.events.emit("drawing:edited", { id: i.id });
          }
        }
        break;
      }
      case "arm":`)
    source = source.replace('if (this.workspaceSettingsEdit?.id !== i.doc.id) this.history.record(before);', 'this.history.record(before);')
    replace('if (this.store.update(i.doc.id, { ...i.doc, text: i.doc.text ?? null })) {\n          this.history.record(before);',
      'if (this.store.update(i.doc.id, { ...i.doc, text: i.doc.text ?? null })) {\n          if (this.workspaceSettingsEdit?.id !== i.doc.id || this.workspaceSettingsEdit.before.createdAt !== i.doc.createdAt) this.history.record(before);')
    replace('this.events.emit("drawing:edited", { id: i.doc.id });',
      'this.events.emit("drawing:edited", { id: i.doc.id, settingsPreview: this.workspaceSettingsEdit?.id === i.doc.id && this.workspaceSettingsEdit.before.createdAt === i.doc.createdAt });')
  }
  if (source.includes('this.pushDrawingStep()')) replace('chart.on("drawing:edited", () => this.pushDrawingStep()),',
    'chart.on("drawing:edited", event => { if (!event.settingsPreview) this.pushDrawingStep(); }),')
  if (!source.includes('  paintOne(ctx, d, proj, theme) {')) return source
  // Keep both color pickers adjacent in the shared drawing toolbar, including tab order.
  const stroke = source.match(/^    if \(paths\.has\("style\.lineColor"\)\) bar\.appendChild\(swatch\(.*$/m)?.[0]
  const fill = source.match(/^    if \(paths\.has\("style\.fillColor"\)\) bar\.appendChild\(swatch\(.*$/m)?.[0]
  if (!stroke || !fill) throw new Error(`Unexpected Vela drawing color controls: ${name}`)
  source = source.replace(fill + '\n', '').replace(stroke, stroke + '\n' + fill)
  // The inline editor replaces its canvas text in both the top drawing layer
  // and slices composited under the series. Refresh cached slices on entry/exit.
  replace('    this.painter.paintAll(sctx, drawings, proj, theme, EMPTY_TARGETS);',
    '    this.painter.paintAll(sctx, drawings, proj, theme, { mutedLabel: this.textEditor?.id ?? null });')
  replace('    this.textEditor = { el: ta, id, initial, stored: initial };\n    ta.focus();',
    '    this.textEditor = { el: ta, id, initial, stored: initial };\n    this.invalidateSlices();\n    this.render();\n    ta.focus();')
  replace('    this.textEditor = null;\n    ed.el.remove();\n    this.render();',
    '    this.textEditor = null;\n    ed.el.remove();\n    this.invalidateSlices();\n    this.render();')
  replace(
    '    if (tools.length > 0) out.push({ id: g.id, label: g.label, tools });',
    '    const sections = g.sections?.map(section => ({ label: section.label, tools: section.tools.map(toolFor).filter(t => t != null) })).filter(section => section.tools.length > 0);\n    if (tools.length > 0) out.push({ id: g.id, label: g.label, tools, ...sections?.length ? { sections } : {} });',
  )
  replace('    this.root.appendChild(this.eraserBtn);', '    this.eraserBtn.classList.add("vela-dtb-eraser");\n    this.root.appendChild(this.eraserBtn);')
  replace('    this.root.appendChild(this.stayBtn);', '    this.stayBtn.classList.add("vela-dtb-stay");\n    this.root.appendChild(this.stayBtn);')
  source = source.replace('    if (this.def.groups.length > 0) this.root.appendChild(this.divider());\n', '')
  replace('    this.root.appendChild(this.makeMagnetCell());', '    this.root.appendChild(this.divider());\n    this.root.appendChild(this.makeMagnetCell());')
  replace('width:24px;height:1px;margin:2px auto;flex:none;background:${this.borderColor};', 'width:36px;height:1px;margin:5.5px auto;flex:none;background:${this.borderColor};')
  replace('flex-direction:column;gap:4px;padding:6px 0;box-sizing:border-box;background:${t.background};border-right:1px solid ${this.borderColor}', 'flex-direction:column;gap:0;padding:8px 0;box-sizing:border-box;background:${t.background};border-right:1px solid ${this.borderColor}')
  replace('border-right:1px solid ${this.borderColor};color:var(--vela-fg-muted);pointer-events:auto;', 'border-right:1px solid ${this.borderColor};color:var(--vela-fg);pointer-events:auto;')
  for (const [before, after] of [
    ['.vela-dtb-hit{width:22px;height:22px;', '.vela-dtb-hit{width:34px;height:34px;'],
    ['.vela-dtb-hit--arrow{width:11px;height:22px;', '.vela-dtb-hit--arrow{width:11px;height:34px;'],
    ['.vela-dtb-btn{position:relative;width:100%;height:30px;', '.vela-dtb-btn{position:relative;width:100%;height:38px;'],
    ['.vela-dtb-cell{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:30px;', '.vela-dtb-cell{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:38px;'],
    ['.vela-dtb-icon{flex:none;width:26px;height:30px;', '.vela-dtb-icon{flex:none;width:36px;height:38px;'],
    ['function hitHtml(svg, iconSize = 18) {', 'function hitHtml(svg, iconSize = 28) {'],
  ]) replace(before, after)
  const previousDisplay = `  setWorkspaceDisplay(value) {
    this.workspaceDisplay = { hidden: value.hidden === true, locked: value.locked === true };
    this.clearSelection();
    this.popup.close();
    this.syncDrawings(this.workspaceSourceDocs ?? []);
    this.deps.requestDataPaint();
  }
  syncDrawings(docs) {
    this.workspaceSourceDocs = docs;
    this.drawings = docs.map(d => deserializeDrawing({ ...d, visible: d.visible && !this.workspaceDisplay?.hidden, locked: d.locked || this.workspaceDisplay?.locked === true })).filter(d => d != null);`
  const originalDisplay = '  syncDrawings(docs) {\n    this.drawings = docs.map((d) => deserializeDrawing(d)).filter((d) => d != null);'
  source = source.replace(previousDisplay, originalDisplay)
  replace(originalDisplay, `  setWorkspaceDisplay(value) {
    if (typeof value.timeframe === "string") {
      if (this.workspaceTimeframe === value.timeframe) return;
      this.workspaceTimeframe = value.timeframe;
    } else this.workspaceDisplay = { hidden: value.hidden === true, locked: value.locked === true };
    this.clearSelection();
    this.popup.close();
    this.syncDrawings(this.workspaceSourceDocs ?? []);
    this.deps.requestDataPaint();
  }
  syncDrawings(docs) {
    this.workspaceSourceDocs = docs;
    this.drawings = docs.map(doc => {
      const drawing = deserializeDrawing({ ...doc, visible: doc.visible && !this.workspaceDisplay?.hidden, locked: doc.locked || this.workspaceDisplay?.locked === true });
      if (drawing && this.workspaceTimeframe && drawing.workspaceVisibleOn?.(this.workspaceTimeframe) === false) drawing.visible = false;
      return drawing;
    }).filter(d => d != null);`)
  const previousEmit = `  emit(i) {
    if ((i.kind === "edit" || i.kind === "edit-many") && this.workspaceDisplay) {
      const restoreDisplay = doc => {
        const original = this.workspaceSourceDocs?.find(source => source.id === doc.id);
        return original ? { ...doc, ...(this.workspaceDisplay.hidden ? { visible: original.visible } : {}), ...(this.workspaceDisplay.locked ? { locked: original.locked } : {}) } : doc;
      };
      i = i.kind === "edit" ? { ...i, doc: restoreDisplay(i.doc) } : { ...i, docs: i.docs.map(restoreDisplay) };
    }
    if (i.kind === "create") {`
  const originalEmit = '  emit(i) {\n    if (i.kind === "create") {'
  source = source.replace(previousEmit, originalEmit)
  replace(originalEmit, `  emit(i) {
    if ((i.kind === "edit" || i.kind === "edit-many") && (this.workspaceDisplay || this.workspaceTimeframe)) {
      const restoreDisplay = doc => {
        const original = this.workspaceSourceDocs?.find(source => source.id === doc.id);
        const scoped = original && this.workspaceTimeframe && deserializeDrawing(original)?.workspaceVisibleOn?.(this.workspaceTimeframe) === false;
        return original ? { ...doc, ...(this.workspaceDisplay?.hidden || scoped ? { visible: original.visible } : {}), ...(this.workspaceDisplay?.locked ? { locked: original.locked } : {}) } : doc;
      };
      i = i.kind === "edit" ? { ...i, doc: restoreDisplay(i.doc) } : { ...i, docs: i.docs.map(restoreDisplay) };
    }
    if (i.kind === "create") {`)
  const settingsEditBridge = '          settingsEdit: (id, phase, commit) => layer.emit({ kind: "settings-edit", id, phase, commit }),\n'
  source = source.replace(settingsEditBridge, '')
  replace('      case "opentrading.priceScale": {', `      case "opentrading.drawingDisplay": {
        const layer = this.userDrawings;
        if (!layer) return null;
        return {
          get hidden() { return layer.workspaceDisplay?.hidden === true; },
          get locked() { return layer.workspaceDisplay?.locked === true; },
          apply: value => layer.setWorkspaceDisplay(value),
          pointAt: (clientX, clientY) => {
            const rect = layer.canvas.getBoundingClientRect();
            const proj = this.drawingProjector();
            const x = clientX - rect.left, y = clientY - rect.top;
            const paneId = proj.paneIdAtY(y);
            if (!paneId || x < 0 || x > proj.width) return null;
            return { ...proj.pxToPoint(x, y, paneId), paneId };
          }
        };
      }
      case "opentrading.priceScale": {`)
  source = source.replace('          apply: value => layer.setWorkspaceDisplay(value),', settingsEditBridge + '          apply: value => layer.setWorkspaceDisplay(value),')
  source = source.replace('    if (row.inputs.length === 0 && row.props.length === 0) return;\n    this.row = row;', '    this.row = row;')
  replace('    this.propSnapshot = { ...row.propValues };', '    this.propSnapshot = { ...row.propValues };\n    if (row.inputs.length === 0 && row.props.length === 0 && help.tabs.length === 0 && !help.inputBody) return;')
  source = source.replace(`  paintOne(ctx, d, proj, theme) {
    this.paintBuiltin(ctx, d, proj, theme);
    d.paintWorkspace?.(ctx, proj, theme);
  }
  paintBuiltin(ctx, d, proj, theme) {`, '  paintOne(ctx, d, proj, theme) {')
  replace('  paintOne(ctx, d, proj, theme) {', `  paintOne(ctx, d, proj, theme) {
    if (d.paintWorkspaceShape) {
      d.paintWorkspaceShape(ctx, proj, theme);
      this.paintLabel(ctx, d, proj, theme);
    } else this.paintBuiltin(ctx, d, proj, theme);
    d.paintWorkspace?.(ctx, proj, theme);
  }
  paintBuiltin(ctx, d, proj, theme) {`)
  replace('  paintFixedRangeVp(ctx, d, proj, theme) {\n    const L = d.layout(proj);\n    if (!L) return;', '  paintFixedRangeVp(ctx, d, proj, theme) {\n    const L = d.layout(proj);\n    if (!L) { d.paintWorkspaceEmpty?.(ctx, proj, theme); return; }')
  replace('    return createProjector(\n      this.coords,', '    const projector = createProjector(\n      this.coords,')
  if(!source.includes('projector.fixedProfiles = this.scene.nativeData.get("opentrading.fixed-profiles");'))replace('      this.userDrawings?.seriesGateway ? (tf, from, to) => this.userDrawings.seriesGateway.seriesInRange(tf, from, to) : void 0\n    );\n  }',
    '      this.userDrawings?.seriesGateway ? (tf, from, to) => this.userDrawings.seriesGateway.seriesInRange(tf, from, to) : void 0\n    );\n    projector.fixedProfiles = this.scene.nativeData.get("opentrading.fixed-profiles");\n    return projector;\n  }')
  // Keep app-owned settings in the dialog's Cancel/Reset transaction without
  // inserting undeclared inputs into an indicator's own parameter schema.
  replace('    row.propValues = { ...help.propValues };', '    row.propValues = { ...help.propValues };\n    this.customCancel = help.onCancel;\n    this.customReset = help.onReset;')
  replace('    const propSnap = this.propSnapshot;\n    if (row && propSnap)', '    this.customCancel?.();\n    const propSnap = this.propSnapshot;\n    if (row && propSnap)')
  replace('    const propSnap = this.propSnapshot;\n    for (const inp of row.inputs)', '    const propSnap = this.propSnapshot;\n    const customCancel = this.customCancel;\n    this.customReset?.();\n    for (const inp of row.inputs)')
  if (!source.includes('    this.open(row, true);\n    this.customCancel = customCancel;'))
    replace('    this.open(row);\n    if (snap) this.snapshot = snap;', '    this.open(row);\n    this.customCancel = customCancel;\n    if (snap) this.snapshot = snap;')
  // Tell the app whether live settings were accepted, cancelled or rebuilt by
  // Reset. Personal indicator preferences must never record a cancelled preview.
  replace('  open(row) {\n    this.close();\n    this.row = row;', '  open(row, rebuild = false) {\n    this.close(rebuild ? "rebuild" : "accept");\n    this.row = row;')
  replace('    this.customReset = help.onReset;', '    this.customReset = help.onReset;\n    this.customClose = help.onClose;')
  replace('  close() {\n    document.removeEventListener("keydown", this.onDialogKey);', '  close(outcome = "accept") {\n    const customClose = this.customClose;\n    this.customClose = null;\n    document.removeEventListener("keydown", this.onDialogKey);')
  replace('    ui?.destroy();\n  }\n  /** Restore every input and prop', '    ui?.destroy();\n    customClose?.(outcome);\n  }\n  /** Restore every input and prop')
  replace('    this.close();\n  }\n  /** The footer\'s reset button', '    this.close("cancel");\n  }\n  /** The footer\'s reset button')
  replace('    this.open(row);\n    this.customCancel = customCancel;', '    this.open(row, true);\n    this.customCancel = customCancel;')
  replace('    if (!record || !record.session && !record.native) return;\n    record.inputValues =', '    if (!record) return;\n    record.inputValues =')
  replace('if (declared.has(k)) out[k] = v;', 'if (declared.has(k) || k === "__opentrading_visibility") out[k] = v;')
  const previousMidlineControls = `    if (paths.has("midline.enabled")) {
      bar.appendChild(this.toggle("Midline", PRICE_DELTA_ICON, common(d => d.midline.enabled), v => actions.patch({ "midline.enabled": v })));
      if (drawings.some(d => d.midline?.enabled)) {
        bar.appendChild(swatch("Midline color", BRUSH_ICON, d => d.midline.color, "midline.color"));
        bar.appendChild(this.dropdown("Midline width", [1, 2, 3, 4], common(d => d.midline.width), w => lineIcon(w, "solid"), v => actions.patch({ "midline.width": v }), { label: v => String(v) + "px", labelInTrigger: true }));
        bar.appendChild(this.dropdown("Midline style", LINE_STYLE_OPTIONS.map(o => o.value), common(d => d.midline.lineStyle), s => lineIcon(2, s), v => actions.patch({ "midline.lineStyle": v }), { label: styleLabel2 }));
      }
    }
`
  source = source.replace(previousMidlineControls, '')
  const previousSettingsDelegate = `  open(drawing, actions, kind) {
    this.close();
    const request = new CustomEvent("opentrading:drawing-settings", {
      bubbles: true, cancelable: true,
      detail: { drawing, actions, kind, theme: this.theme, ui: null }
    });
    if (!this.host.dispatchEvent(request)) {
      this.ui = request.detail.ui;
      return;
    }`
  source = source.replace(previousSettingsDelegate, '  open(drawing, actions, kind) {\n    this.close();')
  source = source.replace(previousSettingsDelegate.replace('theme: this.theme, ui: null', 'theme: this.theme, ui: null, onClose: () => { this.ui = null; }'), '  open(drawing, actions, kind) {\n    this.close();')
  replace('  open(drawing, actions, kind) {\n    this.close();', previousSettingsDelegate.replace('detail: { drawing, actions, kind, theme: this.theme, ui: null }', `detail: {
        drawing, actions, kind, theme: this.theme, ui: null,
        onClose: () => { this.ui = null; },
        renderInputs: (host, inputActions) => {
          if (kind === "position" && drawing instanceof PositionTool) this.buildPosition(host, drawing, inputActions);
        }
      }`))
  replace(`    if (!multi && isFrvp) bar.appendChild(this.iconBtn("Settings", GEAR_ICON, () => this.settingsDialog.open(drawing, actions, "frvp")));
    if (!multi && isPosition) bar.appendChild(this.iconBtn("Position size", GEAR_ICON, () => this.settingsDialog.open(drawing, actions, "position")));
    if (!multi && editableLevels) bar.appendChild(this.iconBtn("Levels", GEAR_ICON, () => this.settingsDialog.open(drawing, actions, "levels")));`,
  `    if (!multi) bar.appendChild(this.iconBtn("Settings", GEAR_ICON, () => this.settingsDialog.open(drawing, actions, isFrvp ? "frvp" : isPosition ? "position" : editableLevels ? "levels" : "drawing")));`)
  if(source.includes('  computeScales() {'))replace(
    '      const includeCandles = pane.kind === "price"',
    '      if (pane === pricePane) {\n        const contribution = this.scene.nativeData.get("opentrading.profile-autoscale");\n        const range = typeof contribution === "function" ? contribution(vr, priceOnly) : null;\n        if (range && Number.isFinite(range.min) && Number.isFinite(range.max) && range.max >= range.min)\n          dr = dr ? { min: Math.min(dr.min, range.min), max: Math.max(dr.max, range.max) } : range;\n      }\n      const includeCandles = pane.kind === "price"',
  )
  return source
}
