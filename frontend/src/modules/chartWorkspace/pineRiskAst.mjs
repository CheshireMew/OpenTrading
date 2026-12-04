// Risk commands configure a strategy independently of conditional execution.
// Project their simple arguments without executing other statements or orders.
const copy = value => structuredClone(value)
const name = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' && !node.computed ? name(node.object) + '.' + node.property.name : ''
const riskCall = node => /^strategy\.risk\.(allow_entry_in|max_cons_loss_days|max_drawdown|max_intraday_filled_orders|max_intraday_loss|max_position_size)$/.test(name(node?.callee))
const names = node => node?.type === 'Identifier' ? [node.name] : node?.type === 'ArrayPattern' ? node.elements.flatMap(names) : []
const parameter = node => node.type === 'AssignmentPattern' ? node.left : node
const args = node => node.arguments ?? node.args ?? []
const children = node => Object.entries(node).filter(([key]) => !['args', 'id', 'params', 'property'].includes(key)).flatMap(([, value]) => Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []).filter(value => value && typeof value === 'object')
const literal = value => ({ type: 'Literal', value, raw: JSON.stringify(value) })
const member = (object, property) => ({ type: 'MemberExpression', object: { type: 'Identifier', name: object }, property: { type: 'Identifier', name: property }, computed: false })

