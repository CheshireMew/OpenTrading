// Broker extensions for the pinned runtime. The strategy's Pine evaluation
// still runs once per chart candle; only order execution consumes finer bars.
import { createPineRisk } from './pineRiskCompat.mjs'
function saveBarFields(context, fields) {
  return fields.map(key => {
    const values = context.data[key]?.data
    return [key, values?.length - 1, values?.at(-1)]
  })
}

function restoreBarFields(context, saved) {
  for (const [key, index, value] of saved) {
    if (index >= 0) context.data[key].data[index] = value
  }
}

let magnifier
const tradeMethods = 'commission entry_bar_index entry_comment entry_id entry_price entry_time max_drawdown max_drawdown_percent max_runup max_runup_percent profit profit_percent size'.split(' ')
export const PINE_STRATEGY_SIGNATURES = Object.fromEntries([
  ...['closedtrades', 'opentrades'].flatMap(namespace => [
    ...tradeMethods,
    ...(namespace === 'closedtrades' ? 'exit_bar_index exit_comment exit_id exit_price exit_time'.split(' ') : []),
  ].map(method => [`strategy.${namespace}.${method}`, [{ name: 'trade_num', type: 'series int' }]])),
  ...Object.entries({
    allow_entry_in: [{ name: 'value', type: 'simple string' }],
    max_cons_loss_days: [{ name: 'count', type: 'simple int' }, { name: 'alert_message', type: 'simple string', optional: true }],
    max_drawdown: [{ name: 'value', type: 'simple float' }, { name: 'type', type: 'simple string' }, { name: 'alert_message', type: 'simple string', optional: true }],
    max_intraday_filled_orders: [{ name: 'count', type: 'simple int' }, { name: 'alert_message', type: 'simple string', optional: true }],
    max_intraday_loss: [{ name: 'value', type: 'simple float' }, { name: 'type', type: 'simple string' }, { name: 'alert_message', type: 'simple string', optional: true }],
    max_position_size: [{ name: 'contracts', type: 'simple float' }],
  }).map(([method, fields]) => ['strategy.risk.' + method, fields]),
])
const scalar = (context, value) => context.get(typeof value === 'function' ? value() : value, 0)
function strategyArguments(context, name, args) {
  const fields = PINE_STRATEGY_SIGNATURES[name], values = new Map()
  let position = 0
  for (const argument of args) {
    const value = scalar(context, argument)
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      for (const [key, item] of Object.entries(value)) {
        if (!fields.some(field => field.name === key) || values.has(key)) throw Error(name + ': invalid or duplicate argument ' + key)
        values.set(key, scalar(context, item))
      }
    } else {
      const field = fields[position++]
      if (!field || values.has(field.name)) throw Error(name + ': invalid or duplicate arguments')
      values.set(field.name, value)
    }
  }
  if (fields.some(field => !field.optional && !values.has(field.name))) throw Error(name + ': missing arguments')
  return fields.map(field => values.get(field.name))
}
function installStrategyNamespaces(context) {
  const strategy = context.pine.strategy
  for (const namespace of ['closedtrades', 'opentrades', 'risk']) {
    const original = strategy[namespace], sample = original()
    const methods = Object.keys(sample).filter(key => PINE_STRATEGY_SIGNATURES[`strategy.${namespace}.${key}`])
    function view(...args) {
      const view = original.apply(this, args)
      for (const method of methods) {
        const call = view[method], name = `strategy.${namespace}.${method}`
        view[method] = (...args) => {
          const values = strategyArguments(context, name, args)
          if (namespace !== 'risk') {
            const index = Number(values[0]), count = context.strategy?.[namespace]?.length ?? 0
            if (!Number.isInteger(index) || index < 0 || index >= count) return /_(?:id|comment)$/.test(method) ? '' : NaN
          }
          if (namespace === 'risk') context.__opentradingBroker?.configureRisk(method, values)
          return call(...values)
        }
      }
      return view
    }
    // Keep numeric Series history: a native hybrid object is mistaken for a
    // named-argument bag by plot(), and a scalar loses count[1] history.
    // The compiler emits direct member calls for these dual-role variables.
    function factory(...args) {
      if (namespace === 'risk') return view(...args)
      const count = context.pine.ta.param(Number(original.apply(this, args)), undefined, 'opentrading:strategy-count:' + namespace)
      if (!Object.hasOwn(count, Symbol.toPrimitive)) Object.defineProperty(count, Symbol.toPrimitive, { value: () => count.get(0) })
      return count
    }
    for (const method of methods) Object.defineProperty(factory, method, { configurable: true, value: (...args) => view()[method](...args) })
    for (const property of ['first_index', 'capital_held']) if (Object.hasOwn(sample, property))
      Object.defineProperty(factory, property, { configurable: true, get: () => view()[property] })
    strategy[namespace] = factory
  }
}
export function setPineMagnifier(value) { magnifier = value }
export function buildPineMagnifier(ticker, timeframe, parents, finer, info) {
  const grouped = new Map(), tolerance = Math.max(Number(info.metadata?.mintick) || 1e-8, 1e-8) * 1.01
  let cursor = 0
  for (const parent of parents) {
    while (cursor < finer.length && finer[cursor].time < parent.time) cursor++
    const bars = []
    while (cursor < finer.length && finer[cursor].time < parent.closeTime) bars.push(finer[cursor++])
    if (!bars.length || bars.some(bar => bar.closeTime > parent.closeTime || !bar.closed) ||
        !['index','stock','etf','fx','commodity'].includes(info.market) && (bars[0].time !== parent.time || bars.at(-1).closeTime !== parent.closeTime || bars.some((bar,i) => i > 0 && bars[i-1].closeTime !== bar.time)))
      throw new Error(`Bar Magnifier 更细周期数据不完整：${new Date(parent.time).toISOString()}`)
    const observed = { open:bars[0].open, close:bars.at(-1).close,
      high:bars.reduce((high,bar) => Math.max(high,bar.high),-Infinity), low:bars.reduce((low,bar) => Math.min(low,bar.low),Infinity) }
    if (Object.entries(observed).some(([key,price]) => Math.abs(price-parent[key]) > tolerance))
      throw new Error(`Bar Magnifier 更细周期与主图 OHLC 不一致：${new Date(parent.time).toISOString()}`)
    grouped.set(parent.time,bars)
  }
  return { ticker, timeframe, bars:grouped }
}
const value = series => series?.get ? series.get(0) : series?.data?.at(-1)
const direction = order => order.direction === 'long' ? 1 : order.direction === 'short' ? -1 : Number(order.direction)
const conditionalExit = order => order.category === 'exit' && ['limit','stop','profit','loss','trail_price','trail_points'].some(key => Number.isFinite(order[key]))
const group = order => order.oca_name && (order.category === 'exit' || ['cancel','reduce'].includes(order.oca_type))
  ? [order.oca_name, order.category === 'exit' ? 'reduce' : order.oca_type] : undefined

