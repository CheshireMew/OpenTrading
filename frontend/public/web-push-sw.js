// Push-only worker: the application and market data keep their normal network behavior.
self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()) })
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()) })
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let data
    try { data=event.data?.json() } catch { return }
    if (!data?.id || !data.ruleId || typeof data.title !== 'string') return
    await self.registration.showNotification(data.title,{body:data.body||data.symbol||'',tag:data.kind==='technical'?'opentrading-technical:'+data.id:'opentrading-price:'+data.ruleId,
      icon:'/opentrading.svg',data:{id:data.id,symbol:data.symbol},timestamp:data.time})
    for (const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})) client.postMessage({type:'opentrading:push',id:data.id})
  })())
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil((async()=>{
    const url=new URL('/',self.location.origin)
    if (typeof event.notification.data?.symbol === 'string')url.searchParams.set('symbol',event.notification.data.symbol)
    const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true})
    const client=clients.find(client=>new URL(client.url).origin===self.location.origin)
    if(client){await client.navigate(url.href);await client.focus()}
    else await self.clients.openWindow(url.href)
  })())
})
const deviceData = async (change) => new Promise((resolve,reject)=>{
  const opening=indexedDB.open('opentrading-browser-records')
  opening.onerror=()=>reject(opening.error)
  opening.onsuccess=()=>{
    const db=opening.result
    if(!db.objectStoreNames.contains('metadata')){db.close();resolve();return}
    const tx=db.transaction('metadata',change?'readwrite':'readonly'),store=tx.objectStore('metadata'),request=store.get('web-push-device')
    let result
    request.onsuccess=()=>{result=request.result;if(change&&result){result=change(result);store.put(result,'web-push-device')}}
    tx.oncomplete=()=>{db.close();resolve(result)};tx.onabort=()=>{db.close();reject(tx.error)}
  }
})
self.addEventListener('pushsubscriptionchange', event => {
  const renew=async()=>{
    const device=await deviceData();if(!device?.enabled||device.stopping||device.pushEnabled===false)return
    const options=await fetch('/api/v1/chart-workspace/push/options').then(response=>{if(!response.ok)throw Error('Push configuration unavailable');return response.json()})
    const key=options.publicKey.replace(/-/g,'+').replace(/_/g,'/')
    const subscription=event.newSubscription??await self.registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:Uint8Array.from(atob(key+'='.repeat((4-key.length%4)%4)),c=>c.charCodeAt(0))})
    const path='/api/v1/chart-workspace/push/devices/'+encodeURIComponent(device.id),headers={Authorization:'Bearer '+device.token,'Content-Type':'application/json'}
    const current=await fetch(path,{headers})
    if(!current.ok)throw Error('Push subscription unavailable')
    const state=await current.json()
    const response=await fetch(path,{method:'PUT',headers,body:JSON.stringify({expectedRevision:state.revision,subscription:subscription.toJSON(),rules:device.rules,acknowledged:[]})})
    if(!response.ok)throw Error('Push subscription renewal failed')
    const saved=await response.json()
    await deviceData(latest=>({...latest,publicKey:options.publicKey,revision:saved.revision}))
  }
  event.waitUntil(self.navigator?.locks?self.navigator.locks.request('opentrading:web-push',renew):renew())
})
