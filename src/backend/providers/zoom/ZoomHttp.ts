import {checkRegistrationMutationBoundary} from '../../registration/MutationBoundary.js';
import type {RuntimeContext} from '@linked.cm/notifications';

export class ZoomApiError extends Error {
  constructor(readonly status:number,readonly code:string,readonly retryAfter?:string) {
    // Never echo provider response bodies, request URLs, tokens or personal links.
    super('Zoom API request failed');this.name='ZoomApiError';
  }
}
export class ZoomTransportUncertain extends Error {
  constructor(){super('Zoom operation outcome requires reconciliation');this.name='ZoomTransportUncertain';}
}
export interface ZoomAccess {
  /** Must validate the org/app grant and resolve credentials on the backend. */
  token(ctx:RuntimeContext,connectionId:string):Promise<{accessToken:string;hostUserId:string;accountId:string}>;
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

export class ZoomHttp {
  constructor(readonly access:ZoomAccess,readonly fetcher:typeof fetch=globalThis.fetch,
    readonly beforeWrite?:(ctx:RuntimeContext,connectionId:string)=>Promise<void>){}
  async request(ctx:RuntimeContext,connectionId:string,path:string,method='GET',body?:unknown):Promise<unknown> {
    if(!path.startsWith('/')||path.startsWith('//')||path.includes('#'))throw new TypeError('Zoom API relative path required');
    const grant=await this.access.token(ctx,connectionId);
    if(method!=='GET'){await this.beforeWrite?.(ctx,connectionId);await checkRegistrationMutationBoundary(ctx,connectionId);}
    let response:Response;
    try {
      response=await this.fetcher('https://api.zoom.us/v2'+path,{
        method,redirect:'error',headers:{Authorization:'Bearer '+grant.accessToken,'Content-Type':'application/json'},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),
      });
    } catch {
      if(method!=='GET')throw new ZoomTransportUncertain();
      throw new ZoomApiError(0,'network-unavailable');
    }
    // No automatic writes/retries: 5xx could have committed before failing.
    if(!response.ok) {
      if(method!=='GET' && response.status>=500)throw new ZoomTransportUncertain();
      throw new ZoomApiError(response.status,response.status===401?'grant-disconnected':'provider-error',response.headers.get('retry-after')??undefined);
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
