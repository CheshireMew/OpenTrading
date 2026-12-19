// One bounded computation, managed by the existing Windows worker owner.
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {deflateRawSync,inflateRawSync} from 'node:zlib'
const bytes=[]
for await(const chunk of process.stdin)bytes.push(chunk)
try{
  let input=Buffer.concat(bytes)
  if(process.argv.includes('--managed')){if(input[0]!==49)throw Error('Missing worker owner');input=input.subarray(1)}
  const payload=JSON.parse(input.toString('utf8'))
  const previous=payload.minuteSeed
  delete payload.minuteSeed
  if(previous){
    const raw=inflateRawSync(Buffer.from(previous.data,'base64'),{maxOutputLength:16*1024*1024})
    previous.data=new Float64Array(raw.buffer,raw.byteOffset,raw.byteLength/8)
  }
  const minuteCache={value:previous}
  const frame=await runTechnicalComputation(payload,{hash:async()=>'',minuteCache})
  const seed=minuteCache.value
  if(seed&&seed!==previous){
    frame.minuteSeed={...seed,data:deflateRawSync(seed.data,{level:1}).toString('base64')}
  }
  process.stdout.write('OPENTRADING_ALERT\t'+JSON.stringify(frame)+'\n')
}catch(error){process.stdout.write('OPENTRADING_ALERT\t'+JSON.stringify({error:error.message})+'\n');process.exitCode=1}
