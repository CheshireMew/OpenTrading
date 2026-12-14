import {openingCost,openingFillCost,orderReached,orderReference,type ExecutionCosts,type ExecutionLiquidity} from './executionCosts'
import type {MarginSettings} from './paperMargin'

export function roundToTick(price: number, minTick: unknown): number {
  const tick = Number(minTick) || 0.00000001
  return Number((Math.round(price / tick) * tick).toPrecision(12))
}

/** Plain decimal text keeps small contract sizes readable in inputs and labels. */
export function formatQuantity(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return ''
  const text = String(value)
  if (!/[eE]/.test(text)) return text
  const [coefficient, exponent] = text.toLowerCase().split('e')
  const negative = coefficient!.startsWith('-'), unsigned = coefficient!.replace('-', '')
  const [integer, fraction = ''] = unsigned.split('.')
  const digits = integer! + fraction, point = integer!.length + Number(exponent)
  const decimal = point <= 0 ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length ? digits + '0'.repeat(point - digits.length)
      : digits.slice(0, point) + '.' + digits.slice(point)
  return (negative ? '-' : '') + decimal
}

/** Round down to whole contract steps without binary floating point dust. */
export function quantityAtPercent(available: number, percent: number, step: number): number {
  if (!Number.isFinite(available) || available <= 0 || !Number.isFinite(percent) || percent <= 0) return 0
  if (percent >= 100) return available
  if (!Number.isFinite(step) || step <= 0) step = 0.00000001
  const total = formatQuantity(available), increment = formatQuantity(step)
  const decimals = (text: string) => text.split('.')[1]?.length ?? 0
  const scale = Math.max(decimals(total), decimals(increment))
  const units = (text: string) => BigInt(text.replace('.', '')) * 10n ** BigInt(scale - decimals(text))
  const lot = units(increment), amount = units(total) * BigInt(Math.round(percent * 100)) / 10_000n / lot * lot
  const digits = amount.toString().padStart(scale + 1, '0')
  return Number(scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits)
}

export function quantityPercent(quantity: number, available: number): number {
  return Number.isFinite(quantity) && available > 0
    ? Math.round(Math.max(0, Math.min(100, quantity / available * 100)) * 100) / 100 : 0
}

/** Convert a quote-currency budget into base units without exceeding the budget. */
export function quantityForAmount(amount: number, price: number, step = 0.00000001,pointValue=1): number {
  price*=pointValue
  if (![amount, price].every(value => Number.isFinite(value) && value > 0)) return 0
  if (!Number.isFinite(step) || step <= 0) step = 0.00000001
  const decimal = (value: number) => {
    const [whole, fraction = ''] = formatQuantity(value).split('.')
    return { units: BigInt(whole! + fraction), scale: fraction.length }
  }
  const budget = decimal(amount), rate = decimal(price), lot = decimal(step)
  const count = budget.units * 10n ** BigInt(rate.scale + lot.scale)
    / (rate.units * lot.units * 10n ** BigInt(budget.scale))
  const digits = (count * lot.units).toString().padStart(lot.scale + 1, '0')
  const quantity = Number(lot.scale ? digits.slice(0, -lot.scale) + '.' + digits.slice(-lot.scale) : digits)
  return Number.isFinite(quantity) ? quantity : 0
}

/** Invert the same monotone cost function used by reservations and execution. */
export function quantityForOrder(amount:number,side:1|-1,kind:'market'|'limit'|'stop',price:number,current:number,costs:ExecutionCosts,margin:MarginSettings,step=0.00000001,liquidity?:ExecutionLiquidity,pointValue=1){
  const reference=costs.mode==='book'&&kind!=='market'?price:orderReference(kind,side,price,current,costs)
  const fee=kind==='limit'&&!orderReached(kind,side,price,current,costs)?costs.maker:costs.taker
  if(![amount,reference].every(value=>Number.isFinite(value)&&value>0))return 0
  let low=0,high=amount*margin.leverage/(reference*pointValue)
  const required=(quantity:number)=>{
    if(costs.mode==='book'&&kind==='market'){
      const plan=liquidity?.plan(side,quantity)
      return plan?openingFillCost(current,plan.execution.price,side,quantity,margin.leverage,margin.mode==='cross',costs.taker,pointValue):Infinity
    }
    return openingCost(reference,side,quantity,costs,margin.leverage,margin.mode==='cross',costs.mode==='book'?costs.taker:fee,kind==='limit',pointValue)
  }
  if(!Number.isFinite(high))return 0
  if(required(high)<=amount)low=high
  else for(let count=0;count<64;count++){const mid=(low+high)/2;if(required(mid)<=amount)low=mid;else high=mid}
  return quantityForAmount(low,1,step)
}

export function sizeTrade(input: {
  amount: number; side: 1 | -1; kind: 'market' | 'limit' | 'stop'; price: number; current: number
  position?: { side: 1 | -1 }; costs: ExecutionCosts; margin: MarginSettings
  minContract: unknown; pointValue: number; liquidity?: ExecutionLiquidity
}) {
  const { amount, side, kind, price, current, position, costs, margin, liquidity, pointValue } = input
  const step = Number(input.minContract)
  return position?.side === -side
    ? quantityForAmount(amount, price, step, pointValue)
    : quantityForOrder(amount, side, kind, price, current, costs, margin, step, liquidity, pointValue)
}
