import {createHash} from 'node:crypto';
import type {SessionErrorCode} from '../../contracts/sessions.js';
import type {RegistrationOperation,RegistrationTarget} from './types.js';

export class RegistrationError extends Error {
  constructor(readonly code:SessionErrorCode,readonly messageKey:string,readonly operationId?:string){
    super(messageKey);this.name='RegistrationError';
  }
}
export const conflict=(key:string)=>new RegistrationError('conflict','sessions.registration.'+key);
export const denied=()=>new RegistrationError('access-denied','sessions.registration.accessDenied');
export const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
export function normalizeEmail(value:unknown):string{
  if(typeof value!=='string'||!value.trim()||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim()))throw new RegistrationError('invalid-input','sessions.registration.emailRequired');
  return value.trim().toLowerCase();
}
export const equalSet=(a:readonly string[],b:readonly string[])=>JSON.stringify([...new Set(a)].sort())===JSON.stringify([...new Set(b)].sort());
export const canonicalMeeting=(target:RegistrationTarget)=>JSON.stringify([target.ref.connectionId,target.ref.providerSessionId]);
export const coverageOverlaps=(a:readonly string[],b:readonly string[])=>a.includes('*')||b.includes('*')||a.some(value=>b.includes(value));
export const coverageIncludes=(a:readonly string[],b:readonly string[])=>a.includes('*')||(!b.includes('*')&&b.every(value=>a.includes(value)));
export function operation(value:unknown):RegistrationOperation{
  if(!value||typeof value!=='object')throw conflict('invalidCheckpoint');
  const x=value as Partial<RegistrationOperation>;
  if(x.version!==1||!['register','replace','cancel','import'].includes(x.kind??'')||typeof x.phase!=='string'||
    !x.ref||typeof x.ref.connectionId!=='string'||typeof x.ref.providerSessionId!=='string'||!Array.isArray(x.coverageKeys)||
    !x.identity||typeof x.identity.personId!=='string'||typeof x.identity.providerEmail!=='string'||!Array.isArray(x.beforeProviderIds)||
    typeof x.idempotencyKey!=='string')throw conflict('invalidCheckpoint');
  return x as RegistrationOperation;
}
/** Ordinary reminders do not dispatch against an unresolved provider write. */
export const registrationAllowsReminders=(row:{state:string;operationState:string})=>
  row.state==='approved'&&['ready','cancel-rejected'].includes(row.operationState);
export function authorizedJoinUrl(value:unknown):string{
  if(typeof value!=='string')throw conflict('joinUnavailable');
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password)throw conflict('joinUnavailable');
  return url.href;
}
