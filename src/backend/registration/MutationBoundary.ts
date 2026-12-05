import {AsyncLocalStorage} from 'node:async_hooks';
import type {RuntimeContext} from '@linked.cm/notifications';

/** Definite no-write evidence for this HTTP step only; never for an earlier saga step. */
export class RegistrationMutationRefused extends Error {
  constructor(readonly refusal:unknown){super('Registration mutation refused before transport');this.name='RegistrationMutationRefused';}
}
interface Boundary {context:Readonly<RuntimeContext>;connectionId:string;check():Promise<void>}
const active=new AsyncLocalStorage<Boundary>();
const fields=['organizationId','applicationId','environmentId','branchId','actorId'] as const;
/** Backend-private request-local closure, not a browser-provided authorization flag. */
export function withRegistrationMutationBoundary<T>(context:RuntimeContext,connectionId:string,check:()=>Promise<void>,operation:()=>Promise<T>):Promise<T>{
  const boundary:Boundary={context:Object.freeze({...context}),connectionId,check};
  return active.run(boundary,async()=>{await checkRegistrationMutationBoundary(context,connectionId);return operation();});
}
/** Called after token/admission/pre-write awaits and immediately before fetch. */
export async function checkRegistrationMutationBoundary(context:RuntimeContext,connectionId:string):Promise<void>{
  const boundary=active.getStore();if(!boundary)return;
  try{
    if(boundary.connectionId!==connectionId||fields.some(field=>context[field]!==boundary.context[field]))throw new Error('Registration transport context changed');
    await boundary.check();
  }catch(error){throw error instanceof RegistrationMutationRefused?error:new RegistrationMutationRefused(error);}
}
