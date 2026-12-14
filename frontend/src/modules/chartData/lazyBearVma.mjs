// LazyBear's VMA, migrated to Pine v6 with defined startup and flat-market values.
// Keep this standalone source compatible with both TradingView and our Pine runtime.
export const LAZYBEAR_VMA_SOURCE = `//@version=6
// Original indicator by LazyBear: https://www.tradingview.com/v/6Ix0E5Yr/
// Migration: explicit recursive state, guarded divisions, price-seeded VMA.
indicator("Variable Moving Average [LazyBear]", shorttitle="VMA_LB", overlay=true)

src = input.source(close, "Source")
l = input.int(6, "VMA Length", minval=1)
std = input.bool(false, "Show Trend Direction")
bc = input.bool(false, "Color bars based on Trend")
lineColor = input.color(color.orange, "Line color")
k = 1.0 / l

pdm = math.max(nz(src - src[1]), 0.0)
mdm = math.max(nz(src[1] - src), 0.0)
var float pdmS = 0.0
var float mdmS = 0.0
pdmS := (1.0 - k) * nz(pdmS[1]) + k * pdm
mdmS := (1.0 - k) * nz(mdmS[1]) + k * mdm
s = pdmS + mdmS
pdi = s > 0.0 ? pdmS / s : 0.0
mdi = s > 0.0 ? mdmS / s : 0.0
var float pdiS = 0.0
var float mdiS = 0.0
pdiS := (1.0 - k) * nz(pdiS[1]) + k * pdi
mdiS := (1.0 - k) * nz(mdiS[1]) + k * mdi
d = math.abs(pdiS - mdiS)
s1 = pdiS + mdiS
var float iS = 0.0
iS := (1.0 - k) * nz(iS[1]) + k * (s1 > 0.0 ? d / s1 : 0.0)
// Use available history during startup instead of depending on runtime warmup.
lookback = math.min(l, bar_index + 1)
hhv = ta.highest(iS, lookback)
llv = ta.lowest(iS, lookback)
d1 = hhv - llv
// A one-bar average follows price; an unchanged strength range holds the VMA.
vI = l == 1 ? 1.0 : d1 > 0.0 ? (iS - llv) / d1 : 0.0
var float vma = na
previous = nz(vma[1], src)
weight = k * vI
vma := (1.0 - weight) * previous + weight * src
vmaC = vma > previous ? color.green : vma < previous ? color.red : color.blue

plot(vma, "VMA", color=std ? vmaC : lineColor, linewidth=3)
barcolor(bc ? vmaC : na)
alertcondition(ta.crossover(src, vma), "Crossed up", "{{ticker}} {{interval}}: Crossed up")
alertcondition(ta.crossunder(src, vma), "Crossed down", "{{ticker}} {{interval}}: Crossed down")
`
