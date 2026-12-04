<template>
  <div class="pine-editor-shell" @keydown.stop>
    <div class="pine-editor" ref="host" />
    <div v-if="profileContext" class="pine-profile-tools"><button type="button" :disabled="readOnly" @click="profileBusy?cancelProfile():startProfile()">{{ cw(profileBusy?'cancel':'profilePine') }}</button><progress v-if="profileBusy" :value="profileProgress.completed" :max="profileProgress.total||1" :aria-label="cw('profilePine')" /><span v-if="profile" :title="cw('pineProfileHint')">{{ profileMarket }} · {{ formatNumber(profile.execution_ms) }} ms · {{ cw('profileBarCount',{count:profile.bars}) }} · {{ cw('profileEvaluations',{count:profile.evaluations}) }}</span><button v-if="profile" type="button" :aria-label="cw('close')" @click="profile=undefined">×</button></div>
    <AppFeedback :message="profileError" />
    <div v-if="profile" class="pine-profile-results"><table><thead><tr><th>{{ cw('function') }}</th><th>{{ cw('profileCalls') }}</th><th :title="cw('pineProfileHint')">{{ cw('profileTotal') }}</th><th>{{ cw('profileAverage') }}</th></tr></thead><tbody><tr v-for="item in profile.functions" :key="item.name"><td><button type="button" @click="locateFunction(item.name)">{{ item.name }}</button></td><td>{{ item.calls }}</td><td>{{ formatNumber(item.total_ms) }} ms</td><td>{{ formatNumber(item.average_ms) }} ms</td></tr></tbody></table></div>
  </div>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/editor/contrib/suggest/browser/suggestController.js'
