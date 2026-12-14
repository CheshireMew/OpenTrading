import { createChartCommands } from './chart'
import { documentCommand } from './documents'
import { alertCommand } from './alerts'
import { CommandError, current, ensure, type Controllers } from './types'

export function connectLocal(key:string, ctx:Controllers, connected:(state:boolean)=>void, failed:()=>void) {
  const socket = new WebSocket('ws://127.0.0.1:18761/tab')
  const session = {...ctx, active:()=>socket.readyState===WebSocket.OPEN && ctx.active()}
  const chartCommand = createChartCommands(session)
  let ready=false, busy=false
  socket.onopen = ()=>socket.send(JSON.stringify({token:key}))
  socket.onclose = ()=>{ connected(false); if(!ready)failed() }
  socket.onmessage = async event=>{
    let request
    try { request=JSON.parse(event.data) } catch { socket.close();return }
    if(!ready) {
      if(!request?.ready){socket.close();return}
      ready=true; connected(true);return
    }
    const {id,command,args}=request
    if(busy || !id || typeof command!=='string'){socket.close();return}
    busy=true
    try {
      current(session)
      const handler = command.startsWith('alert.') ? alertCommand :
        /^(watchlist|pine)\./.test(command) ? documentCommand : chartCommand
      const data=await handler(session,command,args)
      const message=JSON.stringify({id,ok:true,data})
      ensure(new TextEncoder().encode(message).length<16*1024*1024,'Reduce limit','too_large')
      if(session.active())socket.send(message)
      else if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({id,ok:false,error:{code:'unknown_result',message:'Chart deactivated'}}))
    } catch(cause) {
      const error = cause instanceof CommandError ? {code:cause.code,message:cause.message,...cause.details} :
        {code:(cause as {status?:number})?.status===409?'conflict':'failed',message:String(cause)}
      if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({id,ok:false,error}))
    } finally { busy=false }
  }
  return ()=>{ socket.close();connected(false) }
}
