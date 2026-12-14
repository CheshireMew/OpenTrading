export const libraryIdPattern:RegExp
export const pineNativeNamespaces:Set<string>
export function maskPineCode(source:string):string
export function pineDeclarationKind(source:string):'indicator'|'strategy'|'library'|undefined
export function pineDeclarationTitle(source:string):string|undefined
export function pineImports(source:string):Array<{id:string;alias:string;line:number;start:number;end:number}>
export function stripPineImports(source:string):{source:string;imports:ReturnType<typeof pineImports>}
export function pineLibraryTitle(source:string):string|undefined
export function pineLibraryExports(source:string):Set<string>
