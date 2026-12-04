// TradingView risk rules run at broker events, independently of script alerts.
// https://www.tradingview.com/pine-script-docs/concepts/strategies/#risk-management
const managed = new Set(['max_cons_loss_days', 'max_drawdown', 'max_intraday_filled_orders', 'max_intraday_loss'])
const epsilon = value => Math.max(1e-9, Math.abs(value) * 1e-12)

export function createPineRisk(context) {
  let closePosition, slippage, formatter, clockFormatter, busy = false
  const ledger = () => {
    context.taState ??= {}
    return context.taState['opentrading:strategy-risk'] ??= {
      rules: {}, session: null, fills: 0, streak: 0, activeDay: false,
      dayBase: context.strategy.initial_capital, dayPeak: context.strategy.initial_capital,
      peak: context.strategy.initial_capital, lastEquity: context.strategy.initial_capital,
      permanent: false, sessionHalt: false,
    }
  }
  const active = () => !!context.strategy && Object.keys(context.strategy.risk_rules).some(key => managed.has(key))
  const time = () => Number(context.get(context.data.openTime, 0))
  function sessionKey() {
    if (Number(context.pine.timeframe.in_seconds()) >= 86400) return 'bar:' + context.idx
    formatter ??= new Intl.DateTimeFormat('en-CA', { timeZone: context.pine.syminfo.timezone || 'Etc/UTC', year: 'numeric', month: '2-digit', day: '2-digit' })
    const sessionTime=context.__opentradingRiskSessionTime??time()
    const day=formatter.format(sessionTime),session=context.pine.syminfo.type==='futures'&&/^(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(context.pine.syminfo.session??'')
    if(session&&Number(session[1])*60+Number(session[2])>Number(session[3])*60+Number(session[4])){
      clockFormatter??=new Intl.DateTimeFormat('en-CA',{timeZone:context.pine.syminfo.timezone||'Etc/UTC',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
      const parts=Object.fromEntries(clockFormatter.formatToParts(sessionTime).map(part=>[part.type,part.value]))
      if(Number(parts.hour)*60+Number(parts.minute)>=Number(session[1])*60+Number(session[2])){
        const [year,month,date]=day.split('-').map(Number)
        return new Date(Date.UTC(year,month-1,date+1)).toISOString().slice(0,10)
      }
    }
    return day
  }
  function equityAt(price) {
    const state = context.strategy, point = context.__opentradingPointValue?.() ?? context.pine.syminfo.pointvalue ?? 1
    const entries = state._ledger_entries
    const open = entries?.length
      ? entries.reduce((sum, entry) => sum + (price - entry.entry_price) * entry.qty * Math.sign(state.position_size) * point, 0)
      : state.opentrades.reduce((sum, trade) => sum + (price - trade.entry_price) * trade.size * point, 0)
    return state.initial_capital + state.netprofit + open
  }
  function observe(price) {
    const state = context.strategy, risk = ledger(), equity = equityAt(price), session = sessionKey()
    if (risk.session !== session) {
      if (risk.session !== null && risk.activeDay)
        risk.streak = risk.lastEquity < risk.dayBase - epsilon(risk.dayBase) ? risk.streak + 1 : 0
      risk.session = session
      risk.dayBase = risk.lastEquity
      risk.dayPeak = risk.lastEquity
      risk.fills = 0
      risk.activeDay = false
      risk.sessionHalt = false
    }
    risk.dayPeak = Math.max(risk.dayPeak, equity)
    risk.peak = Math.max(risk.peak, equity)
    risk.lastEquity = equity
    risk.activeDay ||= state.position_size !== 0
    state.equity = equity
    state.openprofit = equity - state.initial_capital - state.netprofit
    state.risk_halted = risk.permanent || risk.sessionHalt
    return risk
  }
  function stop(risk, method, rule, price, permanent) {
    const state = context.strategy
    risk.permanent ||= permanent
    risk.sessionHalt ||= !permanent
    state.risk_halted = true
    for (const order of state.pending_orders) if (order.status === 'pending') order.status = 'cancelled'
    if (!state.position_size || !closePosition) return
    const size = state.position_size, fillPrice = slippage(-Math.sign(size), price)
    const id = 'Risk: ' + method
    const order = { id, category: 'exit', type: 'market', direction: -Math.sign(size), qty: Math.abs(size),
      bar: context.idx, status: 'filled', fill_price: fillPrice, fill_bar: context.idx, fill_time: time(),
      comment: id, ...(rule.alert_message !== undefined ? { alert_message: rule.alert_message } : {}),
      _opentradingFillBarIndex: context.idx }
    closePosition(order.qty, fillPrice, order.fill_time, { exitId: id, exitComment: id })
    ;(state._opentradingRiskOrders ??= []).push(order)
    risk.lastEquity = equityAt(fillPrice)
    state.equity = risk.lastEquity
    state.openprofit = 0
  }
  function mark(price) {
    if (busy || !active() || !Number.isFinite(price)) return
    busy = true
    try {
      const risk = observe(price), state = context.strategy
      if (risk.permanent || risk.sessionHalt) {
        stop(risk, risk.reason, risk.lastRule ?? {}, price, risk.permanent)
        return
      }
      for (const [method, rules] of Object.entries(risk.rules)) for (const rule of rules) {
        let triggered = false, permanent = false
        if (method === 'max_cons_loss_days') { triggered = risk.streak >= rule.count; permanent = true }
        if (method === 'max_intraday_filled_orders') triggered = risk.fills >= rule.count
        if (method === 'max_drawdown' || method === 'max_intraday_loss') {
          const peak = method === 'max_drawdown' ? risk.peak : risk.dayPeak
          const limit = rule.type === 'percent_of_equity' ? peak * rule.value / 100 : rule.value
          triggered = peak - state.equity >= limit - epsilon(peak)
          permanent = method === 'max_drawdown' || rule.type === 'percent_of_equity' && state.equity <= 0
        }
        if (triggered) {
          risk.reason = method
          risk.lastRule = rule
          stop(risk, method, rule, price, permanent)
          return
        }
      }
    } finally { busy = false }
  }
  return {
    active,
    refreshSession() {
      if(active()&&ledger().session!==sessionKey())observe(Number(context.get(context.data.open,0)))
    },
    initialize(close, slip) { closePosition = close; slippage = slip },
    configure(method, values) {
      const [value, type, message] = values
      if (method === 'allow_entry_in') {
        if (!['all', 'long', 'short'].includes(value)) throw Error('strategy.risk.allow_entry_in: invalid direction')
        return
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
          ['max_cons_loss_days', 'max_intraday_filled_orders'].includes(method) && (!Number.isInteger(value) || value < 1))
        throw Error('strategy.risk.' + method + ': invalid limit')
      if (['max_drawdown', 'max_intraday_loss'].includes(method) &&
          (!['cash', 'percent_of_equity'].includes(type) || type === 'percent_of_equity' && value > 100))
        throw Error('strategy.risk.' + method + ': invalid loss type or percentage')
      if (!managed.has(method)) return
      const risk = ledger(), rules = risk.rules[method] ??= []
      const rule = ['max_cons_loss_days', 'max_intraday_filled_orders'].includes(method)
        ? { count: value, alert_message: type } : { value, type, alert_message: message }
      if (!rules.some(previous => JSON.stringify(previous) === JSON.stringify(rule))) rules.push(rule)
    },
    mark,
    filled(order) {
      if (busy || !active()) return
      const price = Number(context.get(context.data.close, 0)), risk = observe(price)
      risk.fills++
      risk.activeDay = true
      mark(price)
    },
    nextLevel(from, to) {
      if (!active() || !context.strategy.position_size) return []
      const risk = ledger(), state = context.strategy
      const slope = state.position_size * (context.__opentradingPointValue?.() ?? context.pine.syminfo.pointvalue ?? 1)
      if ((to - from) * slope >= 0) return []
      const current = equityAt(from), levels = []
      for (const method of ['max_drawdown', 'max_intraday_loss']) for (const rule of risk.rules[method] ?? []) {
        const peak = method === 'max_drawdown' ? risk.peak : risk.dayPeak
        const floor = peak - (rule.type === 'percent_of_equity' ? peak * rule.value / 100 : rule.value)
        const level = from + (floor - current) / slope, tick = Number(context.pine.syminfo.mintick) || .01
        levels.push((to > from ? Math.ceil(level / tick - 1e-9) : Math.floor(level / tick + 1e-9)) * tick)
      }
      return levels
    },
  }
}
