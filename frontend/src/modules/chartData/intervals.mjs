/** Exchange/source intervals are independent of the chart's display timezone. */
export const customIntervalLimits={s:299,m:1440,h:24,d:365,w:52,M:12}
export const tickTimeframes=['1T','10T','100T','1000T']
export const isTickTimeframe=value=>typeof value==='string'&&tickTimeframes.includes(value)
export function backendTimeframe(value){
  if(/^[1-9]\d*t$/i.test(String(value).trim()))return String(value).trim().toUpperCase()
  const text=String(value).trim(),match=/^(\d+)?([smhdwMSHDW]?)$/.exec(text)
  if(!match)return text
  const number=Number(match[1]||1),unit=match[2]||'m'
  if(!Number.isSafeInteger(number)||number<=0)return text
  const normalized=unit==='M'?'M':unit.toLowerCase()
  return normalized==='m'&&number%60===0?`${number/60}h`:`${number}${normalized}`
}
export function velaTimeframe(value){
  const tf=backendTimeframe(value),match=/^(\d+)([smhdwM])$/.exec(tf)
  if(isTickTimeframe(tf))return tf
  if(!match)return value
  const [,number,unit]=match
  return unit==='s'?number+'S':unit==='m'?number:unit==='h'?String(Number(number)*60):number==='1'?({d:'D',w:'W',M:'M'})[unit]:number+({d:'D',w:'W',M:'M'})[unit]
}
export function supportsTimeframe(info,value){
  const tf=backendTimeframe(value)
  if(!info)return false
  if(isTickTimeframe(tf))return info.timeframes.includes(tf)||Array.isArray(info.metadata?.tick_timeframes)&&info.metadata.tick_timeframes.includes(tf)
  if(info.timeframes.includes(tf)||info.timeframes.includes(value))return true
  const match=/^([1-9]\d*)([smhdwM])$/.exec(tf),limits=info.metadata?.custom_timeframes
  return !!match&&Number(match[1])<=Number(limits?.[match[2]]??0)
}
export function hasTradingSessions(info){return ['index','fx','commodity','stock','etf'].includes(info.market)&&!(info.exchange==='binance'&&info.metadata?.price_basis==='reference_index')}
export function candleOffset(info, timeframe) {
  return Number(info?.metadata?.candle_offset_ms?.[timeframe]) || 0
}

export function replaySourceTimeframe(info){return info.timeframes.includes('1s')?'1s':info.timeframes.includes('1m')?'1m':'1d'}
export function periodDuration(value){
  const tf=backendTimeframe(value),match=/^(\d+)([smhdwM])$/.exec(tf)
  if(!match)throw new Error('Unsupported interval: '+value)
  return Number(match[1])*({s:1000,m:60000,h:3600000,d:86400000,w:604800000,M:31*86400000})[match[2]]
}
export function periodStart(time,value,offset=0,sessionStart,sessionEnd){
  const tf=backendTimeframe(value)
  if(tf.endsWith('M')){
    const date=new Date(time),count=Number(tf.slice(0,-1)),month=date.getUTCFullYear()*12+date.getUTCMonth(),first=month-Math.floor(month%count)
    return Date.UTC(Math.floor(first/12),first%12,1)
  }
  const size=periodDuration(tf)
  if(/[smh]$/.test(tf)){
    const day=Math.floor(time/86400000)*86400000
    const origin=Number.isFinite(sessionStart)?sessionStart:day+offset
    return Math.floor((time-origin)/size)*size+origin
  }
  const origin=tf.endsWith('w')?4*86400000:0
  return Math.floor((time-origin-offset)/size)*size+origin+offset
}
export function periodEnd(time,value,offset=0,sessionStart,sessionEnd){
  const tf=backendTimeframe(value),start=periodStart(time,tf,offset,sessionStart,sessionEnd)
  if(tf.endsWith('M')){const date=new Date(start);return Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+Number(tf.slice(0,-1)),1)}
  const end=start+periodDuration(tf)
  if(/[smh]$/.test(tf))return Math.min(end,Number.isFinite(sessionEnd)?sessionEnd:Math.floor(time/86400000)*86400000+86400000+offset)
  return end
}
