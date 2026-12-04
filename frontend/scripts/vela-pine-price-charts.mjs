export function patchPinePriceCharts(input,name){
  let source=input
  const replace=(before,after)=>{
    if(source.includes(after))return
    if(!source.includes(before))throw new Error(`Unexpected Vela Pine price-chart integration: ${name}: ${before.slice(0,90)}`)
    source=source.replace(before,after)
  }
  replace('data: Array.isArray(p.data) ? dedupeByTime(p.data) : [],', `data: Array.isArray(p.data) ? root.__opentradingPriceChart ? p.data.map((point, index) => ({ ...point, __logical: index, __barKey: root.__opentradingPrimarySequence?.[index]?.key })) : dedupeByTime(p.data) : [],`)
  replace('const k = { openTime: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 };', 'const k = { ...b, openTime: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 };')
  replace('const ct = closer?.(b.time);', 'const ct = b.closeTime ?? closer?.(b.time);')
  replace('      xloc: "bar_time",\n      x: d.time + shift,', '      xloc: d.__logical == null ? "bar_time" : "bar_index",\n      x: d.__logical == null ? d.time + shift : d.__logical + (offset ?? 0),')
  replace('if (color) barColors.push({ time: d.time, color });', 'if (color) barColors.push({ time: d.time, color, key: d.__barKey });')
  replace('from: start, to: last + interval, color, ...overlay', 'from: start, to: last + interval, ...(d.__logical == null ? {} : { fromLogical: d.__logical - .5, toLogical: data[j].__logical + .5 }), color, ...overlay')
  replace('var MARKER_FNS = ["plotshape", "plotchar", "plotarrow"];','var MARKER_FNS = ["plotshape", "plotchar", "plotarrow", "bgcolor", "barcolor"];')
  if(!source.includes('function openTradingRequestSeries('))replace('async function secondaryKlines(',`async function openTradingRequestSeries(fetchSeries, market, symbol, timeframe, range) {
  if (!fetchSeries) throw new Error("No secondary market-data source");
  return toKlines(await fetchSeries(symbol, timeframe, range), timeframe, syminfoForSymbol(market, symbol));
}
async function secondaryKlines(`)
  replace('  const source = {\n    getMarketData:', '  const source = {\n    __opentradingSeries: (sym, tf, range) => openTradingRequestSeries(fetchSeries, market, sym, tf, range),\n    __opentradingChartSettings: () => market,\n    getMarketData:')
  replace('  return {\n    markDirty: () => {', '  return {\n    __opentradingSeries: (sym, tf, range) => openTradingRequestSeries(fetchSeries, getMarket(), sym, tf, range),\n    __opentradingChartSettings: getMarket,\n    markDirty: () => {')
  const pineConstructor=name.endsWith('.cjs')?'pinets.PineTS':'PineTS'
  replace(`  const pine = new ${pineConstructor}(source, chartTickerOf(market), market.timeframe, klines.length);
  await pine.ready();
  if (visibleRange) pine.setVisibleRange(visibleRange.left, visibleRange.right);
  const ctx = await pine.run(ind);`, `  const run = async (configure) => {
    const pine = new ${pineConstructor}(source, chartTickerOf(market), market.timeframe, klines.length);
    await pine.ready();
    if (visibleRange) pine.setVisibleRange(visibleRange.left, visibleRange.right);
    configure?.(pine);
    return { pine, ctx: await pine.run(ind) };
  };
  const ordered = globalThis[Symbol.for("opentrading.pine.orderedTicks")];
  const { pine, ctx } = ordered ? await ordered({ cacheKey: prepared, klines, source, timeframe: market.timeframe, visibleRange, inputs, props }, run) : await run();`)
  return source
}
