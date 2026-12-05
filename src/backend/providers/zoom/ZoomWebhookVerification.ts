import {createHmac,timingSafeEqual,createHash} from 'node:crypto';
import type {RuntimeContext} from '@linked.cm/notifications';
import {parseInstant} from '@linked.cm/notifications/models';
import {record,parseZoomJson,identifier} from './ZoomHttp.js';

export interface ZoomWebhookBinding {
  /** Host-resolved automation context; never accepted from webhook JSON. */
  context:RuntimeContext;
  connectionId:string;
  accountId:string;
  secret:string;
}
export type ZoomWebhookResult={status:200;body:{plainToken:string;encryptedToken:string}}|
  {status:204}|{status:400|401|403|503};

export interface VerifiedZoomEvent {eventKind:string;eventId:string;eventTimestamp:number;providerSessionId?:string}
/** Pure raw-byte verification shared by both backend compositions. */
export function verifyZoomWebhook(binding:ZoomWebhookBinding,rawBody:string,headers:Readonly<Record<string,string|undefined>>,clock:()=>Date,maxClockSkewSeconds:number):ZoomWebhookResult|VerifiedZoomEvent {
    const timestamp=headers['x-zm-request-timestamp'];
    const signature=headers['x-zm-signature'];
    if(!binding.secret||!timestamp||!/^\d+$/.test(timestamp)||!signature||!/^v0=[a-f0-9]{64}$/.test(signature))return {status:401};
    const now=clock();
    if(Math.abs(now.getTime()/1000-Number(timestamp))>maxClockSkewSeconds)return {status:401};
    const expected='v0='+createHmac('sha256',binding.secret).update('v0:'+timestamp+':'+rawBody).digest('hex');
    if(!timingSafeEqual(Buffer.from(expected),Buffer.from(signature)))return {status:401};
    let body:Record<string,unknown>,payload:Record<string,unknown>;
    try {body=record(parseZoomJson(rawBody));payload=record(body.payload);}catch{return {status:400};}
    if(body.event==='endpoint.url_validation'){
      if(typeof payload.plainToken!=='string')return {status:400};
      return {status:200,body:{plainToken:payload.plainToken,
        encryptedToken:createHmac('sha256',binding.secret).update(payload.plainToken).digest('hex')}};
    }
    const eventKind=body.event;
    // Blank binding is uninstall-replay only. The signed payload must still name a real account,
    // and every other event keeps the exact current-account check.
    if(binding.accountId===''){
      if(eventKind!=='app_deauthorized')return {status:403};
      try{identifier(payload.account_id);}catch{return {status:403};}
    }else if(payload.account_id!==binding.accountId)return {status:403};
    let eventTimestamp=body.event_ts;
    if(eventKind==='app_deauthorized'&&eventTimestamp===undefined)eventTimestamp=payload.event_ts;
    // A valid signed provider deauthorization_time is the uninstall instant. Outer event_ts still
    // stands alone, and a present but non-integral event_ts stays a rejection.
    const eventTimestampValid=typeof eventTimestamp==='number'&&Number.isSafeInteger(eventTimestamp);
    if(eventKind==='app_deauthorized'&&typeof payload.deauthorization_time==='string'&&(eventTimestamp===undefined||eventTimestampValid)){
      try{eventTimestamp=parseInstant(payload.deauthorization_time).getTime();}catch{return {status:400};}
    }
    if(typeof eventKind!=='string'||typeof eventTimestamp!=='number'||!Number.isSafeInteger(eventTimestamp))return {status:400};
    if(eventKind==='app_deauthorized'&&!Number.isFinite(new Date(eventTimestamp).getTime()))return {status:400};
    let providerSessionId:string|undefined;
    if(eventKind!=='app_deauthorized'){
      try {providerSessionId=identifier(record(payload.object).id);}catch{return {status:400};}
    }
    // Never persist full webhook bodies: they may contain personal join links and email.
    // The deterministic body hash covers equivalent redelivery; different old events
    // schedule fresh reads, never overwrite state from their stale payload.
    const eventId=createHash('sha256').update(rawBody).digest('hex');
    return {eventKind,eventId,eventTimestamp,...(providerSessionId?{providerSessionId}:{})};

}
