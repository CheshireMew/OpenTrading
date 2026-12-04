<template>
  <Teleport to="body">
    <div v-if="open && !picking" class="pattern-scrim" @pointerdown.self="open=false">
      <section ref="dialogRef" class="cw-pattern-dialog" role="dialog" aria-modal="true" :aria-label="cw('patternSearch')" tabindex="-1">
        <header class="pattern-header">
          <div class="pattern-heading"><strong>{{ cw('patternSearch') }}</strong><span>{{ symbolName(symbol) }}<i />{{ timeframe }}</span></div>
          <div class="pattern-actions">
            <button type="button" :disabled="busy" @click="controller.pick()" :title="cw('patternPick')"><CursorArrowRaysIcon /><span>{{ cw('patternPickShort') }}</span></button>
            <button v-if="busy" type="button" class="pattern-run-action" :disabled="cancelling || submitting" @click="controller.cancel()">{{ cw('cancel') }}</button>
            <button v-else type="button" class="pattern-run-action pattern-search-action" @click="controller.search()" :disabled="!symbol"><component :is="result?ArrowPathIcon:PlayIcon" /><span>{{ cw(result?'patternSearchAgain':'patternStart') }}</span></button>
            <button type="button" class="pattern-icon-button" :aria-label="cw('patternSettings')" :aria-expanded="settingsOpen" :disabled="busy" @click="showSettings"><Cog6ToothIcon /></button>
            <button type="button" class="pattern-icon-button" :aria-label="cw('close')" @click="open=false"><XMarkIcon /></button>
          </div>
        </header>

        <form v-if="settingsOpen" class="pattern-settings" @submit.prevent="applySettings">
          <header><strong>{{ cw('patternSettings') }}</strong><button type="button" class="pattern-icon-button" :aria-label="cw('close')" @click="settingsOpen=false"><XMarkIcon /></button></header>
          <div class="pattern-settings-fields">
            <label>{{ cw('patternLength') }}<input v-model.number="draft.bars" type="number" min="12" max="500" step="1" required /></label>
            <label>{{ cw('patternHorizon') }}<select v-model.number="draft.horizon"><option v-for="value in [10,30,60,120]" :key="value" :value="value">{{ value }}</option></select></label>
            <label class="pattern-setting-wide">{{ cw('patternLookback') }}<select v-model="draft.lookback"><option value="all">{{ cw('patternAll') }}</option><option value="30">{{ cw('patternMonth') }}</option><option value="90">{{ cw('patternQuarter') }}</option><option value="365">{{ cw('patternYear') }}</option><option value="1095">{{ cw('patternThreeYears') }}</option><option value="custom">{{ cw('patternCustom') }}</option></select></label>
            <template v-if="draft.lookback==='custom'"><label>{{ cw('startDate') }}<input v-model="draft.searchFrom" type="date" required /></label><label>{{ cw('endDate') }}<input v-model="draft.searchTo" type="date" required /></label></template>
          </div>
          <label class="pattern-setting-check"><input v-model="draft.matchAmplitude" type="checkbox" />{{ cw('patternMatchAmplitude') }}</label>
          <footer><button type="button" @click="settingsOpen=false">{{ cw('cancel') }}</button><button type="submit" class="pattern-apply">{{ cw('patternApply') }}</button></footer>
        </form>

        <div class="pattern-loading-bar" :class="{'is-busy':busy}" aria-hidden="true"><span v-if="busy" :style="{width:(percent ?? 8)+'%'}" /></div>
        <div class="pattern-content">
          <div class="pattern-overview">
            <article class="pattern-chart-card pattern-live-card">
              <header><span>{{ cw('patternCurrentMarket') }}</span><strong v-if="latest" class="pattern-current-price" :class="latest.close>=latest.open?'pattern-up':'pattern-down'">{{ formatNumber(latest.close,2) }}</strong></header>
              <PatternCandles :bars="current" :height="240" :time-zone="timeZone" :label="cw('patternCurrentMarket')" live />
              <div class="pattern-query-caption"><span>{{ current.length ? dateLabel(current[0]!.time) : '—' }}</span><span>{{ current.length ? clockLabel(current[0]!.time)+' — '+clockLabel(current[current.length-1]!.closeTime) : '' }}</span></div>
            </article>
            <article class="pattern-chart-card pattern-query-card">
              <header><span>{{ cw('patternQuery') }}</span><small>{{ query.length }} {{ cw('patternBarsUnit') }}</small></header>
              <PatternCandles :bars="query" :height="240" :time-zone="timeZone" :label="cw('patternQuery')" />
              <div class="pattern-query-caption"><span>{{ query.length ? dateLabel(query[0]!.time) : '—' }}</span><span>{{ query.length ? clockLabel(query[0]!.time)+' — '+clockLabel(query[query.length-1]!.closeTime) : '' }}</span></div>
            </article>
            <article class="pattern-chart-card pattern-projection-card">
              <header><span>{{ cw('patternProjection') }}</span><strong v-if="projection" :class="projection.change>=0?'pattern-up':'pattern-down'">{{ signed(projection.change) }}%</strong></header>
              <PatternProjection :query="query" :matches="busy?[]:matches" :height="240" />
              <div class="pattern-query-caption"><span>{{ cw('patternProjectionBasis',{count:projection?.count ?? 0}) }}</span><span v-if="projection">{{ cw('patternFutureChange',{bars:projection.horizon}) }}</span></div>
            </article>
          </div>

          <div class="pattern-results-heading"><span>{{ cw('patternMatches') }}<small v-if="matches.length && !busy">{{ matches.length }}</small></span><span v-if="busy" class="pattern-status" role="status">{{ cw(job?.progress?.phase==='ranking'?'patternRanking':job?.progress?.phase==='loading_history'?'patternLoadingHistory':'patternLoadingQuery') }}<template v-if="percent!==undefined"> · {{ percent }}%</template></span></div>
          <AppFeedback :message="messageText(error)" :active="open" />

          <div v-if="!busy && matches.length" class="pattern-results">
            <button v-for="(item,index) in matches" :key="item.start" type="button" class="pattern-match-card" :aria-label="cw('patternOpenMatch',{rank:index+1})" @click="selected=index;historyOpen=true">
              <header><div><b>{{ String(index+1).padStart(2,'0') }}</b><span>{{ dateLabel(item.start) }}</span><small>{{ clockLabel(item.start) }} — {{ clockLabel(item.end) }}</small></div><strong>{{ formatNumber(item.similarity,1) }}<small>/100</small></strong></header>
              <PatternCandles :bars="item.bars" :future="item.future" :height="165" :time-zone="timeZone" :label="cw('patternOpenMatch',{rank:index+1})" />
              <footer><span>{{ cw('patternMatchedArea') }}<i />{{ cw('patternAfter') }}</span><span :class="item.future_change_pct>=0?'pattern-up':'pattern-down'">{{ signed(item.future_change_pct) }}%<ArrowUpRightIcon /></span></footer>
            </button>
          </div>
          <div v-else-if="busy" class="pattern-searching"><span class="pattern-pulse" /><span>{{ cw('patternScanning') }}</span></div>
          <p v-else-if="result && !matches.length" class="pattern-empty">{{ cw('patternNoMatches') }}</p>
        </div>
        <footer class="pattern-footer"><span>{{ result && !busy ? cw('patternCoverage',{bars:formatNumber(result.examined_bars,0),windows:formatNumber(result.examined_windows,0)}) : cw('patternAll') }}</span><span v-if="result?.partial && !busy" :title="cw('patternPartial',{gaps:result.skipped_gaps ?? 0})" class="pattern-coverage-note">{{ cw('patternAvailableOnly') }}</span><span v-else>{{ cw('patternMedianHint') }}</span></footer>
      </section>
    </div>
    <button v-if="open && picking" type="button" class="pattern-pick-toast" :aria-label="cw('cancel')" :title="cw('cancel')" @click="controller.pick()"><XMarkIcon /></button>
  </Teleport>
  <WorkspacePatternHistory v-if="historyOpen && match && result" :key="match.start" :match="match" :symbol="result.symbol" :timeframe="result.timeframe" :time-zone="timeZone" :cutoff="controller.cutoff()" @close="historyOpen=false" />
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, defineAsyncComponent, reactive, ref } from 'vue'
import { ArrowPathIcon, ArrowUpRightIcon, Cog6ToothIcon, CursorArrowRaysIcon, PlayIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { useModalDialog } from '@/composables/useModalDialog'
import { cw, formatNumber, messageText, symbolName } from '@/modules/chartWorkspace/locale'
import { patternProjection } from '@/modules/chartWorkspace/patternPresentation'
import type { WorkspacePatterns } from '@/modules/chartWorkspace/workspacePatterns'
import PatternCandles from './PatternCandles.vue'
import PatternProjection from './PatternProjection.vue'

const props=defineProps<{controller:WorkspacePatterns}>()
const {open,picking,bars,lookback,horizon,matchAmplitude,searchFrom,searchTo,job,selected,error,symbol,timeframe,timeZone,busy,result,match,percent,cancelling,submitting,query,current}=props.controller
const historyOpen=ref(false),settingsOpen=ref(false)
const WorkspacePatternHistory=defineAsyncComponent(()=>import('./WorkspacePatternHistory.vue'))
const visible=computed(()=>open.value&&!picking.value)
const {dialogRef}=useModalDialog(visible,()=>{if(settingsOpen.value)settingsOpen.value=false;else open.value=false})
const latest=computed(()=>current.value[current.value.length-1])
const matches=computed(()=>result.value?.matches??[])
const projection=computed(()=>busy.value?undefined:patternProjection(query.value,matches.value))
const signed=(value:number)=>(value>=0?'+':'')+formatNumber(value,2)
const dateLabel=(value:number)=>new Date(value).toLocaleDateString(undefined,{timeZone:timeZone.value})
const clockLabel=(value:number)=>new Date(value).toLocaleTimeString(undefined,{timeZone:timeZone.value,hour:'2-digit',minute:'2-digit',hour12:false})
const draft=reactive({bars:64,horizon:30,lookback:'all',matchAmplitude:false,searchFrom:'',searchTo:''})
function showSettings(){
  if(settingsOpen.value){settingsOpen.value=false;return}
  Object.assign(draft,{bars:bars.value,horizon:horizon.value,lookback:lookback.value,matchAmplitude:matchAmplitude.value,searchFrom:searchFrom.value,searchTo:searchTo.value})
  settingsOpen.value=true
}
function applySettings(){
  if(draft.bars!==bars.value)props.controller.clearRange()
  bars.value=draft.bars;horizon.value=draft.horizon;lookback.value=draft.lookback;matchAmplitude.value=draft.matchAmplitude;searchFrom.value=draft.searchFrom;searchTo.value=draft.searchTo
  settingsOpen.value=false;props.controller.saveSettings()
}
</script>

<style scoped>
.pattern-scrim{position:fixed;inset:0;z-index:90;display:grid;place-items:start center;padding:32px;background:#0005;backdrop-filter:blur(2px)}
.cw-pattern-dialog{--pattern-grid:color-mix(in srgb,var(--ui-text) 5%,transparent);width:min(1040px,calc(100vw - 64px));height:auto;max-height:min(840px,calc(100dvh - 64px));box-sizing:border-box;display:flex;flex-direction:column;position:relative;background:var(--ui-panel);color:var(--ui-text);border:1px solid var(--ui-border);border-radius:14px;box-shadow:0 24px 90px #0006;outline:none;font:12px/1.5 Arial,"Microsoft YaHei",sans-serif;overflow:hidden}
.cw-pattern-dialog button,.pattern-pick-toast button{font:inherit;color:inherit;cursor:pointer;border:0;background:transparent}.cw-pattern-dialog button:disabled{opacity:.4;cursor:default}.cw-pattern-dialog button:focus-visible,.pattern-pick-toast button:focus-visible{outline:2px solid #29bdd2;outline-offset:2px}
.pattern-header{min-height:59px;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 20px;border-bottom:1px solid var(--ui-border);flex-shrink:0}
.pattern-heading{display:flex;align-items:center;gap:16px;min-width:0}.pattern-heading>strong{font-size:15px;letter-spacing:.2px;white-space:nowrap}.pattern-heading>span{display:flex;align-items:center;gap:8px;color:var(--ui-muted);white-space:nowrap;font-size:11px}.pattern-heading i{height:10px;border-left:1px solid var(--ui-border)}
.pattern-actions{display:flex;align-items:center;gap:5px}.pattern-actions button{display:flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 9px;border-radius:6px;white-space:nowrap}.pattern-actions button:hover,.pattern-icon-button:hover{background:var(--ui-hover)}.pattern-actions svg,.pattern-icon-button svg{width:16px;height:16px;stroke-width:1.6}.pattern-actions .pattern-icon-button{width:30px;padding:0}.pattern-search-action{color:var(--ui-text)!important}.pattern-actions button:first-child{color:var(--ui-muted)}.pattern-actions button:last-child{margin-left:5px;color:var(--ui-muted)}
.pattern-actions .pattern-run-action{width:112px;flex:0 0 112px;box-sizing:border-box}
.pattern-content{flex:1;padding:18px 20px 20px;overflow:auto;scrollbar-gutter:stable;min-height:0;scrollbar-width:thin;scrollbar-color:var(--ui-border) transparent}
.pattern-overview{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.pattern-chart-card{min-width:0;border:1px solid var(--ui-border);border-radius:9px;overflow:hidden;background:color-mix(in srgb,var(--ui-text) 1%,transparent)}.pattern-chart-card>header{height:37px;display:flex;align-items:center;justify-content:space-between;padding:0 13px}.pattern-chart-card>header>span{font-size:12px;font-weight:600}.pattern-chart-card>header>small{color:var(--ui-muted);font-size:10px}.pattern-chart-card>header>strong{font-size:13px;font-variant-numeric:tabular-nums;font-weight:500}
.pattern-query-caption{display:flex;align-items:center;justify-content:space-between;padding:5px 13px 10px;color:var(--ui-muted);font-size:10px;gap:5px;min-height:15px;white-space:nowrap}
.pattern-results-heading{display:flex;justify-content:space-between;align-items:center;margin:21px 0 10px;min-height:20px;font-weight:600}.pattern-results-heading small{font-size:10px;display:inline-flex;align-items:center;justify-content:center;color:var(--ui-muted);margin-left:7px;font-weight:400}.pattern-status{font-size:11px;font-weight:400;color:var(--ui-muted)}
.pattern-results{display:grid;grid-template-columns:1fr 1fr;gap:12px}.cw-pattern-dialog .pattern-match-card{display:block;padding:0;width:100%;text-align:left;border:1px solid var(--ui-border);border-radius:9px;overflow:hidden;background:transparent;transition:border-color .15s}.cw-pattern-dialog .pattern-match-card:hover{border-color:color-mix(in srgb,var(--ui-text) 32%,transparent);background:color-mix(in srgb,var(--ui-text) 2%,transparent)}
.pattern-match-card>header{display:flex;align-items:center;justify-content:space-between;height:41px;padding:0 13px;gap:8px}.pattern-match-card>header>div{display:flex;gap:10px;align-items:center;min-width:0}.pattern-match-card>header b{font-size:10px;font-weight:500;color:var(--ui-muted);font-variant-numeric:tabular-nums}.pattern-match-card>header span{font-size:11px;font-weight:500;white-space:nowrap}.pattern-match-card>header small{font-size:10px;color:var(--ui-muted);font-weight:400;white-space:nowrap}.pattern-match-card>header>strong{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}.pattern-match-card>header>strong small{font-size:9px;margin-left:3px;opacity:.7}
.pattern-match-card>footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 13px;font-size:10px;border-top:1px solid var(--ui-border);color:var(--ui-muted)}.pattern-match-card>footer>span{display:flex;align-items:center;gap:7px}.pattern-match-card>footer>span:last-child{font-size:11px;font-variant-numeric:tabular-nums}.pattern-match-card footer svg{width:12px;height:12px;color:var(--ui-muted);margin-left:3px}.pattern-match-card footer i{height:9px;border-left:1px solid var(--ui-border)}.pattern-up{color:#12b99a!important}.pattern-down{color:#ee6b7b!important}
.pattern-footer{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);align-items:center;gap:12px;height:36px;box-sizing:border-box;padding:10px 20px;border-top:1px solid var(--ui-border);font-size:10px;color:var(--ui-muted);flex-shrink:0}.pattern-footer>span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pattern-footer>span:last-child{text-align:right}.pattern-coverage-note{cursor:help;text-decoration:underline dotted;text-underline-offset:3px}
.pattern-loading-bar{height:2px;flex-shrink:0;background:transparent}.pattern-loading-bar.is-busy{background:var(--ui-border)}.pattern-loading-bar>span{display:block;height:100%;background:#29bdd2;min-width:8px}
.pattern-searching{height:120px;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--ui-muted);font-size:12px}.pattern-pulse{width:6px;height:6px;border:2px solid #29bdd266;border-top-color:#29bdd2;border-radius:50%;animation:pattern-spin .8s linear infinite}@keyframes pattern-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.pattern-pulse{animation:none}.pattern-match-card{transition:none!important}}
.pattern-empty,.pattern-error{padding:24px 14px;color:var(--ui-muted);text-align:center;font-size:12px}.pattern-error{color:#ee6b7b}
.pattern-settings{position:absolute;right:47px;top:49px;width:294px;max-width:calc(100% - 32px);padding:14px;background:var(--ui-panel);border:1px solid var(--ui-border);border-radius:10px;box-shadow:0 12px 45px #0005;z-index:3}.pattern-settings>header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}.pattern-settings .pattern-icon-button{display:grid;place-items:center;width:24px;height:24px;border-radius:5px}.pattern-settings-fields{display:grid;grid-template-columns:1fr 1fr;gap:12px}.pattern-settings label{display:flex;flex-direction:column;gap:5px;font-size:11px;color:var(--ui-muted);min-width:0}.pattern-setting-wide{grid-column:span 2}.pattern-settings input,.pattern-settings select{box-sizing:border-box;width:100%;height:33px;padding:5px 8px;border:1px solid var(--ui-border);border-radius:6px;background:var(--ui-panel);color:var(--ui-text);font:inherit;outline:none}.pattern-settings input:focus,.pattern-settings select:focus{border-color:#29bdd2}.pattern-settings .pattern-setting-check{flex-direction:row;align-items:center;gap:8px;margin:14px 0;color:var(--ui-text)}.pattern-setting-check input{width:13px;height:13px;margin:0;accent-color:#29bdd2}.pattern-settings>footer{display:flex;justify-content:flex-end;gap:8px}.pattern-settings footer button{padding:6px 11px;border-radius:6px;color:var(--ui-muted)}.pattern-settings footer .pattern-apply{background:var(--ui-text);color:var(--ui-panel)}
.pattern-pick-toast{position:fixed;bottom:30px;left:50%;transform:translateX(-50%);z-index:100;display:flex;align-items:center;gap:12px;max-width:calc(100vw - 48px);box-sizing:border-box;padding:12px 16px;border:1px solid var(--ui-border);border-radius:10px;background:var(--ui-panel);color:var(--ui-text);box-shadow:0 8px 35px #0004;font-size:12px}.pattern-pick-toast>svg{width:18px;height:18px;color:#29bdd2;flex-shrink:0}.pattern-pick-toast span{min-width:0}.pattern-pick-toast button{white-space:nowrap;padding:3px 6px;color:var(--ui-muted)}
@media(max-width:720px){.pattern-scrim{padding:14px}.cw-pattern-dialog{width:100%;height:calc(100dvh - 28px);border-radius:11px}.pattern-header{padding:0 13px;gap:8px}.pattern-heading{gap:7px;flex-direction:column;align-items:flex-start;padding:10px 0}.pattern-heading>strong{font-size:13px}.pattern-heading>span{font-size:10px}.pattern-actions button{padding:0 6px}.pattern-actions button>span{display:none}.pattern-actions .pattern-search-action>span{display:inline}.pattern-overview,.pattern-results{grid-template-columns:1fr}.pattern-content{padding:13px}.pattern-footer{padding:9px 13px;flex-wrap:wrap;gap:4px}.pattern-match-card>header>div{gap:8px}.pattern-settings{right:12px}.pattern-pick-toast{bottom:16px;left:16px;right:16px;max-width:none;transform:none}}
@media(max-width:700px){.pattern-scrim{padding:12px}.cw-pattern-dialog{width:calc(100vw - 24px);height:calc(100dvh - 32px);border-radius:11px}.pattern-header{padding:0 12px;gap:8px;min-height:53px}.pattern-heading>span{display:none}.pattern-actions{gap:2px}.pattern-actions button{padding:0 6px}.pattern-content{padding:12px}.pattern-overview,.pattern-results{grid-template-columns:1fr}.pattern-overview{gap:11px}.pattern-query-caption{font-size:10px}.pattern-footer{padding:10px 12px;flex-wrap:wrap;gap:4px!important}.pattern-settings{right:10px;left:10px;width:auto}.pattern-match-card>header{padding:0 10px}.pattern-match-card>header>div{gap:7px}}
@media(max-width:720px){.pattern-footer{height:55px;grid-template-columns:minmax(0,1fr);grid-template-rows:15px 15px}}
</style>
