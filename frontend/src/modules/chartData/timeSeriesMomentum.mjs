// Same self-contained script in the built-in picker and Pine editor.
export const TIME_SERIES_MOMENTUM_SOURCE = String.raw`//@version=6
// OpenTrading · 连续交易的分钟行情。先用 90 天建立参考价，92 天后从空仓开始模拟。
// @opentrading-warmup-days 200
// 图表只决定绘制位置，时间均为北京时间。仅展示信号，不发送订单。
indicator("时间序列动量组合", shorttitle="动量 15/30/90", overlay=true, max_labels_count=500, max_lines_count=500)
normal = input.float(0.0, "常规开仓金额（计价币，0 只显示比例）", minval=0)
showSignals = input.bool(true, "标记开仓、平仓和止损")
showStop = input.bool(true, "显示固定止损线")
showPanel = input.bool(true, "显示动量和仓位")
showRefs = input.bool(true, "显示 15 / 30 / 90 天参考价")
showEMA = input.bool(true, "显示滚动 EMA60")

// 分钟成交和信号分开。未收盘的分钟只能执行已有指令或触及止损。
[minutes, opens, highs, lows, closes] = request.security_lower_tf(syminfo.tickerid, "1", [time, open, high, low, close], calc_bars_count=1000000)
float tick = syminfo.mintick
float alpha = 1.0 - math.pow(59.0 / 61.0, 1.0 / 240.0)
px(float v) =>
    str.tostring(v, format.mintick)
pct(float v) =>
    str.tostring(v * 100, "#.#") + "%"
sizing(float f) =>
    f < 1 ? pct(f) + " (−" + pct(1 - f) + ")" : "100% (0%)"
amount(float f, float price) =>
    string base = na(syminfo.basecurrency) or syminfo.basecurrency == "undefined" ? "" : " " + syminfo.basecurrency
    string quote = na(syminfo.currency) or syminfo.currency == "undefined" ? "" : " " + syminfo.currency
    "金额 " + str.tostring(normal * f, "#.##") + quote + "  ·  数量 " + str.tostring(normal * f / price, "#.########") + base
arrow(float price, float anchorPrice) =>
    price > anchorPrice ? "↑" : price < anchorPrice ? "↓" : "–"
stopPrice(float price, int side, float dist, float step) =>
    float v = (price - side * dist) / step
    (side > 0 ? math.floor(v) : math.ceil(v)) * step
riskLoss(float price, float barrier) =>
    math.abs(price - barrier) + (price + barrier) * 0.00045
// 按 3 ATR 的含费风险计算仓位，6% 是缩仓门槛，与实际 4.5% 止损上限独立。
allocation(float price, int side, float ref, float vol, float step) =>
    int raw = math.ceil(3 * vol / step)
    int cap = math.max(1, math.floor(0.06 * ref / step))
    float wide = stopPrice(price, side, raw * step, step)
    float capped = stopPrice(price, side, cap * step, step)
    raw <= cap ? 1.0 : math.min(1.0, riskLoss(price, capped) / riskLoss(price, wide))

// 分成两段，单个数组最多 64,800 个价格。同一个环形槽位恰好相隔 90 天。
var firstHalf = array.new_float()
var secondHalf = array.new_float()
var upper = array.new_float()
var lower = array.new_float()
var phases = array.new_float()
if barstate.isfirst
    for p = 0 to 239
        array.push(phases, 0.0)
var int seen = 0
var int prevTime = na
var float prev = na
var float ema = na
var float atr = na
var float fast = na
var float mid = na
var float slow = na
var int vote = 0
var int since = na
var int opposite = 0
var int sinceExit = na
var int ready = 0
var int leave = 0
var int blocked = 0
var int held = 0
var float entry = na
var float stop = na
var float fraction = na
var line protection = na
bool longIn = false
bool shortIn = false
bool longOut = false
bool shortOut = false
bool hitStop = false
string topMark = ""
string botMark = ""
string topHint = ""
string botHint = ""
color topColor = #FF9992
color botColor = #63E3CC
bool direct = timeframe.in_seconds() == 60
int count = direct ? 1 : array.size(minutes)
if count > 0
    for i = 0 to count - 1
        int t = direct ? time : array.get(minutes, i)
        float o = direct ? open : array.get(opens, i)
        float h = direct ? high : array.get(highs, i)
        float l = direct ? low : array.get(lows, i)
        float c = direct ? close : array.get(closes, i)
        // 分钟缺口不允许跨越计时或用错位价格补齐。重新预热前不产生新信号。
        if not na(prevTime) and t != prevTime + 60000
            seen := 0
            array.clear(firstHalf)
            array.clear(secondHalf)
            array.clear(upper)
            array.clear(lower)
            vote := 0
            opposite := 0
            ready := 0
            leave := 0
            blocked := 0
            held := 0
            stop := na
            ema := na
            atr := na
            fast := na
            mid := na
            slow := na
            protection := na

        // 只执行上一分钟已经确认的决定，普通平仓当分钟不反手。
        int side = held
        bool gapStop = side != 0 and side * (o - stop) <= 0
        bool normalExit = side != 0 and leave == -side and not gapStop
        if side == 0 and ready != 0 and blocked != ready and seen >= 132480
            side := ready
            held := side
            entry := o
            int raw = math.ceil(3 * atr / tick)
            int dist = math.min(raw, math.max(1, math.floor(0.045 * prev / tick)))
            stop := stopPrice(o, side, dist * tick, tick)
            fraction := allocation(o, side, prev, atr, tick)
            longIn := longIn or side == 1
            shortIn := shortIn or side == -1
            if showStop
                protection := line.new(time, stop, time + 1, stop, xloc=xloc.bar_time, color=#FA827B, style=line.style_dashed, width=2)
            if showSignals
                string kind = side == 1 ? "开多" : "开空"
                string tag = kind + "  " + (fraction < 1 ? sizing(fraction) : "100%")
                string hint = str.format_time(t, "MM/dd HH:mm", "Asia/Shanghai") + "  " + kind + " " + px(o) + "  |  止损 " + px(stop) + "  |  " + sizing(fraction) + (normal > 0 ? "  |  " + amount(fraction, o) : "")
                if side == 1
                    botMark := botMark + (botMark == "" ? "" : " · ") + tag
                    botHint := botHint + hint + "\n"
                    botColor := #63E3CC
                else
                    topMark := topMark + (topMark == "" ? "" : " · ") + tag
                    topHint := topHint + hint + "\n"
                    topColor := #FF9992
        bool stopped = side != 0 and not normalExit and (gapStop or (side == 1 ? l <= stop : h >= stop))
        if normalExit or stopped
            if stopped
                blocked := side
                hitStop := true
            longOut := longOut or (side == 1 and normalExit)
            shortOut := shortOut or (side == -1 and normalExit)
            if showStop and not na(protection)
                line.set_x2(protection, time == line.get_x1(protection) ? time_close : time)
            if showSignals
                string event = stopped ? (side == 1 ? "多止损" : "空止损") : (side == 1 ? "平多" : "平空")
                float fillPrice = normalExit or gapStop ? o : stop
                string detail = str.format_time(t, "MM/dd HH:mm", "Asia/Shanghai") + "  " + event + " " + px(fillPrice) + "\n"
                if side == 1
                    topMark := topMark + (topMark == "" ? "" : " · ") + event
                    topHint := topHint + detail
                    topColor := stopped ? #FA827B : #CFE5FF
                else
                    botMark := botMark + (botMark == "" ? "" : " · ") + event
                    botHint := botHint + detail
                    botColor := stopped ? #FA827B : #CFE5FF
            held := 0
            stop := na
            protection := na

        if barstate.isconfirmed or i < count - 1 or t + 60000 <= timenow
            // 按 240 个结束分钟分别维护滚动四小时 ATR20。
            int index = seen % 129600
            int phase = seen % 240
            int anchor = (index + 129600 - 240) % 129600
            float old = na
            if seen >= 240
                if anchor < 64800
                    old := array.get(firstHalf, anchor)
                else
                    old := array.get(secondHalf, anchor - 64800)
            if seen < 240
                array.push(upper, h)
                array.push(lower, l)
            else
                array.set(upper, phase, h)
                array.set(lower, phase, l)
            if seen >= 239
                float high4 = array.max(upper)
                float low4 = array.min(lower)
                float tr = seen < 479 ? high4 - low4 : math.max(high4, old) - math.min(low4, old)
                float prior = array.get(phases, phase)
                atr := seen < 479 ? tr : seen < 4799 ? prior + tr : seen < 5039 ? (prior + tr) / 20 : prior + (tr - prior) / 20
                array.set(phases, phase, atr)
            ema := na(ema) ? c : ema + alpha * (c - ema)
            int fIndex = (index + 108000) % 129600
            int mIndex = (index + 86400) % 129600
            if seen >= 21600
                if fIndex < 64800
                    fast := array.get(firstHalf, fIndex)
                else
                    fast := array.get(secondHalf, fIndex - 64800)
            if seen >= 43200
                if mIndex < 64800
                    mid := array.get(firstHalf, mIndex)
                else
                    mid := array.get(secondHalf, mIndex - 64800)
            if seen >= 129600
                if index < 64800
                    slow := array.get(firstHalf, index)
                else
                    slow := array.get(secondHalf, index - 64800)
            if seen < 129600
                if index < 64800
                    array.push(firstHalf, c)
                else
                    array.push(secondHalf, c)
            else if index < 64800
                array.set(firstHalf, index, c)
            else
                array.set(secondHalf, index - 64800, c)
            if not na(slow)
                int s = c > mid ? 1 : c < mid ? -1 : 0
                int v = s * (c - fast) > 0 or s * (c - slow) > 0 ? s : 0
                int out = s * (c - ema) > 0 ? s : 0
                if v != vote
                    since := t
                    vote := v
                if out != opposite
                    sinceExit := t
                    opposite := out
                if blocked != vote
                    blocked := 0
                ready := vote != 0 and t - since >= 14400000 ? vote : 0
                leave := opposite != 0 and t - sinceExit >= 10800000 ? opposite : 0
            seen += 1
            prev := c
            prevTime := t

plot(showRefs ? fast : na, "15 天前", color=#C7B0FB, linewidth=1)
plot(showRefs ? mid : na, "30 天前", color=#88B9FF, linewidth=2, linestyle=plot.linestyle_dashed)
plot(showRefs ? slow : na, "90 天前", color=#8CA4B9, linewidth=1, linestyle=plot.linestyle_dotted)
plot(showEMA ? ema : na, "EMA60 · 4H", color=#F3C671, linewidth=2)
if topMark != ""
    label.new(time, high, topMark, xloc=xloc.bar_time, yloc=yloc.abovebar, style=label.style_label_down, color=#192934, textcolor=topColor, size=size.small, tooltip=topHint)
if botMark != ""
    label.new(time, low, botMark, xloc=xloc.bar_time, yloc=yloc.belowbar, style=label.style_label_up, color=#192934, textcolor=botColor, size=size.small, tooltip=botHint)
if showStop and held != 0 and not na(protection)
    line.set_x2(protection, time_close)
var panel = table.new(position.top_right, 1, 4, border_width=0)
if barstate.islast and showPanel
    string bias = vote == 1 ? "动量偏多" : vote == -1 ? "动量偏空" : "动量中性"
    string status = held == 1 ? "持多" : held == -1 ? "持空" : "空仓"
    string timer = ""
    if held != 0 and opposite == -held
        timer := leave == -held ? " · 待平仓" : " · 退出 " + str.tostring(int((prevTime - sinceExit) / 60000)) + "/180 分"
    if held == 0 and vote != 0
        timer := vote == blocked ? " · 等新信号" : ready != 0 ? " · 待开仓" : " · 入场 " + str.tostring(int((prevTime - since) / 60000)) + "/240 分"
    string votes = "15" + arrow(prev, fast) + "  30" + arrow(prev, mid) + "  90" + arrow(prev, slow)
    string caption = seen < 132480 ? "分钟预热 " + str.tostring(int(seen / 1440)) + "/92 天" : bias + "  " + votes + "  ·  " + status + timer
    color ink = seen < 132480 or vote == 0 ? #CFE5FF : vote == 1 ? #63E3CC : #FF9992
    table.cell(panel, 0, 0, caption, text_color=ink, bgcolor=#162733, text_size=size.small)
    table.clear(panel, 0, 1, 0, 3)
    if held != 0
        table.cell(panel, 0, 1, "仓位 " + sizing(fraction), text_color=#F0F5FA, bgcolor=#162733, text_size=size.small)
        table.cell(panel, 0, 2, "止损 " + px(stop), text_color=#FA827B, bgcolor=#162733, text_size=size.small)
        if normal > 0
            table.cell(panel, 0, 3, amount(fraction, entry), text_color=#CFE5FF, bgcolor=#162733, text_size=size.small)
    else if seen >= 132480 and vote != 0 and vote != blocked and not na(atr)
        float estimate = allocation(prev, vote, prev, atr, tick)
        table.cell(panel, 0, 1, "预估仓位 " + sizing(estimate), text_color=#CFE5FF, bgcolor=#162733, text_size=size.small)
        if normal > 0
            table.cell(panel, 0, 2, amount(estimate, prev), text_color=#CFE5FF, bgcolor=#162733, text_size=size.small)
alertcondition(longIn, "开多", "{{ticker}} 动量开多")
alertcondition(shortIn, "开空", "{{ticker}} 动量开空")
alertcondition(longOut, "平多", "{{ticker}} 动量平多")
alertcondition(shortOut, "平空", "{{ticker}} 动量平空")
alertcondition(hitStop, "止损", "{{ticker}} 触及初始止损")
`
