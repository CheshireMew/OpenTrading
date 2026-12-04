import { computed, ref, watch, watchEffect, type Ref } from 'vue'
import type { WorkspaceReplay } from './workspaceReplay'
import type { WorkspacePaper } from './workspacePaper'
import { isEntryTarget, type OrderKind, type OrderTarget, type Side, type OrderProtection } from './replayModel'
import { cw, formatNumber } from './locale'
import {executionFill,executionReference} from './executionCosts'

export type WorkspaceTradingTarget = Pick<WorkspaceReplay | WorkspacePaper,
  'account' | 'active' | 'loading' | 'symbol' | 'timeframe' | 'chart' | 'roundedPrice'>
export function createWorkspaceTradingOrders(deps: {
  target: Readonly<Ref<WorkspaceTradingTarget>>; replay: Pick<WorkspaceReplay, 'active' | 'now' | 'place' | 'error'>
  paper: () => Pick<WorkspacePaper, 'place' | 'error'> & Partial<Pick<WorkspacePaper, 'close'>>; beforeChange: () => void
}) {
const t = deps.target, r = deps.replay
const menu = ref<{price:number;y:number;quantity:number}>(), menuError = ref('')
const editing = ref<OrderTarget>(), editPrice = ref(''), editQuantity = ref(0), editError = ref(''), orderError = ref('')
const stamp = () => r.active.value ? r.now.value : Date.now()
const order = computed(() => t.value.account.position ?? t.value.account.pending ?? t.value.account.draft)
const quantityStep = computed(() => Number(t.value.symbol.value?.metadata?.mincontract) || 0.00000001)
const baseCurrency = computed(() => String(t.value.symbol.value?.metadata?.basecurrency ?? ''))
const estimate = (price:number,quantity?:number,target?:OrderTarget) => {
  const owner=target?t.value.account.exitOwner(target):undefined,value=owner??order.value
  if(!value)return 0
  const exit=owner?.exits.find(exit=>exit.target===target)
  const amount=quantity??value.quantity,limit=exit?exit.kind==='tp':t.value.account.exitKind(price)==='tp',side=-value.side as Side
  const reference=executionReference(price,side,value.costs)
  if(value===t.value.account.position)return t.value.account.estimateClose(amount,reference,limit)?.profit??0
  const point=t.value.account.pointValue
  const opening=executionFill('kind' in value&&value.kind==='market'?t.value.account.price:executionReference(value.price,value.side,value.costs),value.side,amount,value.costs,'kind' in value&&value.kind==='limit',point)
  const closing=executionFill(reference,side,amount,value.costs,limit,point)
  const fee='feeRate' in value?value.feeRate??0:'kind' in value&&value.kind==='limit'?value.costs?.maker??0:value.costs?.taker??0
  return ((closing.price-opening.price)*value.side*amount-opening.price*amount*fee-closing.price*amount*(limit?value.costs?.maker??0:value.costs?.taker??0))*point
}
const editOwner=computed(()=>editing.value?t.value.account.exitOwner(editing.value):undefined)
const editMax=computed(()=>editOwner.value?.quantity??0)
const editPartial=computed(()=>editing.value&&!isEntryTarget(editing.value)&&editOwner.value?.exits.find(exit=>exit.target===editing.value)?.quantity!==undefined)
async function place(side:Side,kind:OrderKind,price=t.value.account.price,protection:OrderProtection={}) {
  menu.value=undefined;orderError.value=''
  deps.beforeChange()
  const success=r.active.value?r.place(side,kind,price,protection):await deps.paper().place(side,kind,price,protection)
  if(!success)orderError.value=(r.active.value?r.error.value:deps.paper().error.value)||cw(t.value.account.lastError||'replayInvalidOrder')
  return success
}
async function reduce(quantity:number) {
  const position=t.value.account.position
  if(!position||t.value.loading.value)return false
  deps.beforeChange();orderError.value=''
  if(!Number.isFinite(quantity)||quantity<=0||quantity>position.quantity){orderError.value=cw('replayInvalidSize');return false}
  if(r.active.value){if(!t.value.account.close(stamp(),'manual',t.value.account.price,quantity)){orderError.value=cw(t.value.account.lastError||'replayInvalidOrder');return false}}
  else {
    const paper=deps.paper()
    if(paper.close){if(!await paper.close(quantity)){orderError.value=paper.error.value||cw('replayInvalidOrder');return false}}
    else t.value.account.close(stamp(),'manual',t.value.account.price,quantity)
  }
  return true
}
async function remove(target:OrderTarget) {
  if(t.value.loading.value)return
  deps.beforeChange();orderError.value=''
  if (target==='entry' && t.value.account.position) {
    await reduce(t.value.account.position.quantity)
  } else t.value.account.cancel(target,stamp())
}
function addExit(price:number) {
  menu.value=undefined
  const target=t.value.account.addExit(price,stamp())
  if(!target){orderError.value=cw('replayInvalidPrice');return}
  orderError.value=''
}
function openMenu(price:number,y:number){menu.value={price,y,quantity:order.value?.quantity??0};menuError.value=''}
function submitExitAt(){
  const value=menu.value
  if(!value)return
  if(!Number.isFinite(value.quantity)||value.quantity<=0||value.quantity>(order.value?.quantity??0)){menuError.value=cw('replayInvalidSize');return}
  if(!t.value.account.addExit(t.value.roundedPrice(value.price),stamp(),value.quantity)){menuError.value=cw('replayInvalidPrice');return}
  menu.value=undefined;orderError.value=''
}
function invalidPrice(target:OrderTarget) {
  if(t.value.account.lastError)return cw(t.value.account.lastError)
  const owner=t.value.account.exitOwner(target),exit=owner?.exits.find(exit=>exit.target===target)
  if(!exit || !owner)return cw('replayInvalidPrice')
  const above=(owner.side===1)===(exit.kind==='tp')
  return cw(above?'replayExitAbove':'replayExitBelow',{kind:cw(exit.kind==='tp'?'replayTP':'replaySL'),price:formatNumber('kind' in owner?owner.price:t.value.account.price,8)})
}
function openEditor(target:OrderTarget,price:number) {
  editing.value=target;editPrice.value=String(price);editError.value=''
  const exit=t.value.account.exitOwner(target)?.exits.find(exit=>exit.target===target)
  editQuantity.value=exit?.quantity??0
}
function applyPrice() {
  const target=editing.value,price=t.value.roundedPrice(Number(editPrice.value))
  if(!target)return
  if(isEntryTarget(target)){if(!t.value.account.move(target,price,stamp())){editError.value=invalidPrice(target);return}}
  else {
    const quantity=editPartial.value?editQuantity.value:undefined
    if(quantity!==undefined&&(!Number.isFinite(quantity)||quantity<=0||quantity>(editOwner.value?.quantity??0))){editError.value=cw('replayInvalidSize');return}
    if(!t.value.account.updateExit(target,price,quantity,stamp())){editError.value=invalidPrice(target);return}
  }
  orderError.value='';editing.value=undefined
}
function move(target: OrderTarget, price: number) {
  if (!t.value.account.move(target, price, stamp())) orderError.value = invalidPrice(target)
  else orderError.value = ''
}
const stopOrder = watch(order, (value, previous) => {
  if (value !== previous) { deps.beforeChange(); editing.value=undefined;menu.value=undefined;orderError.value='' }
})
const stopEditor = watchEffect(() => {
  const target=editing.value
  if(target&&(isEntryTarget(target)?!t.value.account.entryOrder(target):!t.value.account.exitOwner(target)))editing.value=undefined
})
return { order, menu, menuError, editing, editPrice, editQuantity, editError, orderError, quantityStep, baseCurrency, estimate, editPartial, editMax,
  place, reduce, remove, move, addExit, openMenu, submitExitAt, openEditor, applyPrice,
  dispose() { stopOrder(); stopEditor() } }
}
export type WorkspaceTradingOrders = ReturnType<typeof createWorkspaceTradingOrders>
