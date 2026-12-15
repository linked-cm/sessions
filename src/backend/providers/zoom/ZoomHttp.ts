import {setTimeout,clearTimeout} from 'node:timers';
import {checkRegistrationMutationBoundary} from '../../registration/MutationBoundary.js';
import type {RuntimeContext} from '@linked.cm/notifications';

const missingMeetingErrors=new WeakSet<ZoomApiError>();

export class ZoomApiError extends Error {
  constructor(readonly status:number,readonly code:string,readonly retryAfter?:string) {
    // Never echo provider response bodies, request URLs, tokens or personal links.
    super('Zoom API request failed');this.name='ZoomApiError';
    if(status===404&&code==='meeting-not-found')missingMeetingErrors.add(this);
  }
}
export function isMissingZoomMeeting(error:unknown):error is ZoomApiError {
  return missingMeetingErrors.has(error as ZoomApiError);
}
export class ZoomTransportUncertain extends Error {
  constructor(){super('Zoom operation outcome requires reconciliation');this.name='ZoomTransportUncertain';}
}
export interface ZoomRequestGrant {accessToken:string;hostUserId:string;accountId:string;version?:string}
export interface ZoomAccess {
  /** Must validate the org/app grant and resolve credentials on the backend. */
  token(ctx:RuntimeContext,connectionId:string):Promise<ZoomRequestGrant>;
  refreshRejectedAccessToken?(ctx:RuntimeContext,connectionId:string,rejectedGrant:ZoomRequestGrant):Promise<ZoomRequestGrant>;
  recordRejectedAccessToken?(ctx:RuntimeContext,connectionId:string,rejectedGrant:ZoomRequestGrant):Promise<void>;
}
export function parseZoomJson(text:string):unknown {
  // Node 24's reviver source preserves int64 identifiers before JS rounding.
  return JSON.parse(text,(_key:string,value:unknown,context?:{source?:string})=>{
    if(typeof value==='number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      if(!context?.source || !/^-?\d+$/.test(context.source))throw new Error('Unsafe Zoom JSON integer');
      return context.source;
    }
    return value;
  });
}
export function record(value:unknown):Record<string,unknown> {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError('Invalid Zoom response');
  return value as Record<string,unknown>;
}
export function text(value:unknown):string {
  if(typeof value!=='string')throw new TypeError('Invalid Zoom string field');
  return value;
}
export function identifier(value:unknown):string {
  if(typeof value==='string'&&value)return value;
  if(typeof value==='number'&&Number.isSafeInteger(value))return String(value);
  throw new TypeError('Invalid or imprecise Zoom identifier');
}
export function items(value:unknown):Record<string,unknown>[] {
  if(!Array.isArray(value))throw new TypeError('Invalid Zoom collection');
  return value.map(record);
}
/** Cloud recordings double-encode a leading slash or a double slash. */
export function instancePath(uuid:string):string {
  const encoded=encodeURIComponent(uuid);
  return uuid.startsWith('/')||uuid.includes('//')?encodeURIComponent(encoded):encoded;
}
/** GET /past_meetings/{meetingId}/participants double-encodes a UUID containing any slash. */
export function participantInstancePath(uuid:string):string {
  const encoded=encodeURIComponent(uuid);
  return uuid.includes('/')?encodeURIComponent(encoded):encoded;
}

/** Zoom may omit or stall an error body. Classification must not block the next audit. */
async function reportsZoomErrorCode(response:Response,code:number):Promise<boolean>{
  if(!response.body)return false;
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let timeout:ReturnType<typeof setTimeout>|undefined;
  const deadline=new Promise<undefined>(resolve=>{timeout=setTimeout(()=>resolve(undefined),1000);});
  let body='',bytes=0;
  try{
    while(true){
      const chunk=await Promise.race([reader.read(),deadline]);
      if(!chunk)return false;
      if(chunk.done){
        const error:unknown=JSON.parse(body+decoder.decode());
        return !!error&&typeof error==='object'&&Reflect.get(error,'code')===code;
      }
      bytes+=chunk.value.byteLength;
      if(bytes>8192)return false;
      body+=decoder.decode(chunk.value,{stream:true});
    }
  }catch{return false;}
  finally{
    clearTimeout(timeout);
    void reader.cancel().catch(()=>undefined);
  }
}

export class ZoomHttp {
  constructor(readonly access:ZoomAccess,readonly fetcher:typeof fetch=globalThis.fetch,
    readonly beforeWrite?:(ctx:RuntimeContext,connectionId:string)=>Promise<void>){}
  async request(ctx:RuntimeContext,connectionId:string,path:string,method='GET',body?:unknown):Promise<unknown> {
    if(!path.startsWith('/')||path.startsWith('//')||path.includes('#'))throw new TypeError('Zoom API relative path required');
    const original=Object.freeze({...await this.access.token(ctx,connectionId)});
    const {accessToken,accountId,hostUserId}=original;
    if(method!=='GET'){await this.beforeWrite?.(ctx,connectionId);await checkRegistrationMutationBoundary(ctx,connectionId);}
    const send=async(accessToken:string):Promise<Response>=>{
      try {
        return await this.fetcher('https://api.zoom.us/v2'+path,{
          method,redirect:'error',signal:AbortSignal.timeout(10_000),
          headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},
          ...(body===undefined?{}:{body:JSON.stringify(body)}),
        });
      } catch {
        if(method!=='GET')throw new ZoomTransportUncertain();
        throw new ZoomApiError(0,'network-unavailable');
      }
    };
    let response=await send(accessToken);
    // One retry for an explicitly rejected read token. Mutations keep their original outcome.
    if(method==='GET'&&response.status===401&&this.access.refreshRejectedAccessToken&&await reportsZoomErrorCode(response,124)){
      const fresh=Object.freeze({...await this.access.refreshRejectedAccessToken(ctx,connectionId,original)});
      if(fresh.accountId!==accountId||fresh.hostUserId!==hostUserId)throw new ZoomApiError(409,'grant-disconnected');
      if(fresh.accessToken!==accessToken||fresh.version!==original.version){
        response=await send(fresh.accessToken);
        if(response.status===401&&this.access.recordRejectedAccessToken&&await reportsZoomErrorCode(response,124)){
          await this.access.recordRejectedAccessToken(ctx,connectionId,fresh);
        }
      }
    }
    if(!response.ok) {
      if(method!=='GET' && response.status>=500)throw new ZoomTransportUncertain();
      let code=response.status===401?'grant-disconnected':'provider-error';
      if(method==='GET'&&response.status===404&&/^\/meetings\/[^/?]+(?:\?show_previous_occurrences=true)?$/u.test(path)&&await reportsZoomErrorCode(response,3001)){
        code='meeting-not-found';
      }
      throw new ZoomApiError(response.status,code,response.headers.get('retry-after')??undefined);
    }
    if(response.status===204)return undefined;
    let result:unknown;
    try {result=parseZoomJson(await response.text());}
    catch {
      if(method!=='GET')throw new ZoomTransportUncertain();
      throw new ZoomApiError(response.status,'invalid-response');
    }
    return result;
  }
}
