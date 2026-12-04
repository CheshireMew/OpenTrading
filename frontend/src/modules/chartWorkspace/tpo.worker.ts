import {buildTpoProfiles} from './tpo.mjs'
self.onmessage=({data})=>{try{postMessage({id:data.id,result:buildTpoProfiles(data.bars,data.info,data.settings,data.runtime)})}catch(error){postMessage({id:data.id,error:error instanceof Error?error.message:String(error)})}}
