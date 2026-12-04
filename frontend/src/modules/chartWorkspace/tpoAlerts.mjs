import {tpoSettings,tpoPeriodWindow,tpoWindowForBar,tpoSourceTimeframe,tpoLevels,buildTpoProfiles,tpoTouchBars} from './tpo.mjs'
import {periodDuration,hasTradingSessions,supportsTimeframe} from './intervals.mjs'

export const tpoAlertLevels=['Poc','Vah','Val','PoorHigh','PoorLow','SinglePrints']
const finite=value=>typeof value==='number'&&Number.isFinite(value)
const epoch=value=>Number.isSafeInteger(value)&&value>=0
const gap=()=>Error('TPO 分布的源行情不完整，未推进警报进度；请恢复历史行情后重试')
const sessionKeys=['start','end']
export function normalizeTpoAlertSettings(value){
  if(!value||!tpoAlertLevels.includes(value.level??'Poc')||!['chart','periodic','session'].includes(value.origin??'chart'))throw Error('TPO 警报设置无效')
  const timezone=value.timezone??'Etc/UTC'
  if(typeof timezone!=='string'||timezone.length>100)throw Error('TPO 时区无效')
  try{new Intl.DateTimeFormat('en',{timeZone:timezone})}catch{throw Error('TPO 时区无效')}
  const sessions=value.sessions??[{start:570,end:960}]
  if(!Array.isArray(sessions)||!sessions.length||sessions.length>5||sessions.some(part=>!part||sessionKeys.some(key=>!Number.isInteger(part[key])||part[key]<0||part[key]>(key==='start'?1439:1440))))throw Error('TPO 交易时段无效')
  if(!Number.isInteger(value.ticksPerRow)||value.ticksPerRow<1||value.ticksPerRow>1e9)throw Error('TPO 警报需要固定的每行跳数')
  const settings=tpoSettings({...value,rowSize:'manual'}),result={origin:value.origin??'chart',level:value.level??'Poc',timezone}
  for(const key of ['periodCount','periodUnit','blockSize','ticksPerRow','valueAreaPct','ibBlocks','session'])result[key]=settings[key]
  result.sessions=sessions.map(part=>({start:part.start,end:part.end}))
  for(const kind of tpoAlertLevels)result['extend'+kind]=settings['extend'+kind]
  result.splits=settings.splits;result.merges=settings.merges
  if(result['extend'+result.level]==='none')throw Error('请先启用所选 TPO 价位的延伸')
  return result
}
export function tpoAlertSettings(value){
  const settings=normalizeTpoAlertSettings(value),flat={...settings,rowSize:'manual',sessionCount:settings.sessions.length}
  settings.sessions.forEach((part,index)=>sessionKeys.forEach(key=>{const edge=key==='start'?'Start':'End',minute=part[key];flat[`session${index+1}${edge}Hour`]=Math.floor(minute/60);flat[`session${index+1}${edge}Minute`]=minute%60}))
  return tpoSettings(flat)
}
export function captureTpoAlertSettings(value,timezone,ticksPerRow,origin='chart'){
  const settings=tpoSettings(value),sessions=Array.from({length:settings.sessionCount},(_,i)=>({start:settings[`session${i+1}StartHour`]*60+settings[`session${i+1}StartMinute`],end:settings[`session${i+1}EndHour`]*60+settings[`session${i+1}EndMinute`]}))
  const extensions=Object.fromEntries(tpoAlertLevels.map(kind=>['extend'+kind,settings['show'+kind]?settings['extend'+kind]:'none']))
  const level=tpoAlertLevels.find(kind=>extensions['extend'+kind]!=='none')
  return level?normalizeTpoAlertSettings({...settings,...extensions,sessions,timezone,ticksPerRow,origin,level}):undefined
}
export function validateTpoCheckpoint(value,{symbol,signature,through}={}){
  if(!value||value.version!==1||typeof value.symbol!=='string'||!value.symbol||value.symbol.length>160||typeof value.signature!=='string'||!value.signature||value.signature.length>100000||![value.through,value.profileThrough,value.pendingFrom].every(epoch)||value.profileThrough>value.through||value.pendingFrom>value.through||!Array.isArray(value.levels)||value.levels.length>50000)throw Error('TPO 检查进度无效，请重新保存警报')
  const ids=new Set()
  for(const level of value.levels){if(!level||typeof level.id!=='string'||!level.id||level.id.length>300||ids.has(level.id)||!finite(level.price)||level.upper!=null&&(!finite(level.upper)||level.upper<level.price)||!epoch(level.start)||level.start>value.through)throw Error('TPO 延伸价位无效，请重新保存警报');ids.add(level.id)}
  if(symbol!=null&&value.symbol!==symbol||signature!=null&&value.signature!==signature||through!=null&&value.through!==through)throw Error('TPO 参数或检查进度已改变，请重新保存警报')
  return value
}