function reduceGroup(context, filled, quantity, quantities) {
  const identity = group(filled)
  if (!identity || !['cancel','reduce'].includes(identity[1]) || !(quantity > 0)) return
  for (const peer of context.strategy.pending_orders) {
    const other = group(peer)
    if (peer === filled || peer.status !== 'pending' || !other || other[0] !== identity[0] || other[1] !== identity[1]) continue
    if (identity[1] === 'cancel') { peer.status = 'cancelled'; continue }
    let requested = quantities?.get(peer) ?? peer.qty
    if (peer.category === 'exit' && !(requested > 0)) {
      // The filled quantity has already left opentrades at this point.
      requested = (context.strategy.opentrades.filter(trade => !peer.from_entry || trade.entry_id === peer.from_entry)
        .reduce((sum, trade) => sum + Math.abs(trade.size), 0) + quantity) * ((peer.qty_percent ?? 100) / 100)
    }
    peer.qty = Math.max(0, requested - quantity)
    quantities?.set(peer,peer.qty)
    if (peer._base_qty !== undefined) peer._base_qty = Math.min(peer._base_qty, peer.qty)
    if (peer.qty <= 1e-12) peer.status = 'cancelled'
  }
}

function touch(order, path, context) {
  if (conditionalExit(order)) {
    const side = -Math.sign(context.strategy.position_size), average = context.strategy.position_avg_price, tick = context.pine.syminfo.mintick ?? .01
    if (!side) return Infinity
    const limit = order.limit ?? average-side*order.profit*tick, stop = order.stop ?? average+side*order.loss*tick
    return Math.min(touch({type:'limit',direction:side,limit},path,context),touch({type:'stop',direction:side,stop},path,context))
  }
  if (order.type === 'market') return 0
  const side = direction(order), stop = order.type === 'stop' || order.type === 'stop_limit'
  const level = stop ? order.stop : order.limit
  if (!Number.isFinite(level)) return Infinity
  const reached = price => (price - level) * side * (stop ? 1 : -1) >= 0
  if (reached(path[0])) return 0
  let distance = 0
  for (let i = 1; i < path.length; i++) {
    if (reached(path[i])) return distance + Math.abs(level - path[i - 1])
    distance += Math.abs(path[i] - path[i - 1])
  }
  return Infinity
}

