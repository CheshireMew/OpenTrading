import type {NativeIndicatorDescriptor,InputValue} from '@luxalgo/vela'
export function nativeHistoryWarmup(type:string,inputs:Record<string,InputValue>):number
export function withNativeIndicatorHistory(original:NativeIndicatorDescriptor):NativeIndicatorDescriptor
export function registerNativeIndicatorHistory():void
