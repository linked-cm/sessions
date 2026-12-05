import {currentRead} from './current-read.js';
import {vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {AuthorizedMainContext} from '../../src/contracts/runtime.js';
import type {MainSessionBinding} from '../../src/backend/main/context.js';
import {SessionConnection} from '../../src/shapes/models.js';
export const mainContext:AuthorizedMainContext={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'actor-a'};
export function mainBinding(context:AuthorizedMainContext=mainContext){
  const read=vi.fn(async(_query:unknown)=>[]),authorize=vi.fn(async(candidate:AuthorizedMainContext)=>{
    if(candidate.organizationId!==context.organizationId||candidate.applicationId!==context.applicationId||candidate.environmentId!==context.environmentId||candidate.actorId!==context.actorId)throw new Error('denied');
  }),verify=vi.fn(async()=>{});
  const binding:MainSessionBinding={dataset:{readQuery:currentRead(read)} as unknown as IDataset,dataRoot:'https://example.test/main-data',scope:{...context},
    graphRouting:'host',automationActorId:context.actorId,mainBranchId:'https://example.test/branches/main',executionBranchId:'https://example.test/branches/main',authorize,verifyPrivateAccess:verify};
  return {binding,read,authorize,verify};
}
/** Unit query fixture only; it does not prove persisted graph predicates or private access. */
export function selectRows(shape:{selectAll:typeof SessionConnection.selectAll},read:()=>unknown[]){
  return vi.spyOn(shape,'selectAll').mockImplementation(()=>{
    let single=false;
    const query={where:()=>query,for:()=>query,one:()=>{single=true;return query;},exec:vi.fn(async()=>single?(read()[0]??null):read())};
    return query as unknown as ReturnType<typeof SessionConnection.selectAll>;
  });
}
export function mutations(shape:{create:typeof SessionConnection.create;update:typeof SessionConnection.update},apply:(kind:'create'|'update',value:unknown,id?:string)=>void|Promise<void>){
  const create=vi.spyOn(shape,'create').mockImplementation(value=>{
    let id:string|undefined;const query={withId:(value:string)=>{id=value;return query;},exec:vi.fn(async()=>{await apply('create',value,id);})};
    return query as unknown as ReturnType<typeof SessionConnection.create>;
  });
  const update=vi.spyOn(shape,'update').mockImplementation(value=>{
    const query={where:()=>query,exec:vi.fn(async()=>{await apply('update',value);})};
    return query as unknown as ReturnType<typeof SessionConnection.update>;
  });return {create,update};
}