function mergeRanges(ranges){
  const result=[]
  for(const part of ranges.sort((a,b)=>a.start-b.start||a.end-b.end)){
    if(!epoch(part.start)||!epoch(part.end)||part.end<=part.start)throw gap()
    const last=result.at(-1);if(last&&part.start<=last.end)last.end=Math.max(last.end,part.end);else result.push({...part})
  }
  return result
}
function covers(from,to,ranges){let cursor=from;for(const part of ranges){if(part.start>cursor)break;cursor=Math.max(cursor,part.end);if(cursor>=to)return true}return cursor>=to}

/** Read only closed source blocks. Verified sparse/closed intervals carry no price. */
async function sourceHistory(read,info,timeframe,from,to){
  const bars=[],proof=[],step=periodDuration(timeframe);let cursor=from
  while(cursor<to){
    const end=Math.min(to,cursor+1000*step),page=await read({symbol:info.id,timeframe,start:cursor,end,limit:1000})
    if(page.symbol?.id!==info.id||page.timeframe!==timeframe||!Array.isArray(page.bars)||page.symbol.close_only)throw Error('TPO 源行情无效')
    const batch=page.bars.filter(bar=>bar.closed&&bar.closeTime<=end),coverage=page.replay_coverage
    if(batch.length>1000)throw gap()
    const upper=page.bars.length>=1000&&batch.length?Math.min(end,batch.at(-1).closeTime):end
    const nonTrading=mergeRanges([...(coverage?.non_trading_ranges??[])])
    // One unclosed block at the request boundary is expected. Missing closed
    // blocks, including an entire absent profile, must never advance a rule.
    const missing=coverage?.missing_ranges??[]
    const tail=missing.filter(part=>part.end===end&&part.end-part.start<step&&part.start>=(batch.at(-1)?.closeTime??cursor)&&(hasTradingSessions(info)?finite(coverage.next_start)&&coverage.next_start<=end:part.start===Math.floor(end/step)*step))
    if(coverage?.complete===false&&(!missing.length||missing.some(part=>!tail.includes(part))))throw gap()
    if(hasTradingSessions(info)&&!coverage)throw gap()
    let previous=bars.at(-1),position=cursor
    const sparse=coverage?.complete===true&&coverage.sparse===true
    for(const bar of batch){
      if(![bar.time,bar.closeTime,bar.open,bar.high,bar.low,bar.close,bar.volume??0].every(finite)||bar.closeOnly||bar.time<cursor||bar.time>=end||bar.closeTime<=bar.time||bar.high<Math.max(bar.open,bar.close)||bar.low>Math.min(bar.open,bar.close)||(bar.volume??0)<0||previous&&bar.time<previous.closeTime)throw gap()
      if(bar.time>position){if(sparse)proof.push({start:position,end:bar.time});else if(!covers(position,bar.time,nonTrading))throw gap()}
      position=bar.closeTime;previous=bar
    }
    if(position<upper){
      if(sparse)proof.push({start:position,end:upper})
      else if(!covers(position,upper,nonTrading)&&!(upper===end&&(covers(position,end,mergeRanges([...nonTrading,...tail]))||!hasTradingSessions(info)&&end-position<step&&position===Math.floor(end/step)*step)))throw gap()
    }
    proof.push(...nonTrading);bars.push(...batch)
    if(bars.length>200000)throw Error('TPO 警报需要超过 200000 根源行情，请缩短初始历史或使用更大的时间块')
    const next=page.bars.length>=1000?batch.at(-1)?.closeTime:end
    if(!next||next<=cursor)throw gap();cursor=next
  }
  return {bars,nonTrading:mergeRanges(proof)}
}

