import { type Ref } from 'vue'
import { ReplayPacer } from './replayModel'

export function createPlayback(options: {
  active: Ref<boolean>; loading: Ref<boolean>; ended: Ref<boolean>; playing: Ref<boolean>
  speed: Ref<number>; now: Ref<number>; error: Ref<string>
  stepInterval: Ref<string>; sourceStep: Ref<string>
  busy(): boolean
  switchingView(): boolean
  advanceOne(): Promise<void>
  periodEnd(time: number, tf: string): number
  changed(): void
}) {
  const {active, loading, ended, playing, speed, now, error, stepInterval, sourceStep,
    advanceOne, periodEnd, changed} = options
  const clock = new ReplayPacer()
  clock.setSpeed(speed.value, performance.now())
  let stepBusy=false,cancelStep=false,stepSettled:Promise<void>=Promise.resolve()
  let playbackTimer: ReturnType<typeof setTimeout> | undefined
  function clearPlayback() { clearTimeout(playbackTimer);playbackTimer=undefined }
  function schedule() {
    clearPlayback()
    if (!playing.value || options.busy() || stepBusy || options.switchingView() || loading.value || !active.value || ended.value) return
    playbackTimer=setTimeout(()=>{playbackTimer=undefined;void advanceStep()},clock.delay(performance.now()))
  }
  function pause() { cancelStep=true;clearPlayback();clock.pause(performance.now());playing.value=false }
  function play() {
    if (!active.value || loading.value || ended.value) return
    error.value = '';playing.value = true
    if (!options.busy()) { clock.play(performance.now());schedule() }
  }
  function setSpeed(value: number) { clock.setSpeed(value, performance.now());speed.value = value;schedule() }
  async function advanceStep(){
    if(stepBusy||!active.value||loading.value||options.switchingView()||ended.value)return
    stepBusy=true;cancelStep=false;let done!:()=>void;stepSettled=new Promise(resolve=>{done=resolve})
    const tf=stepInterval.value==='source'?sourceStep.value:stepInterval.value,until=periodEnd(now.value,tf)
    try{do{const before=now.value;await advanceOne();if(now.value===before||error.value)break}while(now.value<until&&active.value&&!cancelStep&&!options.switchingView()&&!ended.value)}
    finally{stepBusy=false;changed();done();if(playing.value)schedule()}
  }
  async function step() { pause();await advanceStep() }
  const visibility = () => { if (document.hidden) pause() }
  document.addEventListener('visibilitychange', visibility)
  return {
    play, pause, step, setSpeed,
    get stepping() { return stepBusy },
    settled: () => stepSettled,
    reset: () => clock.reset(performance.now()),
    hold: () => { clearPlayback(); clock.pause(performance.now()) },
    resume: () => { clock.play(performance.now()); schedule() },
    dispose: () => { pause(); document.removeEventListener('visibilitychange', visibility) },
  }
}
