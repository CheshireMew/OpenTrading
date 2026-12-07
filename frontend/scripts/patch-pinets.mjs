// Pinned upstream correction. Keep Node and browser ESM builds identical in
// behavior. Do not silently apply this patch to another dependency revision.
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = new URL('../node_modules/pinets/', import.meta.url)
const meta = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'))
if (meta.version !== '0.9.34') throw new Error('Revalidate PineTS patches before upgrading')
const previousMarker = '/* OpenTrading 2026-09-20: limit fills do not receive market/stop slippage. */\n'
const brokerMarker = '/* OpenTrading broker compatibility v2: limit slippage and host broker hooks. */\n'
const fxMarker = '/* OpenTrading broker compatibility v3: broker hooks, historical FX and async requests. */\n'
const varipMarker = '/* OpenTrading runtime compatibility v4: broker, FX, async requests and scoped varip markers. */\n'
const seedMarker = '/* OpenTrading runtime compatibility v5: broker, FX, varip and Seeds expression slices. */\n'
const requestMarker = '/* OpenTrading runtime compatibility v6: broker, FX, varip, Seeds and inherited request inputs. */\n'
const libraryMarker = '/* OpenTrading runtime compatibility v7: runtime corrections and scoped library AST linking. */\n'
const priceMarker = '/* OpenTrading runtime compatibility v8: runtime corrections, scoped libraries and price-chart ticker identity. */\n'
const intervalMarker = '/* OpenTrading runtime compatibility v9: runtime corrections, libraries, price charts and arbitrary time intervals. */\n'
const footprintMarker = '/* OpenTrading runtime compatibility v10: runtime corrections and footprint reference types. */\n'
const identityMarker = '/* OpenTrading runtime compatibility v11: full request symbol identities. */\n'
const riskMarker = '/* OpenTrading runtime compatibility v12: strategy entry risk hook. */\n'
const eventMarker = '/* OpenTrading runtime compatibility v13: event-driven strategy risk. */\n'
const compilerMarker = '/* OpenTrading runtime compatibility v14: conditional strategy risk compilation. */\n'
const closeMarker = '/* OpenTrading runtime compatibility v15: native close execution binding. */\n'
const indexedMarker = '/* OpenTrading runtime compatibility v16: aligned request rollback and indexed intrabars. */\n'
const arrayMarker = '/* OpenTrading runtime compatibility v17: aligned requests and shared array helpers. */\n'
const marker = '/* OpenTrading runtime compatibility v18: stable timestamp request tuples. */\n'
const builds = [
  ['pinets.min.es.js', 'Br', '02532565f418fd617d93314e3921872a528de28c6bf0105b2abb3a5b386e16c9', 'xf', 'Cf', 'Nr', 'kf', 'Cn', 'fg', 'Cg', 'Ag', 'wn'],
  ['pinets.min.browser.es.js', 'jr', '861ea8a6e1ecc10406d82e392d2799a9b86c9f968194a9972ec3ba7bd85a4cbf', 'mf', 'wf', 'vr', 'Nf', 'Sn', 'cg', 'wg', 'Cg', 'gn'],
]
for (const [name, fn, expected, orders, exits, margin, adverse, securitySlice, lexer, parser, generator, pineToJS] of builds) {
  const file = new URL('dist/' + name, root)
  const original = fs.readFileSync(file, 'utf8')
  const [intervalRank,normalizeInterval,normalizePublic,intervalStart]=name==='pinets.min.es.js'?['ai','er','Vn','Or']:['si','Qi','On','Mr']
  const replacements = [
    [`p=${fn}(t,h,p);const f=`, `p=c.type==="limit"?p:${fn}(t,h,p);const f=`],
    [`ee=${fn}(t,-h,U.price),ke=`, `ee=U.kind==="profit"?U.price:${fn}(t,-h,U.price),ke=`],
    [`function ${orders}(t){`, `function ${orders}(t){if(t.__opentradingBroker?.orders(t,()=>${orders}(t),p=>${exits}(t,p),p=>${margin}(t,p),()=>${adverse}(t)))return;`],
    [`function ${exits}(t,e="intrabar"){`, `function ${exits}(t,e="intrabar"){if(t.__opentradingBroker?.skip(t))return;`],
    [`function ${margin}(t,e="extreme"){`, `function ${margin}(t,e="extreme"){if(t.__opentradingBroker?.skip(t))return;`],
    ['t.pine?.syminfo?.pointvalue??1','t.__opentradingPointValue?.()??t.pine?.syminfo?.pointvalue??1',13],
    ['["request.security","request.security_lower_tf"]','["request.security","request.security_lower_tf","request.currency_rate","request.financial","request.economic","request.dividends","request.earnings","request.splits","request.seed"]'],
    ['initial_capital:1e6,currency:"USD",slippage:0','initial_capital:1e6,currency:"NONE",slippage:0'],
    ['name:"currency",type:"enum",defval:"USD"','name:"currency",type:"enum",defval:"NONE"'],
    ['account_currency:i.currency||"USD"','account_currency:i.currency&&i.currency!=="NONE"?i.currency:t.pine?.syminfo?.currency??"USD"'],
    ['this.write(`;\n`);const a=n.id?.varType', 'this.write(`;\n`);if(e.kind==="varip"&&n.id.type==="Identifier")this.write(`"__opentradingVarip:${n.id.name}";\n${n.id.name};\n`);const a=n.id?.varType'],
    ['this.generateIfStatementWithAssignment(n.init,o);continue','this.generateIfStatementWithAssignment(n.init,o);if(e.kind==="varip")this.write(`"__opentradingVarip:${o}";\n${o};\n`);continue'],
    ['new Set(["security_lower_tf","security"])','new Set(["security_lower_tf","security","seed"])'],
    [`.runPretranspiled(${securitySlice})`,`.runPretranspiled(${securitySlice},t.inputs)`],
    ['.runPretranspiled(ke)','.runPretranspiled(ke,t.inputs)'],
    ['.run(t.pineTSCode)','.run(t.__opentradingRequestIndicator?.(t.pineTSCode)??t.pineTSCode)',2],
    [`const r=new ${lexer}(t).tokenize(),n=new ${parser}(r).parse(),a={...e,sourceCode:t},s=new ${generator}(a).generate(n);`,
      `const r=new ${lexer}(t).tokenize();let n=new ${parser}(r).parse();if(e.__opentradingParseOnly)return{success:!0,version:i,ast:n,tokens:r};const h=globalThis[Symbol.for("opentrading.pine.astLinker")];if(h)n=h(n,t);const a={...e,sourceCode:t},s=new ${generator}(a).generate(n);`],
    [';export{',`;function __opentradingParsePine(t){return ${pineToJS}(t,{__opentradingParseOnly:!0})}export{__opentradingParsePine,`],
    ['new Set(["heikinashi","standard"])','new Set(["heikinashi","standard","renko","range","linebreak","kagi","pnf"])'],
    [`${intervalRank}.indexOf(${normalizeInterval}(t.timeframe))`,`(globalThis[Symbol.for("opentrading.pine.intervals")]?.duration(t.timeframe)??${intervalRank}.indexOf(${normalizeInterval}(t.timeframe)))`,2],
    [`${intervalRank}.indexOf(${normalizeInterval}(b))`,`(globalThis[Symbol.for("opentrading.pine.intervals")]?.duration(b)??${intervalRank}.indexOf(${normalizeInterval}(b)))`],
    [`${intervalRank}.indexOf(${normalizeInterval}(h))`,`(globalThis[Symbol.for("opentrading.pine.intervals")]?.duration(h)??${intervalRank}.indexOf(${normalizeInterval}(h)))`],
    [`function ${normalizePublic}(t){`,`function ${normalizePublic}(t){const host=globalThis[Symbol.for("opentrading.pine.intervals")];if(host)return host.normalize(t);`],
    [`function ${intervalStart}(t,e){`,`function ${intervalStart}(t,e){const host=globalThis[Symbol.for("opentrading.pine.intervals")];if(host)return host.start(t,e);`],
  ]
  const footprintReplacements=[
    ['"request.splits","request.seed"]','"request.splits","request.seed","request.footprint"]'],
    ['["ta","math","request","array","input","color","ticker","strategy"]','["ta","math","request","array","input","color","ticker","strategy","footprint","volume_row"]'],
    ['["hline","plot","fill","label","line","box"','["footprint","volume_row","hline","plot","fill","label","line","box"'],
    ['if(h)n=h(n,t);const a={...e,sourceCode:t}', 'if(h)n=h(n,t);const f=globalThis[Symbol.for("opentrading.pine.footprintCompiler")];if(f)n=f(n,t);const a={...e,sourceCode:t}'],
  ]
  const identityReplacements=[['t.tickerId','t.tickerId'],['d','d'],['c','c']].map(([value,output])=>[
    `typeof ${value}=="string"&&${value}.includes(":")?${value}.split(":")[1]:${value}`,
    `${output}/* OpenTrading request identity: ${value} */`,
  ])
  const checkRisk = name === 'pinets.min.es.js' ? 'vf' : '_f'
  const riskReplacements = [[`if(${checkRisk}(e,c)){`, `if(t.__opentradingBroker?.checkEntry(c,()=>${checkRisk}(e,c))??${checkRisk}(e,c)){`]]
  const [closeTrade, evaluateRisk, account, accountStats] = name === 'pinets.min.es.js' ? ['Ft', 'wf', 'ir', 'Ef'] : ['Bt', 'gf', 'er', 'vf']
  const eventReplacements = [
    [`t.__opentradingBroker?.orders(t,()=>${orders}(t),p=>${exits}(t,p),p=>${margin}(t,p),()=>${adverse}(t))`,
      `t.__opentradingBroker?.orders(t,()=>${orders}(t),p=>${exits}(t,p),p=>${margin}(t,p),()=>${adverse}(t),(qty,price,time,info)=>${closeTrade}(t,qty,price,time,info),(side,price)=>${fn}(t,side,price),price=>${accountStats}(t,price,price))`],
    [`${evaluateRisk}(a);const c=a.position_size`, `t.__opentradingBroker||${evaluateRisk}(a);const c=a.position_size`],
    ['e==="intrabar"&&(c.status="cancelled");continue', 'e==="intrabar"&&!t.__opentradingBroker?.keepUnfilledExits&&(c.status="cancelled");continue'],
    [`${account}(t,n),${accountStats}(t,i,r);`, `${account}(t,n),t.__opentradingBroker?.statsHandled||${accountStats}(t,i,r);`],
  ]
  const compilerReplacements = [[
    'if(f)n=f(n,t);const a={...e,sourceCode:t}',
    'if(f)n=f(n,t);const __opentradingRiskCompiler=globalThis[Symbol.for("opentrading.pine.riskCompiler")];if(__opentradingRiskCompiler)n=__opentradingRiskCompiler(n,t);const a={...e,sourceCode:t}',
  ]]
  const closeReplacements=[[
    '_exit_fallback_last_bar:-1}}',
    `_exit_fallback_last_bar:-1};t.__opentradingBroker?.bindNative(()=>${orders}(t),p=>${exits}(t,p),p=>${margin}(t,p),(qty,price,time,info)=>${closeTrade}(t,qty,price,time,info),(side,price)=>${fn}(t,side,price),price=>${accountStats}(t,price,price))}`,
  ]]
  const arrayMethods='_abs _avg _binary_search _binary_search_leftmost _binary_search_rightmost _clear _concat _copy _covariance _every _fill _first _get _includes _indexof _insert _join _last _lastindexof _max _median _min _mode _percentile_linear_interpolation _percentile_nearest_rank _percentrank _pop _push _range _remove _reverse _set _shift _size _slice _some _sort _sort_indices _standardize _stdev _sum _unshift _variance'.split(' ')
  const arrayFactories=(name==='pinets.min.es.js'
    ?'go xo bo vo wo So No Eo Co Io To Ao Ro $o Oo jo Vo Lo Fo Bo Wo Uo qo zo Ko Ho Go Yo Xo Zo Qo Jo el tl il rl cl ul hl pl fl dl ml'
    :'fo mo yo _o go xo bo vo wo So Eo Co Ao Po Mo Do Ro Oo $o jo Vo Lo Bo Fo Wo Uo qo zo Ko Ho Go Yo Xo Zo Qo Jo sl al ol ll cl ul hl').split(' ')
  const arrayFields=arrayMethods.map(method=>`z(this,"${method}")`).join(',')
  const arrayBindings=arrayMethods.map((method,index)=>`this.${method}=${arrayFactories[index]}(this.context)`).join(',')
  // Sliced request contexts skipped the pre-tail snapshot. Their first refresh
  // consequently removed two candles, and raw request-param arrays never rolled
  // back at all. Both paths must use the same committed state as a regular run.
  const arrayReplacements=[
    // These helpers close over the execution context, not an array instance.
    // A tuple request used to allocate 43 closures per returned Pine array on
    // every minute. Share helpers within a context and keep array data separate.
    [`this.context=r,${arrayFields},${arrayBindings}}toString`,
      `this.context=r}${arrayMethods.map((method,index)=>`get ${method}(){return(this.context.__opentradingArrayMethods??={}).${method}??=( ${arrayFactories[index]}(this.context))}`).join('')}toString`,
      `this.context=r;let __otMethods=r.__opentradingArrayMethods;if(!__otMethods){__otMethods=r.__opentradingArrayMethods={};${arrayMethods.map((method,index)=>`__otMethods.${method}=${arrayFactories[index]}(r)`).join(';')}}Object.assign(this,__otMethods)}toString`],
  ]
  const requestReplacements=[
    ['return a&&(n._ltfTruncatedBodies=a),await this._executeIterations(n,e,this.data.length-r,this.data.length),n',
      'a&&(n._ltfTruncatedBodies=a);const s=this.data.length,o=s-r;return o<s-1&&await this._executeIterations(n,e,o,s-1),n._varSnapshot=this._snapshotVarState(n),o<s&&await this._executeIterations(n,e,s-1,s),n'],
    ['return s-a>1?(await this._executeIterations(n,r.fn,a,s-1),n._varSnapshot=this._snapshotVarState(n),await this._executeIterations(n,r.fn,s-1,s)):await this._executeIterations(n,r.fn,a,s),n',
      'return a<s-1&&await this._executeIterations(n,r.fn,a,s-1),n._varSnapshot=this._snapshotVarState(n),a<s&&await this._executeIterations(n,r.fn,s-1,s),n'],
    ['n&&b>=c&&m===1?await this._executeIterations(s,this._transpiledCode,o,b)',
      'n&&b>=c&&m===1?(l=this._snapshotVarState(s),await this._executeIterations(s,this._transpiledCode,o,b))'],
    ['const c=a[o][l];if(c instanceof y){const u=c.data.length,p=u>0?c.data[u-1]:void 0;s[o][l]={len:u,lastVal:p}}',
      'const c=a[o][l],d=c instanceof y?c.data:Array.isArray(c)?c:null;if(d){const u=d.length,p=u>0?d[u-1]:void 0;s[o][l]={len:u,lastVal:p}}'],
    ['const c=a[o][l],u=s[o][l];c instanceof y&&u&&typeof u.len=="number"&&(c.data.length>u.len&&(c.data.length=u.len),u.len>0&&u.lastVal!==void 0&&(c.data[u.len-1]=u.lastVal))',
      'const c=a[o][l],u=s[o][l],d=c instanceof y?c.data:Array.isArray(c)?c:null;d&&u&&typeof u.len=="number"&&(d.length>u.len&&(d.length=u.len),u.len>0&&(d[u.len-1]=u.lastVal))'],
    // Timestamp arrays are ordered. Locate the relevant minute range instead
    // of scanning the entire secondary history for every primary candle.
    ['(t,e,i,r,n=!1,a,s=!1){for(let o=i.length-1;o>=0;o--){if(r[o]<=e&&i[o]>=t){const l=a&&e>a;if(s&&n)for(let c=0;c<i.length;c++){if(i[c]>=t&&i[c]<e)return c;if(i[c]>=e)break}if(l&&n&&!s)for(let c=0;c<i.length;c++){if(i[c]>=t&&i[c]<e)return c;if(i[c]>=e)break}return o}if(r[o]<t)break}return-1}',
      '(t,e,i,r,n=!1,a,s=!1){let l=0,h=r.length;for(;l<h;){const m=l+Math.floor((h-l)/2);r[m]<=e?l=m+1:h=m}const o=l-1;if(o<0||i[o]<t)return-1;if(n&&(s||a&&e>a)){l=0,h=i.length;for(;l<h;){const m=l+Math.floor((h-l)/2);i[m]<t?l=m+1:h=m}if(l<i.length&&i[l]<e)return l}return o}'],
    ['const R=[];for(let M=0;M<j.length;M++){',
      'const R=[];let __otFirst=0,__otEnd=j.length;for(;__otFirst<__otEnd;){const __otMid=__otFirst+Math.floor((__otEnd-__otFirst)/2);j[__otMid]<V?__otFirst=__otMid+1:__otEnd=__otMid}for(let M=__otFirst;M<j.length;M++){'],
  ]
  const timeReplacements=[[
    'if(!(t instanceof y))return null;const i=e?.data;',
    'if(t!==void 0&&t===e?.pine?.time)return"time";if(t!==void 0&&t===e?.pine?.time_close)return"closeTime";if(!(t instanceof y))return null;const i=e?.data;',
  ]]
  const oldMarker = [previousMarker, previousMarker.replace('OpenTrading', 'Heimdall')].find(value => original.startsWith(value))
  let pristine = original
  const oldBroker = original.startsWith(brokerMarker)
  const oldFx=original.startsWith(fxMarker)
  const oldVarip=original.startsWith(varipMarker)
  const oldSeed=original.startsWith(seedMarker)
  const oldRequest=original.startsWith(requestMarker)
  const oldLibrary=original.startsWith(libraryMarker)
  const oldPrice=original.startsWith(priceMarker)
  const oldInterval=original.startsWith(intervalMarker)
  const oldFootprint=original.startsWith(footprintMarker)
  const oldIdentity=original.startsWith(identityMarker)
  const oldRisk=original.startsWith(riskMarker)
  const oldEvent=original.startsWith(eventMarker)
  const current=original.startsWith(marker),oldArray=original.startsWith(arrayMarker),oldIndexed=original.startsWith(indexedMarker),oldClose=original.startsWith(closeMarker),oldCompiler=original.startsWith(compilerMarker),compiled=current||oldArray||oldIndexed||oldClose||oldCompiler
  if (compiled || oldEvent || oldRisk || oldIdentity || oldFootprint || oldMarker || oldBroker || oldFx || oldVarip || oldSeed || oldRequest || oldLibrary || oldPrice || oldInterval) {
    pristine = original.slice(current ? marker.length : oldArray ? arrayMarker.length : oldIndexed ? indexedMarker.length : oldClose ? closeMarker.length : oldCompiler ? compilerMarker.length : oldEvent ? eventMarker.length : oldRisk ? riskMarker.length : oldIdentity ? identityMarker.length : oldFootprint ? footprintMarker.length : oldInterval ? intervalMarker.length : oldPrice ? priceMarker.length : oldLibrary ? libraryMarker.length : oldRequest ? requestMarker.length : oldSeed ? seedMarker.length : oldVarip ? varipMarker.length : oldFx ? fxMarker.length : oldBroker ? brokerMarker.length : oldMarker.length)
    if(current)for(const [from,to] of [...timeReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify request timestamp patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(current||oldArray)for(const [from,to,previous] of [...arrayReplacements].reverse()){
      const applied=pristine.includes(to)?to:previous
      if(pristine.split(applied).length!==2)throw new Error(`Cannot verify shared array helper patch: ${name}`)
      pristine=pristine.replace(applied,from)
    }
    if(current||oldArray||oldIndexed)for(const [from,to] of [...requestReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify request rollback/index patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(current||oldArray||oldIndexed||oldClose)for(const [from,to] of [...closeReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify strategy close binding patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(compiled)for(const [from,to] of [...compilerReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify strategy risk compiler patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(compiled||oldEvent)for(const [from,to] of [...eventReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify strategy event patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(compiled||oldEvent||oldRisk)for(const [from,to] of [...riskReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify strategy risk patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(compiled||oldEvent||oldRisk||oldIdentity)for(const [from,to] of [...identityReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify request identity patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    if(compiled||oldEvent||oldRisk||oldIdentity||oldFootprint)for(const [from,to] of [...footprintReplacements].reverse()){
      if(pristine.split(to).length!==2)throw new Error(`Cannot verify footprint patch: ${name}`)
      pristine=pristine.replace(to,from)
    }
    for (const [from,to,count=1] of (oldMarker ? replacements.slice(0,2) : oldBroker ? replacements.slice(0,5) : oldFx ? replacements.slice(0,10) : oldVarip ? replacements.slice(0,12) : oldSeed ? replacements.slice(0,13) : oldRequest ? replacements.slice(0,16) : oldLibrary ? replacements.slice(0,-6) : oldPrice ? replacements.slice(0,-5) : replacements)) {
      if (pristine.split(to).length !== count+1) throw new Error(`Cannot verify installed patch: ${name}`)
      pristine = pristine.split(to).join(from)
    }
  }
  if (crypto.createHash('sha256').update(pristine).digest('hex') !== expected) throw new Error(`Unexpected upstream bytes: ${name}`)
  let patched = pristine
  for (const [from, to, count=1] of replacements) {
    if (patched.split(from).length !== count+1) throw new Error(`Patch must match ${count} time(s): ${name}`)
    patched = patched.split(from).join(to)
  }
  for(const [from,to] of footprintReplacements){
    if(patched.split(from).length!==2)throw new Error(`Footprint patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of identityReplacements){
    if(patched.split(from).length!==2)throw new Error(`Request identity patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of riskReplacements){
    if(patched.split(from).length!==2)throw new Error(`Strategy risk patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of eventReplacements){
    if(patched.split(from).length!==2)throw new Error(`Strategy event patch must match once: ${name}: ${from}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of compilerReplacements){
    if(patched.split(from).length!==2)throw new Error(`Strategy risk compiler patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of closeReplacements){
    if(patched.split(from).length!==2)throw new Error(`Strategy close binding patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of requestReplacements){
    if(patched.split(from).length!==2)throw new Error(`Request rollback/index patch must match once: ${name}: ${from}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of arrayReplacements){
    if(patched.split(from).length!==2)throw new Error(`Shared array helper patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  for(const [from,to] of timeReplacements){
    if(patched.split(from).length!==2)throw new Error(`Request timestamp patch must match once: ${name}`)
    patched=patched.replace(from,to)
  }
  if (original !== marker + patched) {
    fs.writeFileSync(file, marker + patched)
    console.log('Applied PineTS broker corrections:', fileURLToPath(file))
  }
}