import 'monaco-editor/editor/contrib/parameterHints/browser/parameterHints.js'
import 'monaco-editor/editor/contrib/hover/browser/hoverContribution.js'
import 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js'
import 'monaco-editor/editor/contrib/quickAccess/browser/gotoSymbolQuickAccess.js'
import 'monaco-editor/editor/contrib/find/browser/findController.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import i18n from '@/i18n'
import { cw,messageText,formatNumber } from '@/modules/chartWorkspace/locale'
import {readPineMetadata} from '@/modules/chartWorkspace/pineEngine'
import {pineLibraryCatalog} from '@/modules/chartWorkspace/pineLibraryCatalog'
import {pineDiagnostics} from '@/modules/chartWorkspace/pineLanguage'
import {checkPine,codeOnly} from '@/modules/chartWorkspace/pineCompatibility.mjs'
import {pineLibraryTitle} from '@/modules/chartWorkspace/pineLibrarySyntax.mjs'
import {profilePine,type PineProfile,type PineProfileContext} from '@/modules/chartWorkspace/pineProfile'
import {bindPineLanguage,installPineLanguageServices} from '@/modules/chartWorkspace/pineMonaco'
import type {WorkspaceDocument} from '@/modules/chartWorkspace/api'
const props=defineProps<{modelValue:string;dark:boolean;readOnly?:boolean;scripts?:WorkspaceDocument[];profileContext?:()=>PineProfileContext|undefined;error?:{message:string;line?:number;column?:number}|null}>()
const emit=defineEmits<{ 'update:modelValue':[string]; run:[]; save:[];diagnostics:[{source:string;errors:number}] }>()
const host=ref<HTMLElement>()
let editor:monaco.editor.IStandaloneCodeEditor|undefined
let model:monaco.editor.ITextModel|undefined
let changing=false;
let generation=0,timer:ReturnType<typeof setTimeout>|undefined,metadata:ReturnType<typeof readPineMetadata>|undefined,unbind:(()=>void)|undefined
let runtimeSource='',syntax:monaco.editor.IMarkerData[]=[],semantic:monaco.editor.IMarkerData[]=[];
const profile=ref<PineProfile>(),profileBusy=ref(false),profileError=ref(''),profileMarket=ref(''),profileProgress=ref({completed:0,total:1})
let profileTask:ReturnType<typeof profilePine>|undefined,profileGeneration=0,profileSource=''
function cancelProfile(){profileGeneration++;profileTask?.cancel();profileTask=undefined;profileBusy.value=false}
async function startProfile(){
  if(!model||profileBusy.value)return
  const epoch=++profileGeneration;profileBusy.value=true;profileError.value='';profile.value=undefined
  try{
    const source=model.getValue(),libraries=pineLibraryCatalog(props.scripts??[]),context=props.profileContext?.()
    if(!context?.bars.length)throw new Error(cw('noChartData'))
    if(pineLibraryTitle(source))throw new Error(cw('profileLibrary'))
    checkPine(source,libraries);profileSource=source;profileProgress.value={completed:0,total:context.bars.length};profileMarket.value=context.symbol.name+' · '+context.timeframe
    profileTask=profilePine(source,libraries,context,(completed,total)=>{if(epoch===profileGeneration)profileProgress.value={completed,total}})
    const result=await profileTask.result
    if(epoch===profileGeneration)profile.value=result
  }catch(cause){if(epoch===profileGeneration&&(cause as Error).name!=='AbortError')profileError.value=messageText(cause instanceof Error?cause.message:String(cause))}
  finally{if(epoch===profileGeneration){profileBusy.value=false;profileTask=undefined}}
}
function locateFunction(name:string){
  if(!model||!editor)return
  const escaped=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),match=new RegExp('\\b'+escaped+'\\s*\\(').exec(codeOnly(model.getValue()))
  if(match){const position=model.getPositionAt(match.index);editor.setPosition(position);editor.revealPositionInCenter(position);editor.focus()}
}
(self as typeof self & { MonacoEnvironment: monaco.Environment }).MonacoEnvironment={getWorker:()=>new EditorWorker()}
if(!monaco.languages.getLanguages().some(l=>l.id==='pine')) {
  monaco.languages.register({id:'pine',extensions:['.pine']})
  monaco.languages.setMonarchTokensProvider('pine',{tokenizer:{root:[
    [/\/\/.*$/,'comment'],[/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/,'string'],
    [/\b(if|else|for|while|switch|var|varip|true|false|na|and|or|not|break|continue|return|type|method|export|import|as)\b/,'keyword'],
    [/\b(indicator|strategy|plot|plotshape|fill|input|ta|math|request|label|line|box|table|array|color|barstate|syminfo)\b/,'type'],
    [/\b\d+(\.\d+)?\b/,'number'],[/[=:+\-*\/<>!]+/,'operator'],[/[a-zA-Z_]\w*/,'identifier'],
  ]}})
  monaco.languages.setLanguageConfiguration('pine',{comments:{lineComment:'//'},brackets:[['(',')'],['[',']']],autoClosingPairs:[{open:'(',close:')'},{open:'[',close:']'},{open:'"',close:'"'}]})
}
installPineLanguageServices(monaco)
function updateMarkers(){
  if(!model)return
  const error=props.error&&runtimeSource===model.getValue()?props.error:null
  const runtime:monaco.editor.IMarkerData[]=error?[{severity:monaco.MarkerSeverity.Error,message:messageText(error.message),startLineNumber:error.line??1,endLineNumber:error.line??1,startColumn:error.column??1,endColumn:(error.column??1)+1}]:[]
  monaco.editor.setModelMarkers(model,'pine',[...syntax,...semantic,...runtime])
}
function diagnose(){
  clearTimeout(timer);metadata?.cancel();const epoch=++generation
  syntax=[];semantic=[];updateMarkers()
  timer=setTimeout(async()=>{
    if(!model||props.readOnly)return
    const source=model.getValue()
    try{
      const libraries=pineLibraryCatalog(props.scripts??[])
      checkPine(source,libraries)
      semantic=pineDiagnostics(source,libraries).map(issue=>({severity:monaco.MarkerSeverity.Error,message:cw(issue.code,{name:issue.name}),startLineNumber:issue.line,endLineNumber:issue.line,startColumn:issue.column,endColumn:issue.column+issue.length}))
      updateMarkers();metadata=readPineMetadata(source,libraries);await metadata.result
      if(epoch!==generation)return
      syntax=[];updateMarkers();emit('diagnostics',{source,errors:semantic.length})
    }catch(cause){
      if(epoch!==generation||!model)return
      const error=cause as Error&{line?:number;column?:number}
      syntax=[{severity:monaco.MarkerSeverity.Error,message:messageText(error.message??String(error)),startLineNumber:error.line??1,endLineNumber:error.line??1,startColumn:error.column??1,endColumn:(error.column??1)+1}];updateMarkers();emit('diagnostics',{source,errors:syntax.length+semantic.length})
    }
  },650)
}
onMounted(()=>{
  model=monaco.editor.createModel(props.modelValue,'pine')
  unbind=bindPineLanguage(model,()=>pineLibraryCatalog(props.scripts??[]))
  editor=monaco.editor.create(host.value!,{model,readOnly:props.readOnly,theme:props.dark?'vs-dark':'vs',automaticLayout:true,fixedOverflowWidgets:true,minimap:{enabled:false},fontSize:13,tabSize:4,scrollBeyondLastLine:false,padding:{top:10},wordWrap:'off'})
  editor.onDidChangeModelContent(()=>{if(!changing)emit('update:modelValue',editor!.getValue());if(editor!.getValue()!==profileSource){cancelProfile();profile.value=undefined}diagnose()})
  editor.addCommand(monaco.KeyMod.CtrlCmd|monaco.KeyCode.Enter,()=>emit('run'))
  editor.addCommand(monaco.KeyMod.CtrlCmd|monaco.KeyCode.KeyS,()=>emit('save'))
  runtimeSource=props.error?props.modelValue:'';diagnose()
})
watch(()=>props.modelValue,value=>{if(editor&&editor.getValue()!==value){changing=true;editor.setValue(value);changing=false}})
watch(()=>props.dark,value=>monaco.editor.setTheme(value?'vs-dark':'vs'))
watch(()=>props.readOnly,value=>{editor?.updateOptions({readOnly:value});diagnose()})
watch(()=>props.scripts,diagnose,{deep:true})
watch(()=>props.error,error=>{
  runtimeSource=error?props.modelValue:'';updateMarkers()
})
watch(()=>i18n.global.locale.value,updateMarkers)
onBeforeUnmount(()=>{generation++;cancelProfile();clearTimeout(timer);metadata?.cancel();unbind?.();editor?.dispose();model?.dispose()})
</script>
<style scoped>.pine-editor-shell{height:100%;min-height:80px;min-width:0;flex:1;display:flex;flex-direction:column;overflow:hidden}.pine-editor{min-height:60px;min-width:0;flex:1}.pine-profile-tools{display:flex;align-items:center;gap:12px;padding:4px 12px;border-top:1px solid var(--cw-border);font-size:12px;flex-shrink:0}.pine-profile-tools span{color:var(--cw-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pine-profile-tools progress{width:100px}.pine-profile-results{max-height:150px;overflow:auto;flex-shrink:0;font-size:12px}.pine-profile-results table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}.pine-profile-results th,.pine-profile-results td{padding:5px 12px;text-align:right;border-bottom:1px solid var(--cw-border)}.pine-profile-results th:first-child,.pine-profile-results td:first-child{text-align:left}.pine-profile-results th{position:sticky;top:0;background:var(--cw-panel);font-weight:400;color:var(--cw-muted)}.pine-profile-results button{color:var(--cw-accent);cursor:pointer}.pine-profile-tools button{white-space:nowrap;cursor:pointer}</style>
