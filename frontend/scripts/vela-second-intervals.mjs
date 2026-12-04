// The shell already parses 3S; the pinned renderer still treats it as an hour.
// Apply the same duration and timestamp correction to every bundled entry.
export function patchSecondIntervals(source,name){
  if(!source.includes('function timeframeToMs(timeframe)'))return source
  source=source.replace('barIntervalMs < MIN ? ":" + pad2(d.getUTCSeconds())','barIntervalMs < MIN || barIntervalMs % MIN !== 0 ? ":" + pad2(d.getUTCSeconds())')
  for(const [before,after] of [
    ['const m = /^(\\d+)\\s*(m|h|d|w)?$/i.exec(tf);','const m = /^(\\d+)\\s*(s|m|h|d|w)?$/i.exec(tf);'],
    ['const mult = unit === "m" ? 6e4 :','const mult = unit === "s" ? 1e3 : unit === "m" ? 6e4 :'],
    ['return `${date} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;','return `${date} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}${barIntervalMs < MIN || barIntervalMs % MIN !== 0 ? ":" + pad2(d.getUTCSeconds()) : ""}`;'],
    ['if (h === 0 && m === 0) {','if (h === 0 && m === 0 && d.getUTCSeconds() === 0) {'],
    ['label = `${pad2(h)}:${pad2(m)}`;','label = `${pad2(h)}:${pad2(m)}${step < MIN ? ":" + pad2(d.getUTCSeconds()) : ""}`;'],
    ['time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`','time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`'],
    ['countdownText(last.time, coords.barInterval, Date.now())','countdownText(last.time, Number.isFinite(last.closeTime) ? last.closeTime - last.time : coords.barInterval, Date.now())'],
    ['const finest = AUTO_STEPS[AUTO_STEPS.length - 1];','const steps = /s$/i.test(this.deps.chartTimeframe()) ? [...AUTO_STEPS, "1S"] : AUTO_STEPS;\n    const finest = steps[steps.length - 1];'],
    ['for (const step of AUTO_STEPS) {','for (const step of steps) {'],
    ['constructor(host, theme, chartBarMs = () => 0) {','constructor(host, theme, chartBarMs = () => 0, chartSeconds = () => false) {'],
    ['this.chartBarMs = chartBarMs;','this.chartBarMs = chartBarMs;\n    this.chartSeconds = chartSeconds;'],
    ['this.popup = new DrawingSettingsPopup(overlayHost, deps.theme(), () => deps.chartBarMs());','this.popup = new DrawingSettingsPopup(overlayHost, deps.theme(), () => deps.chartBarMs(), () => /s$/i.test(this.workspaceTimeframe));'],
    ['const lower = MAGNIFIER_TIMEFRAME_OPTIONS.filter((o) => o.ms > 0 && o.ms < chartMs);','const options = this.chartSeconds() ? [MAGNIFIER_TIMEFRAME_OPTIONS[0], { value: "1S", label: "1s", ms: 1000 }, ...MAGNIFIER_TIMEFRAME_OPTIONS.slice(1)] : MAGNIFIER_TIMEFRAME_OPTIONS;\n    const lower = options.filter((o) => o.ms > 0 && o.ms < chartMs);'],
  ]){
    if(source.includes(after))continue
    if(before.startsWith('return `${date} ')&&source.includes('tickBased || barIntervalMs < MIN'))continue
    if(!source.includes(before))throw Error(`Unexpected Vela second interval path: ${name}: ${before}`)
    source=source.replace(before,after)
  }
  return source
}
