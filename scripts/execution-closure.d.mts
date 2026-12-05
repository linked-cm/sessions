export interface ModuleEdge {specifier:string;names:string[]|null;wide:boolean;kind:string}
export const retiredModules:readonly string[];
export function moduleEdges(text:string,file?:string):ModuleEdge[];
export function auditText(text:string,file:string,base:string):string[];
export function auditTree(base:string):{files:number;edges:number;errors:string[]};
export function ownClosure(entry:string):string[];
