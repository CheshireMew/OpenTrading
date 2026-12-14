// Only traverse expression children. PineTS aliases arguments as args and
// stores binding names, parameters and member keys separately from values.
export const name = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' && !node.computed ? name(node.object) + '.' + node.property.name : ''
export const names = node => node?.type === 'Identifier' ? [node.name] : node?.type === 'ArrayPattern' ? node.elements.flatMap(names) : []
export const parameter = node => node.type === 'AssignmentPattern' ? node.left : node
export const args = node => node.arguments ?? node.args ?? []
export const children = node => Object.entries(node).filter(([key]) => !['args', 'id', 'params', 'property'].includes(key)).flatMap(([, value]) => Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []).filter(value => value && typeof value === 'object')
export const literal = value => ({ type: 'Literal', value, raw: JSON.stringify(value) })
