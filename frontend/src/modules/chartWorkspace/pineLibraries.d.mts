export const pineLibraries:ReadonlyArray<{id:string;source:string;sourceSha256:string}>
export function setPineLibrarySources(libraries?:Record<string,string>):void
export function withPineLibraryScope<T>(linked:unknown,read:()=>T):T
export function linkPineLibraries(source:string,code?:string,libraries?:Record<string,string>):{
  source:string;lineMap:number[];imports:string[];snapshot:Record<string,string>;varipFields:Map<string,string[]>
}