export function compilePineRiskAst(root) {
  if (!root.body?.some(node => node.type === 'ExpressionStatement' && name(node.expression?.callee) === 'strategy')) return root
  const calls = [], functions = new Map(), scopes = new WeakMap()
  const scope = parent => ({ parent, bindings: new Map() })
  const main = scope()
  const lookup = (current, key) => { for (; current; current = current.parent) if (current.bindings.has(key)) return current.bindings.get(key) }
  function bindVariables(node, current, line) {
    for (const declaration of node.declarations) for (const [index, key] of names(declaration.id).entries())
      current.bindings.set(key, { name: key, init: declaration.init, scope: current, line, index: declaration.id.type === 'ArrayPattern' ? index : undefined })
  }
  function body(nodes, current, owner, controlled, line) {
    for (const node of nodes) {
      if (node.type === 'VariableDeclaration') bindVariables(node, current, node._line ?? line)
      if (node.type === 'FunctionDeclaration') current.bindings.set(node.id.name, { fn: node, scope: current })
    }
    for (const node of nodes) scan(node, current, owner, controlled, node._line ?? line)
  }
  function scan(node, current, owner, controlled, line) {
    if (!node || typeof node !== 'object') return
    scopes.set(node, current)
    line = node._line ?? line
    if (node.type === 'FunctionDeclaration') {
      const local = scope(current)
      for (const item of node.params) local.bindings.set(parameter(item).name, { parameter: true, name: parameter(item).name, scope: local })
      functions.set(node, { scope: local, calls: [] })
      body(node.body.body, local, node, false, line)
      return
    }
    if (node.type === 'BlockStatement') { body(node.body, scope(current), owner, controlled, line); return }
    if (node.type === 'SwitchCase') {
      scan(node.test, current, owner, true, line)
      const local = scope(current)
      body(node.statements ?? [], local, owner, true, line)
      if (!node.statements?.some(statement => statement.expression === node.consequent || statement.argument === node.consequent))
        scan(node.consequent, local, owner, true, line)
      return
    }
    if (node.type === 'ForStatement') {
      const local = scope(current)
      if (node.init?.type === 'VariableDeclaration') {
        bindVariables(node.init, local, line)
        for (const binding of local.bindings.values()) binding.written = true
      }
      for (const child of children(node)) scan(child, local, owner, true, line)
      return
    }
    if (node.type === 'VariableDeclaration') {
      for (const declaration of node.declarations) scan(declaration.init, current, owner, controlled, line)
      return
    }
    if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier') {
      const binding = lookup(current, node.left.name)
      if (binding) binding.written = true
    }
    if (node.type === 'CallExpression') {
      const record = { node, scope: current, owner, controlled, line }
      calls.push(record)
      if (owner) functions.get(owner).calls.push(record)
    }
    const conditional = controlled || /^(?:If|Switch|For|While|Conditional|Logical)/.test(node.type)
    for (const child of children(node)) scan(child, current, owner, conditional, line)
  }
  body(root.body, main, null, false, 1)
  if (!calls.some(record => riskCall(record.node))) return root

  const fail = (record, message) => { throw Object.assign(new Error(`Pine 风控：${message} (line ${record.line})`), { line: record.line }) }
  function functionOf(call, current) {
    if (call.callee.type === 'Identifier') return lookup(current, call.callee.name)?.fn
    if (call.callee.type === 'MemberExpression' && !call.callee.computed) {
      const fn = lookup(current, call.callee.property.name)?.fn
      if (fn?.id?.isMethod) return fn
    }
  }
  function bindCall(fn, call, current, environment, record) {
    const result = new Map(environment), local = functions.get(fn).scope
    const input = [...args(call)], values = new Map()
    if (call.callee.type === 'MemberExpression' && fn.id?.isMethod) input.unshift(call.callee.object)
    let position = 0
    for (const item of input) {
      if (item.type === 'ObjectExpression') for (const property of item.properties) {
        const key = property.key.name ?? property.key.value
        if (values.has(key)) fail(record, '函数参数重复：' + key)
        values.set(key, { node: property.value, scope: current, environment })
      } else {
        const key = parameter(fn.params[position++] ?? {}).name
        if (!key || values.has(key)) fail(record, '函数参数无效')
        values.set(key, { node: item, scope: current, environment })
      }
    }
    for (const key of values.keys()) if (!fn.params.some(item => parameter(item).name === key)) fail(record, '未知函数参数：' + key)
    for (const item of fn.params) {
      const key = parameter(item).name, value = values.get(key) ?? (item.type === 'AssignmentPattern' ? { node: item.right, scope: local, environment: result } : null)
      if (!value) fail(record, '缺少函数参数：' + key)
      result.set(local.bindings.get(key), value)
    }
    return result
  }
  function returned(node, record) {
    if (node?.type === 'BlockStatement') return returned(node.body.at(-1), record)
    if (node?.type === 'ReturnStatement') return node.argument
    if (node?.type === 'ExpressionStatement') return node.expression
    if (node?.type === 'IfStatement') return { type: 'ConditionalExpression', test: node.test, consequent: returned(node.consequent, record), alternate: node.alternate ? returned(node.alternate, record) : literal(null) }
    fail(record, '参数函数必须返回简单值')
  }
  function project(node, current, environment, record, visiting = new Set()) {
    if (!node) fail(record, '参数没有可用的初始值')
    current = scopes.get(node) ?? current
    if (node.type === 'Literal') return copy(node)
    if (node.type === 'Identifier') {
      let binding = lookup(current, node.name)
      if (binding && visiting.has(binding) && binding.scope !== main) binding = lookup(binding.scope.parent, node.name)
      const supplied = binding && environment.get(binding)
      if (supplied) return project(supplied.node, supplied.scope, supplied.environment, record, visiting)
      if (binding) {
        if (binding.parameter || binding.written || visiting.has(binding)) fail(record, '参数必须使用不随柱变化的简单值：' + node.name)
        const seen = new Set(visiting).add(binding)
        let value = project(binding.init, binding.scope, environment, record, seen)
        if (binding.index !== undefined) {
          if (value.type !== 'ArrayExpression') fail(record, '无法确定元组参数：' + node.name)
          value = value.elements[binding.index]
        }
        if (binding.scope === main) return copy(node)
        // The source scanner keeps the original input ID. Reuse it when a
        // local input initializer is projected outside its conditional block.
        if (/^input(?:\.|$)/.test(name(binding.init?.callee))) {
          const fields = [...args(value)]
          if (fields.at(-1)?.type !== 'ObjectExpression') fields.push({ type: 'ObjectExpression', properties: [] })
          fields.at(-1).properties.push({ type: 'Property', key: { type: 'Identifier', name: '__varId' }, value: literal(binding.name), kind: 'init', computed: false, method: false, shorthand: false })
          value.arguments = fields; value.args = fields
        }
        return value
      }
      if (node.name === 'na') return copy(node)
      fail(record, '简单参数不能引用行情序列或未定义变量：' + node.name)
    }
    if (node.type === 'MemberExpression') {
      const key = name(node)
      if (/^(?:syminfo|timeframe)\./.test(key) || /^strategy\.(?:cash|percent_of_equity|long|short|direction\.(?:all|long|short))$/.test(key)) return copy(node)
      fail(record, '简单参数不能引用序列：' + key)
    }
    if (node.type === 'CallExpression') {
      const fn = functionOf(node, current)
      if (fn) {
        if (visiting.has(fn)) fail(record, '参数函数不能递归')
        return project(returned(fn.body, record), functions.get(fn).scope, bindCall(fn, node, current, environment, record), record, new Set(visiting).add(fn))
      }
      const key = name(node.callee)
      if (!/^(?:input(?:\.|$)|math\.|str\.|timeframe\.(?:in_seconds|from_seconds)$|int$|float$|bool$|string$|timestamp$|nz$|na$)/.test(key)) fail(record, '简单参数不能调用序列函数：' + key)
      const fields = args(node).map(value => project(value, current, environment, record, visiting))
      return { ...copy(node), arguments: fields, args: fields }
    }
    if (node.type === 'ObjectExpression') return { ...copy(node), properties: node.properties.map(property => ({ ...copy(property), value: project(property.value, current, environment, record, visiting) })) }
    if (node.type === 'ArrayExpression') return { ...copy(node), elements: node.elements.map(value => project(value, current, environment, record, visiting)) }
    if (node.type === 'SwitchExpression') {
      let value = literal(null)
      for (const branch of [...node.cases].reverse()) {
        const result = project(branch.consequent, current, environment, record, visiting)
        if (!branch.test) value = result
        else value = { type: 'ConditionalExpression', test: node.discriminant ? { type: 'BinaryExpression', operator: '==', left: project(node.discriminant, current, environment, record, visiting), right: project(branch.test, current, environment, record, visiting) } : project(branch.test, current, environment, record, visiting), consequent: result, alternate: value }
      }
      return value
    }
    const fields = { UnaryExpression: ['argument'], BinaryExpression: ['left', 'right'], LogicalExpression: ['left', 'right'], ConditionalExpression: ['test', 'consequent', 'alternate'] }[node.type]
    if (fields) { const result = copy(node); for (const key of fields) result[key] = project(node[key], current, environment, record, visiting); return result }
    fail(record, '风控参数必须是简单值')
  }

  const settings = [], seen = new Set()
  const riskFunctions = new Map()
  function hasRisk(fn, active = new Set()) {
    if (riskFunctions.has(fn)) return riskFunctions.get(fn)
    if (active.has(fn)) return false
    const stack = new Set(active).add(fn)
    const result = functions.get(fn).calls.some(record => riskCall(record.node) || (() => {
      const target = functionOf(record.node, record.scope)
      return target && hasRisk(target, stack)
    })())
    riskFunctions.set(fn, result)
    return result
  }
  function emit(record, environment) {
    const fields = args(record.node).map(value => project(value, record.scope, environment, record))
    const expression = { ...copy(record.node), arguments: fields, args: fields }, key = JSON.stringify(expression)
    if (!seen.has(key)) { seen.add(key); settings.push({ type: 'ExpressionStatement', expression, _line: record.line }) }
  }
  function expand(fn, call, current, environment, record, active = new Set()) {
    if (!hasRisk(fn)) return
    if (active.has(fn)) fail(record, '风控函数不能递归')
    const bound = bindCall(fn, call, current, environment, record), stack = new Set(active).add(fn)
    for (const item of functions.get(fn).calls) {
      if (riskCall(item.node)) emit(item, bound)
      else { const target = functionOf(item.node, item.scope); if (target) expand(target, item.node, item.scope, bound, item, stack) }
    }
  }
  for (const record of calls.filter(item => !item.owner)) {
    if (riskCall(record.node)) { if (record.controlled || record.scope !== main) emit(record, new Map()); continue }
    const fn = functionOf(record.node, record.scope)
    if (fn) expand(fn, record.node, record.scope, new Map(), record)
  }
  if (settings.length) root.body.push({ type: 'IfStatement', test: member('barstate', 'isfirst'), consequent: { type: 'BlockStatement', body: settings }, alternate: null, _line: settings[0]._line })
  return root
}

export function installPineRiskCompiler() {
  globalThis[Symbol.for('opentrading.pine.riskCompiler')] = compilePineRiskAst
}
