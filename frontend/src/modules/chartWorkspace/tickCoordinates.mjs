/** Project the same trade position after changing the tick count. */
export function tickPointLogical(keys,point){
  const parse=key=>/^tick:(\d+):(\d+):(1|10|100|1000)$/.exec(key??'')
  const origin=parse(point?.barKey),first=parse(keys?.[0]),last=parse(keys?.at(-1))
  if(!origin||!first||!last)return undefined
  const trade=2n*BigInt(origin[2])+BigInt(origin[3])-1n
  let low=0,high=keys.length-1
  while(low<high){const middle=Math.ceil((low+high)/2),row=parse(keys[middle]);if(!row)return undefined;if(2n*BigInt(row[2])<=trade)low=middle;else high=middle-1}
  const row=parse(keys[low]),count=Number(row[3]),center=2n*BigInt(row[2])+BigInt(row[3])-1n
  return low+Number(trade-center)/(2*count)+(Number.isFinite(point.barOffset)?point.barOffset:0)*Number(origin[3])/count
}