export async function computeTpoAlerts(payload,spec,after){
  const saved=normalizeTpoAlertSettings(spec.tpo),settings=tpoAlertSettings(saved),info=payload.symbol,parents=payload.bars,through=parents.at(-1)?.closeTime
  if(info.close_only||!parents.length||parents.some(bar=>bar.closeOnly||!bar.closed||!epoch(bar.time)||!epoch(bar.closeTime)||bar.closeTime<=bar.time||![bar.open,bar.high,bar.low,bar.close].every(finite)||bar.high<Math.max(bar.open,bar.close)||bar.low>Math.min(bar.open,bar.close)))throw Error('TPO 警报需要已收盘的标准 OHLC 行情')
  const signature=JSON.stringify([spec.timeframe,saved]),previous=payload.checkpoint==null?undefined:validateTpoCheckpoint(payload.checkpoint,{symbol:info.id,signature,through:after})
  if(previous&&through<=previous.through)throw Error('TPO 检查时间没有前进')
  const read=async query=>{
    if(payload.readTpoPage)return payload.readTpoPage(query)
    const response=await fetch(payload.api+'/replay/bars?'+new URLSearchParams(Object.entries(query).map(([key,value])=>[key,String(value)])))
    const data=await response.json();if(!response.ok)throw Error(data.detail??'TPO 源行情加载失败');return data
  }
  const sourceTf=tpoSourceTimeframe(info,settings)
  if(info.timeframes&&!supportsTimeframe(info,sourceTf))throw Error('该品种不支持 TPO 时间块的源周期')
  let from=previous?.pendingFrom??tpoPeriodWindow(tpoPeriodWindow(parents[0].time,settings,saved.timezone).from-1,settings,saved.timezone).from
  // A merge refers to the previous observed profile, possibly across a holiday.
  // Resolve that anchor from real observations rather than assuming yesterday.
  if(!previous&&saved.merges.length){
    const boundary=Math.min(saved.merges[0],through),page=await read({symbol:info.id,timeframe:sourceTf,end:boundary,limit:1}),bar=page.bars?.at(-1)
    if(page.symbol?.id!==info.id||page.timeframe!==sourceTf||!bar?.closed||bar.closeTime>boundary)throw gap()
    from=Math.min(from,tpoWindowForBar(bar,settings,saved.timezone)?.from??tpoPeriodWindow(bar.time,settings,saved.timezone).from)
  }
  const source=await sourceHistory(read,info,sourceTf,from,through)
  if(['pre','post'].includes(settings.session)&&!source.bars.some(bar=>bar.sessionType===settings.session))throw Error('该数据源尚未提供所选盘前或盘后行情')
  const built=buildTpoProfiles(source.bars,info,settings,{cutoff:through,timezone:saved.timezone,ticksPerRow:saved.ticksPerRow,nonTrading:source.nonTrading,replay:true})
  if(built.profiles.some(profile=>profile.to<=through&&!profile.complete))throw gap()
  // A newly merged session may not have a single closed block yet. Keep its
  // predecessor pending instead of briefly reviving that predecessor's levels.
  const blocked=new Set()
  for(const boundary of saved.merges)if(boundary<through&&!saved.splits.includes(boundary)&&!built.profiles.some(profile=>profile.windows.some(part=>part.from===boundary))){
    const predecessor=built.profiles.filter(profile=>profile.to<=boundary).at(-1)
    if(predecessor)blocked.add(predecessor.id)
  }
  const profiles=built.profiles.map(profile=>blocked.has(profile.id)?{...profile,complete:false}:profile)
  const active=new Map((previous?.levels??[]).filter(level=>![...blocked].some(id=>level.id.startsWith(id+':'))).map(level=>[level.id,{...level}])),profileThrough=previous?.profileThrough??0
  for(const level of tpoLevels(profiles.filter(profile=>profile.to>profileThrough),[],settings).filter(level=>level.kind===saved.level))active.set(level.id,{id:level.id,price:level.price,...(level.upper!=null?{upper:level.upper}:{}),start:level.from})
  if(active.size>50000)throw Error('TPO 未结束的延伸价位超过 50000 个，请重新保存并缩短初始历史')
  const observations=tpoTouchBars(source.bars,parents,{cutoff:through,replay:true}).sort((a,b)=>a.closeTime-b.closeTime||b.time-a.time),events=new Map(),untilTouch=saved['extend'+saved.level]==='untilTouch'
  const ordered=[...active.values()].sort((a,b)=>a.price-b.price),tree=(from,to)=>{if(from>=to)return;const index=(from+to)>>>1,left=tree(from,index),right=tree(index+1,to),level=ordered[index];return {level,left,right,max:Math.max(level.upper??level.price,left?.max??-Infinity,right?.max??-Infinity)}}
  const root=tree(0,ordered.length)
  const intersect=(node,bar,visit)=>{
    if(!node||node.max<bar.low)return
    intersect(node.left,bar,visit)
    if(node.level.price>bar.high)return
    if((node.level.upper??node.level.price)>=bar.low&&node.level.start<=bar.time&&active.has(node.level.id))visit(node.level)
    intersect(node.right,bar,visit)
  }
  // Coarse candles beginning before a profile completed cannot prove a later
  // touch. Finer source observations may prove it inside that same parent.
  for(const bar of observations){
    let first=0,last=parents.length
    while(first<last){const middle=(first+last)>>>1;if(parents[middle].closeTime<bar.closeTime)first=middle+1;else last=middle}
    const candidate=parents[first],parent=candidate&&bar.time>=candidate.time?candidate:undefined
    if(!parent&&bar.closeTime>parents[0].time)continue
    intersect(root,bar,level=>{
      // Previously saved levels have already been checked through `after`.
      if(previous&&bar.closeTime<=after&&level.start<=profileThrough)return
      if(untilTouch)active.delete(level.id)
      if(!parent||parent.closeTime<=after)return
      const id=level.id+':'+(parent.key??parent.time)
      events.set(id,{id,time:parent.closeTime,bar_time:parent.time,type:'tpo',title:spec.title||'TPO',message:saved.level+': '+level.price+(level.upper!=null?' – '+level.upper:''),price:level.price})
    })
  }
  const completed=profiles.filter(profile=>profile.complete),pending=profiles.filter(profile=>!profile.complete)
  const checkpoint={version:1,symbol:info.id,signature,through,profileThrough:Math.max(profileThrough,...completed.map(profile=>profile.to)),pendingFrom:pending.length?Math.min(...pending.map(profile=>profile.from)):profiles.at(-1)?.from??tpoPeriodWindow(through-1,settings,saved.timezone).from,levels:[...active.values()]}
  validateTpoCheckpoint(checkpoint)
  return {alerts:[...events.values()].sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id)),warnings:[],barCount:parents.length,sourceBarCount:source.bars.length,seed_start:spec.seed_start??parents[0].time,through,checkpoint,engine:'TPO',adapter:'opentrading-1',metadata:{kind:'tpo',settings:saved}}
}