function riskPath(context, bar, risk, orders, exits, margin, stats) {
  const highFirst = Math.abs(bar.high - bar.open) <= Math.abs(bar.open - bar.low)
  const path = highFirst ? [bar.open, bar.high, bar.low, bar.close] : [bar.open, bar.low, bar.high, bar.close]
  const tick = Number(context.pine.syminfo.mintick) || .01
  function point(price) {
    for (const field of ['open', 'high', 'low', 'close']) {
      const series = context.data[field]
      series.data[series.data.length - 1] = price
    }
    risk.mark(price)
    exits('open'); orders(); exits('intrabar'); margin('open')
    risk.mark(price)
    stats(price)
  }
  function levels() {
    const result = []
    for (const order of context.strategy.pending_orders) {
      if (order.status !== 'pending') continue
      if (order.category !== 'exit') { result.push(order.limit, order.stop); continue }
      const trades = context.strategy.opentrades.filter(trade => !order.from_entry || order.from_entry === trade.entry_id)
      const size = trades.reduce((sum, trade) => sum + Math.abs(trade.size), 0)
      if (!size) continue
      const side = Math.sign(trades[0].size), average = trades.reduce((sum, trade) => sum + Math.abs(trade.size) * trade.entry_price, 0) / size
      result.push(order.limit, order.stop)
      if (Number.isFinite(order.profit)) result.push(average + side * order.profit * tick)
      if (Number.isFinite(order.loss)) result.push(average - side * order.loss * tick)
      if (!order.trail_armed) {
        result.push(order.trail_price)
        if (Number.isFinite(order.trail_points)) result.push(average + side * order.trail_points * tick)
      } else if (Number.isFinite(order.trail_offset)) result.push(order.trail_peak - side * order.trail_offset * tick)
    }
    return result
  }
  let price = path[0]
  point(price)
  for (const target of path.slice(1)) {
    const side = Math.sign(target - price)
    if (!side) continue
    while (true) {
      const tolerance = Math.max(1e-10, Math.abs(price) * 1e-12)
      const candidates = [...levels(), ...risk.nextLevel(price, target)].filter(level => Number.isFinite(level) &&
        side * (level - price) > tolerance && side * (target - level) > tolerance)
      const next = candidates.length ? candidates.reduce((a, b) => side * (a - b) < 0 ? a : b) : target
      point(next)
      price = next
      if (price === target) break
    }
  }
}

