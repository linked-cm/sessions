import {AsyncLocalStorage} from 'node:async_hooks';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {getShapeGraphs,setShapeGraphs} from '@_linked/core/utils/graphRouting';
import type {RuntimeContext} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from '../../index.js';
import {registerHostAdmission,type MainSessionBinding} from '../main/context.js';
import {SessionHostAccessError,type VerifiedSessionHostRequest,type SessionHostResource} from './types.js';

interface Execution {
  context:AuthorizedMainContext;
  sync():void;
  check(operation:'read'|'write', requireRead?:boolean):Promise<void>;
}
const owners=new WeakMap<IDataset,Map<string,object>>();
const fields=['organizationId','applicationId','environmentId','branchId','actorId'] as const;
export const sameContext=(a:RuntimeContext,b:RuntimeContext)=>fields.every(key=>a[key]===b[key]);
/** One runtime-local forwarding boundary. It never modifies or registers the physical store. */
export function createExecutionBoundary(physical:MainSessionBinding,current:()=>boolean,now:()=>number){
  const storage=new AsyncLocalStorage<Execution>(),token={},pending=new Set<Promise<unknown>>();
  const scope=JSON.stringify([physical.scope.organizationId,physical.scope.applicationId,physical.scope.environmentId,'main']);
  let stopping=false,claimed=false;
  const stopCancellations=new WeakSet<Error>();
  const root=physical.dataRoot.replace(/\/+$/,'');
  // Private metadata only. A dataset without an explicit root would fall back to
  // ambient framework configuration and cannot prove this host's physical binding.
  if(physical.graphRouting!=='host'||physical.dataset.dataRoot?.()?.replace(/\/+$/,'')!==root)throw new TypeError('Explicit private dataset root and host graph routing required');
  const routes=getShapeGraphs(physical.dataset),routeSnapshot=JSON.stringify(Object.entries(routes).sort());
  const sync=()=>{
    if(stopping){const error=new SessionHostAccessError();stopCancellations.add(error);throw error;}
    if(current()!==true)throw new SessionHostAccessError();
  };
  const claim=()=>{sync();const slots=owners.get(physical.dataset)??new Map<string,object>();const owner=slots.get(scope);
    if(owner&&owner!==token)throw new SessionHostAccessError();slots.set(scope,token);owners.set(physical.dataset,slots);claimed=true;};
  const execution=()=>{const value=storage.getStore();if(!value)throw new SessionHostAccessError();value.sync();return value;};
  const check=async(operation:'read'|'write')=>{const value=execution();await value.check(operation);value.sync();};
  const track=<T>(work:Promise<T>):Promise<T>=>{pending.add(work);void work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
  const invoke=async<T>(operation:'read'|'write',work:()=>Promise<T>):Promise<T>=>{
    const value=execution();await value.check(operation);value.sync();
    if(JSON.stringify(Object.entries(getShapeGraphs(physical.dataset)).sort())!==routeSnapshot||
       physical.dataset.dataRoot?.()?.replace(/\/+$/,'')!==root)throw new SessionHostAccessError();
    value.sync();
    const result=await work();
    // A refusal here withholds output. It cannot roll back a completed write.
    await value.check(operation);value.sync();return result;
  };
  const source=physical.dataset;
  const dataset:IDataset={
    dataRoot:()=>root,
    ...(source.supports?{supports:Object.freeze([...source.supports])}:{}),
    readQuery:query=>track(invoke('read',()=>source.readQuery(query))),
    createQuery:query=>track(invoke('write',()=>source.createQuery(query))),
    updateQuery:query=>track(invoke('write',()=>source.updateQuery(query))),
    deleteQuery:query=>track(invoke('write',()=>source.deleteQuery(query))),
    graphQuery:query=>track(invoke('write',()=>source.graphQuery(query))),
    ...(source.beginTransaction?{beginTransaction:()=>track(invoke('write',()=>source.beginTransaction!()))}:{}),
    ...(source.commit?{commit:(id:string)=>track(invoke('write',()=>source.commit!(id)))}:{}),
    ...(source.rollback?{rollback:(id:string)=>track(invoke('write',()=>source.rollback!(id)))}:{}),
    ...(source.replaceDefaultGraphTerms?{replaceDefaultGraphTerms:(input:Parameters<NonNullable<IDataset['replaceDefaultGraphTerms']>>[0])=>track(invoke('write',()=>source.replaceDefaultGraphTerms!(input)))}:{}),
  };
  setShapeGraphs(dataset,routes);
  const binding:MainSessionBinding=Object.freeze({...physical,dataset,scope:Object.freeze({...physical.scope}),
    authorize:async(ctx:RuntimeContext,operation:'read'|'write')=>{if(!sameContext(ctx,execution().context))throw new SessionHostAccessError();await check(operation);},
    verifyPrivateAccess:async(ctx:AuthorizedMainContext)=>{if(!sameContext(ctx,execution().context))throw new SessionHostAccessError();await check('read');},
  });
  registerHostAdmission(binding,async (ctx,operation) => {
    const value = execution();
    if (!sameContext(ctx,value.context)) throw new SessionHostAccessError();
    await value.check(operation,true);
    value.sync();
  });
  async function run<T>(context:AuthorizedMainContext,work:()=>Promise<T>,retained?:{authority:VerifiedSessionHostRequest;resources:readonly SessionHostResource[];signal:AbortSignal},lifetime?:AbortSignal):Promise<T>{
    claim();const ctx=Object.freeze({...context});
    if(typeof ctx.actorId!=='string'||!ctx.actorId.trim()||ctx.branchId!=='main'||['organizationId','applicationId','environmentId'].some(key=>ctx[key as keyof typeof ctx]!==physical.scope[key as keyof typeof physical.scope]))throw new SessionHostAccessError();
    let closed=false;
    const assert=()=>{sync();if(closed||lifetime?.aborted)throw new SessionHostAccessError();if(retained&&(retained.signal.aborted||!Number.isFinite(now())||now()>=retained.authority.expiresAt||retained.authority.isCurrent()!==true))throw new SessionHostAccessError();};
    const entry:Execution={context:ctx,sync:assert,check:async (operation, requireRead)=> {
      assert();
      await physical.authorize(ctx,operation);
      assert();
      if (operation === 'write' && requireRead) {
        // The former verifyPrivateAccess wrapper also required read authority.
        await physical.authorize(ctx,'read');
        assert();
      }
      await physical.verifyPrivateAccess(ctx);
      assert();
      if(retained){await retained.authority.authorize(retained.resources);assert();}
    }};
    return track(storage.run(entry,async()=>{try{await entry.check('read');const result=await work();await entry.check('read');return result;}finally{if(!lifetime)closed=true;}}));
  }
  return {binding,dataset,run,check,sync:()=>execution().sync(),
    async around<T>(work:()=>Promise<T>):Promise<T>{await check('read');execution().sync();const result=await work();await check('read');return result;},
    beginStop(){stopping=true;},
    // Identity is local to this boundary; names, causes and foreign errors prove nothing.
    isStopCancellation(error:unknown):boolean{return stopping&&error instanceof Error&&stopCancellations.has(error);},
    async drain(){while(pending.size)await Promise.allSettled([...pending]);},
    release(){if(claimed&&owners.get(source)?.get(scope)===token)owners.get(source)!.delete(scope);},
  };
}
