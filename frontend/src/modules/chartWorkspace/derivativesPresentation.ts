import type { ChartDerivatives, DerivativesPoint } from './generatedContracts'

export const DERIVATIVES_CHARTS = [
  {title:'prices',keys:['spot_price','perp_price'],unit:'quote',type:'line'},
  {title:'oi',keys:['oi'],unit:'base',type:'line'},
  {title:'oi_notional',keys:['oi_notional'],unit:'quote',type:'line'},
  {title:'volumes',keys:['spot_volume','perp_volume'],unit:'quote',type:'bar'},
  {title:'delta',keys:['spot_delta','perp_delta'],unit:'quote',type:'bar'},
  {title:'cvd',keys:['spot_cvd','perp_cvd'],unit:'quote',type:'line'},
  {title:'funding',keys:['funding_pct'],unit:'%',type:'bar'},
  {title:'premium_pct',keys:['premium_pct'],unit:'%',type:'line'},
  {title:'basis_pct',keys:['basis_pct'],unit:'%',type:'line'},
  {title:'index_basis_pct',keys:['index_basis_pct'],unit:'%',type:'line'},
  {title:'official_basis_pct',keys:['official_basis_pct'],unit:'%',type:'line'},
  {title:'ratios',keys:['global_ratio','top_accounts','top_positions'],unit:'ratio',type:'line'},
  {title:'taker',keys:['perp_taker_ratio','taker_ratio'],unit:'ratio',type:'line'},
] as const

export function derivativeSeries(data:ChartDerivatives,key:string):[number,number|null][] {
  if(key==='funding_pct')return data.funding.filter(row=>row.time>data.window_start&&row.time<=data.as_of).map(row=>[row.time,row.rate_pct])
  const flow=/(?:_volume|_delta|_buy|_sell)$/.test(key)
  return data.points.filter(row=>(flow?row.time>data.window_start:row.time>=data.window_start)&&row.time<=data.as_of).map(row=>{
    const value=row[key as keyof DerivativesPoint]
    return [row.time,typeof value==='number'&&Number.isFinite(value)?value:null]
  })
}

export function localHourInput(time:number) {
  const date=new Date(time)
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}T${String(date.getHours()).padStart(2,'0')}:00`
}
