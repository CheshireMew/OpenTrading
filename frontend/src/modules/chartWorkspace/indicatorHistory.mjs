export const INDICATOR_CONTEXT_BARS=500
export const INDICATOR_RIGHT_PADDING=128
export const historyIndex=(rows,time)=>{let low=0,high=rows.length;while(low<high){const middle=(low+high)>>>1;if(rows[middle].time<time)low=middle+1;else high=middle}return low}
const fields=['time','open','high','low','close','volume','closed','closeTime']
export const sameHistoryBar=(left,right)=>left&&right&&fields.every(field=>left[field]===right[field])
export function indicatorHistoryWindow(rows,range,warmup=0){
  if(!rows.length)return {rows:[],from:0,to:0,missing:0,live:false}
  const left=Number.isFinite(range?.left)?range.left:rows[Math.max(0,rows.length-200)].time
  const right=Number.isFinite(range?.right)?range.right:rows.at(-1).time
  const first=Math.min(rows.length-1,historyIndex(rows,left)),last=Math.min(rows.length-1,historyIndex(rows,right))
  const before=Math.max(INDICATOR_CONTEXT_BARS,warmup+INDICATOR_RIGHT_PADDING),from=Math.max(0,first-before),to=Math.min(rows.length,last+INDICATOR_RIGHT_PADDING+1)
  return {rows:rows.slice(from,to),from,to,first,last,missing:Math.max(0,before-first),live:to===rows.length,left,right}
}
