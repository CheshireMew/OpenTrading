import {historyIndex as at} from './indicatorHistory.mjs'

// Calendar indicators can have hundreds of thousands of minute inputs per
// window. Keep their time-based output, not another Pine runtime per pan.
// Drawings that depend on bar_index must stay in their original context.
export function timePlots(model){
  return model?.series?.length>0&&model.series.every(s=>s.kind==='line'&&s.points)&&
    !(model.labels??[]).some(l=>l.xloc!=='bar_time')&&
    !(model.lines??[]).some(l=>l.xloc!=='bar_time'||l.y1!==l.y2||l.extend!=='none')&&
    !['boxes','polylines','linefills','trades','fills','backgrounds','barColors'].some(key=>model[key]?.length)
}

// Prefer the live calculation on overlaps. A window's warm-up is input,
// never a replacement for a fully calculated neighbour.
export function plotWindows(entries,rows){
  const windows=[]
  let right=rows.length
  const ready=[...entries].filter(e=>e.timeline&&e.model).sort((a,b)=>
    Number(b.live)-Number(a.live)||b.rows.at(-1).time-a.rows.at(-1).time||a.readyFrom-b.readyFrom)
  for(const entry of ready){
    const start=at(rows,entry.readyFrom)
    const end=Math.min(right,at(rows,entry.rows.at(-1).time)+1)
    if(start>=end)continue
    windows.unshift({entry,start,end})
    right=start
  }
  return windows
}

// Fill from the most recent visible bars backwards. A zoom can span several
// previously visited regions with a gap between them.
export function missingWindow(windows,first,last){
  let next=last+1
  for(let i=windows.length-1;i>=0;i--){
    const {start,end}=windows[i]
    if(start>=next)continue
    if(end<next)return {first:Math.max(end,first),last:next-1}
    next=start
    if(next<=first)return
  }
  return {first,last:next-1}
}

export function joinPlots(windows,rows){
  const last=windows.at(-1).entry.model
  if(windows.length===1)return last
  const series=last.series.map(item=>({...item,points:[]}))
  const labels=[],lines=[]
  // Vela indexes every series from one anchor. Preserve one slot per chart
  // bar, even when the user jumps across an interval never requested.
  const head=at(rows,windows[0].entry.model.anchorTime)
  let cursor=head
  for(const {entry,end} of windows){
    // Keep any earlier points already drawn while waiting for another pan.
    // Never let them overwrite a neighbouring window with its full lookback.
    const model=entry.model,start=Math.max(cursor,at(rows,model.anchorTime))
    const from=rows[start].time,to=rows[end]?.time??Infinity
    const prefix=entry.live?'':'past:'+from+':'
    for(const [i,item] of series.entries()){
      const input=model.series[i]?.points
      if(!input||model.series[i].id!==item.id)return last
      let j=at(input,from)
      for(let k=cursor;k<end;k++){
        const time=rows[k].time
        if(k>=start&&input[j]?.time===time)item.points.push(input[j++])
        else item.points.push({time,value:null})
      }
    }
    for(const label of model.labels??[]){
      if(label.x>=from&&label.x<to)labels.push({...label,id:prefix+label.id})
    }
    for(const line of model.lines??[]){
      if(line.x2<=from||line.x1>=to)continue
      const previous=lines.at(-1)
      const continued=previous&&previous.y1===line.y1&&
        (previous.x1===line.x1||previous.x2===from&&line.x1===from)
      if(continued)lines.pop()
      lines.push({...line,id:prefix+line.id,x1:continued?previous.x1:line.x1,x2:Math.min(to,line.x2)})
    }
    cursor=end
  }
  return {...last,anchorTime:rows[head].time,series,labels,lines}
}