export function installPineBrokerCompat(context) {
  const risk = createPineRisk(context)
  installStrategyNamespaces(context)
  const decorated = new WeakSet(), ledgers = new WeakSet(), quantities = new WeakMap()
  let running = false, magnified = -1, riskPathRunning = false, riskStats = -1, closeProcessed = -1, handlers
  function observe() {
    const state = context.strategy
    if (!state) return
    // Exit groups reduce on every actual partial fill, before the next order
    // is considered, rather than waiting for the entire bracket to finish.
    if (!ledgers.has(state.closedtrades)) {
      ledgers.add(state.closedtrades)
      const push = state.closedtrades.push
      Object.defineProperty(state.closedtrades, 'push', { configurable: true, value: function(...trades) {
        const result = push.apply(this, trades)
        for (const trade of trades) {
          const order = state.pending_orders.find(order => conditionalExit(order) && order.id === trade.exit_id)
          if (order) reduceGroup(context, order, Math.abs(trade.size), quantities)
        }
        return result
      } })
    }
    for (const order of state.pending_orders) {
      if (!Object.hasOwn(order,'_opentradingRequestedQty')) Object.defineProperty(order,'_opentradingRequestedQty',{value:order.qty,configurable:true})
      if (decorated.has(order)) continue
      decorated.add(order)
      let status = order.status
      Object.defineProperty(order, 'status', { enumerable: true, configurable: true, get: () => status, set: next => {
        const previous = status; status = next
        if (order.category !== 'exit' && previous === 'pending' && next === 'filled') reduceGroup(context, order, Math.abs(order.qty))
      } })
      let fillTime = order.fill_time
      Object.defineProperty(order, 'fill_time', { enumerable: true, configurable: true, get: () => fillTime, set: next => {
        fillTime = next
        if (order.status === 'filled') risk.filled(order)
      } })
    }
    // Preserve independent order slots and use the broker's assumed OHLC path
    // to select which member of a named entry group reaches its trigger first.
    const open = value(context.data.open), high = value(context.data.high), low = value(context.data.low), close = value(context.data.close)
    const path = Math.abs(high - open) <= Math.abs(open - low) ? [open, high, low, close] : [open, low, high, close]
    const groups = new Map()
    state.pending_orders.forEach((order, index) => {
      const identity = group(order)
      if (!identity || order.category !== 'exit' && order.bar >= context.idx) return
      const key = [order.category,...identity].join('|'), slots = groups.get(key) ?? []
      slots.push({ order, index }); groups.set(key, slots)
    })
    for (const slots of groups.values()) {
      const ordered = slots.map(slot => slot.order).sort((a,b) => touch(a,path,context) - touch(b,path,context))
      slots.forEach((slot,index) => { state.pending_orders[slot.index] = ordered[index] })
    }
  }
  for (const method of ['entry','order','exit','close','close_all']) {
    const original = context.pine.strategy[method]
    context.pine.strategy[method] = function(...args) {
      risk.refreshSession()
      if (risk.active() && context.strategy?.risk_halted) return
      const result = original.apply(this,args)
      const first = scalar(context,args[0]), id = first && typeof first === 'object' ? scalar(context,first.id) : first
      if (method === 'entry' || method === 'order') for (const order of context.strategy?.pending_orders ?? [])
        if (order.id === id && order.status === 'pending') order._opentradingCommand = method
      observe()
      return result
    }
  }
  context.__opentradingBroker = {
    configureRisk: risk.configure,
    bindNative(orders,exits,margin,close,slip,stats){handlers={orders,exits,margin,stats};risk.initialize(close,slip)},
    rollback() { magnified = -1; riskStats = -1; closeProcessed = -1; running = false; riskPathRunning = false },
    get keepUnfilledExits() { return running && riskPathRunning },
    get statsHandled() { return riskStats === context.idx },
    afterClose(closingTime) {
      const state=context.strategy
      if(!state?.config.process_orders_on_close||!context.pine.barstate.isconfirmed||closeProcessed===context.idx)return
      if(!handlers)throw Error('Pine 收盘成交缺少原生经纪商处理入口，请重新应用依赖补丁')
      const bar=context.marketData[context.idx],price=Number(context.get(context.data.close,0)),closing=Number(closingTime??context.get(context.data.closeTime,0))
      if(!Number.isFinite(price)||!Number.isFinite(closing))throw Error('Pine 收盘成交缺少已确认的收盘价或时间')
      const fields=['open','high','low','close','openTime','hl2','hlc3','ohlc4']
      const saved = saveBarFields(context, fields)
      const orders=state.pending_orders.filter(order=>order.status==='pending').map(order=>[order,order.bar])
      const previous=context.__opentradingRiskSessionTime
      context.__opentradingRiskSessionTime=bar.openTime
      running=true;const before=riskPathRunning;riskPathRunning=true
      try{
        for(const [key,index] of saved)if(index>=0)context.data[key].data[index]=key==='openTime'?closing:price
        for(const [order] of orders)if(order.bar>=context.idx)order.bar=context.idx-1
        observe();risk.mark(price)
        handlers.orders();handlers.exits('intrabar');handlers.margin('open');risk.mark(price);handlers.stats(price)
        riskStats=closeProcessed=context.idx
      }finally{
        for(const [order,barIndex] of orders)order.bar=barIndex
        restoreBarFields(context, saved)
        if(previous===undefined)delete context.__opentradingRiskSessionTime
        else context.__opentradingRiskSessionTime=previous
        running=false;riskPathRunning=before
      }
    },
    checkEntry(order, fallback) {
      const state = context.strategy, rules = state.risk_rules
      if (state.risk_halted) return true
      const side = direction(order), position = state.position_size
      // Position caps and allowed direction apply to strategy.entry only;
      // strategy.order remains a net order with its own requested quantity.
      if (order._opentradingCommand !== 'order') {
        const allowed = rules.allow_entry_in
        if (allowed && allowed !== 'all' && allowed !== (side > 0 ? 'long' : 'short')) {
          if (!position || Math.sign(position) === side) return true
          order.qty = Math.min(order.qty, Math.abs(position))
        }
        if (rules.max_position_size !== undefined) {
          const capacity = Math.max(0, Number(rules.max_position_size) - side * position)
          if (order.qty > capacity) {
            const step = Number(context.pine.syminfo.mincontract) || 1
            order.qty = Math.floor((capacity + step * 1e-10) / step) * step
          }
          if (!(order.qty > 0)) return true
        }
      }
      const maximum = rules.max_position_size, allowed = rules.allow_entry_in
      try {
        // These two rules have been handled above. The pinned native check
        // rejects oversized entries instead of reducing them and would also
        // apply the entry-only rules to strategy.order.
        delete rules.max_position_size
        delete rules.allow_entry_in
        return fallback()
      } finally {
        if (maximum !== undefined) rules.max_position_size = maximum
        if (allowed !== undefined) rules.allow_entry_in = allowed
      }
    },
    skip: () => {
      if (!running && magnified === context.idx) return true
      observe()
      for (const order of context.strategy?.pending_orders ?? []) if (conditionalExit(order) && group(order)) {
        const matching = context.strategy.opentrades.filter(trade=>!order.from_entry||trade.entry_id===order.from_entry).reduce((sum,trade)=>sum+Math.abs(trade.size),0)
        quantities.set(order,order.qty>0?order.qty:matching*((order.qty_percent??100)/100))
      }
      return false
    },
    orders(_context, orders, exits, margin, adverseFirst, close, slip, stats) {
      handlers={orders,exits,margin,stats}
      risk.initialize(close, slip)
      observe()
      if (running || !context.strategy?.config.use_bar_magnifier && !risk.active() && !context.strategy?.config.process_orders_on_close) return false
      if (magnified === context.idx) return true
      if (context.strategy.config.use_bar_magnifier && (!magnifier || magnifier.ticker !== context.tickerId || magnifier.timeframe !== context.timeframe))
        throw new Error('Bar Magnifier 需要策略测试器加载实际更细周期的数据')
      const parent = context.marketData[context.idx], start = parent.openTime, end = parent.closeTime
      const bars = context.strategy.config.use_bar_magnifier ? magnifier.bars.get(start) : [{ ...parent, time: start }]
      if (!bars?.length) throw new Error(`Bar Magnifier 缺少 ${new Date(start).toISOString()} 的更细周期数据`)
      const fields = ['open','high','low','close','openTime','closeTime','volume','hl2','hlc3','ohlc4']
      const saved = saveBarFields(context, fields)
      running = true
      riskPathRunning = risk.active() || !!context.strategy.config.process_orders_on_close
      try {
        for (const bar of bars) {
          const values = { ...bar, openTime: bar.time, hl2:(bar.high+bar.low)/2, hlc3:(bar.high+bar.low+bar.close)/3, ohlc4:(bar.open+bar.high+bar.low+bar.close)/4 }
          for (const [key,index] of saved) if (index >= 0) context.data[key].data[index] = values[key]
          if (riskPathRunning) { riskPath(context, bar, risk, orders, exits, margin, stats); continue }
          observe(); exits('open'); orders(); margin('open')
          const adverse = adverseFirst()
          if (adverse) margin('extreme')
          exits('intrabar')
          if (!adverse) margin('extreme')
          margin('close')
        }
        if (riskPathRunning) {
          riskPathRunning = false
          exits('intrabar')
          riskStats = context.idx
        }
      } finally {
        restoreBarFields(context, saved)
        running = false
        riskPathRunning = false
      }
      magnified = context.idx
      return true
    },
  }
}
