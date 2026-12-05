import {createHmac,createHash} from 'node:crypto';
import {afterEach,expect,expectTypeOf,it,vi} from 'vitest';
import {verifyZoomWebhook as mainVerify,type ZoomWebhookBinding,type ZoomWebhookResult,type VerifiedZoomEvent} from '../src/mainBackend.js';
import {verifyZoomWebhook as zoomVerify} from '../src/zoom.js';
import type * as Zoom from '../src/zoom.js';
import {verifyZoomWebhook as implementation} from '../src/backend/providers/zoom/ZoomWebhookVerification.js';
import * as root from '../src/index.js';
import * as client from '../src/client/index.js';
const timestamp='1793952000',clock=()=>new Date(Number(timestamp)*1000);
const binding:ZoomWebhookBinding={context:{organizationId:'unit-org',applicationId:'unit-app',environmentId:'unit-env',branchId:'main',actorId:'unit-actor'},connectionId:'connection',accountId:'account',secret:'synthetic-unit-secret'};
const raw=JSON.stringify({event:'meeting.updated',event_ts:Number(timestamp),payload:{account_id:'account',object:{id:'123',topic:'日本語 café 🕊'}}});
const sign=(body:string,time=timestamp)=>({'x-zm-request-timestamp':time,'x-zm-signature':'v0='+createHmac('sha256',binding.secret).update('v0:'+time+':'+body).digest('hex')});
afterEach(()=>vi.restoreAllMocks());
it('both backend barrels expose the existing function and complete types; browser barrels do not',()=>{
 expect(mainVerify).toBe(implementation);expect(zoomVerify).toBe(implementation);
 expect(root).not.toHaveProperty('verifyZoomWebhook');expect(client).not.toHaveProperty('verifyZoomWebhook');
 expectTypeOf<ZoomWebhookBinding>().toEqualTypeOf<Zoom.ZoomWebhookBinding>();
 expectTypeOf<ZoomWebhookResult>().toEqualTypeOf<Zoom.ZoomWebhookResult>();
 expectTypeOf<VerifiedZoomEvent>().toEqualTypeOf<Zoom.VerifiedZoomEvent>();
 expectTypeOf<ReturnType<typeof mainVerify>>().toEqualTypeOf<ZoomWebhookResult|VerifiedZoomEvent>();
});
it.each([['main',mainVerify],['zoom',zoomVerify]] as const)('%s authenticates exact Unicode body bytes and rejects altered bodies/signatures/timestamps',(_name,verify)=>{
 const valid:VerifiedZoomEvent={eventKind:'meeting.updated',eventId:createHash('sha256').update(raw).digest('hex'),eventTimestamp:Number(timestamp),providerSessionId:'123'};
 expect(verify(binding,raw,sign(raw),clock,300)).toEqual(valid);
 for(const altered of [raw+' ',raw.replace('café','café'),raw.replace('123','456')]){
  expect(verify(binding,altered,sign(raw),clock,300)).toEqual({status:401});
  expect(verify(binding,altered,sign(altered),clock,300)).toHaveProperty('eventKind','meeting.updated');
 }
 for(const signature of ['v0='+'0'.repeat(64),'v1='+'a'.repeat(64),'v0=abc',''])expect(verify(binding,raw,{...sign(raw),'x-zm-signature':signature},clock,300)).toEqual({status:401});
 for(const time of ['NaN','1e9','-1','1793952000.1','',String(Number(timestamp)-301),String(Number(timestamp)+301)])expect(verify(binding,raw,sign(raw,time),clock,300)).toEqual({status:401});
 for(const offset of [-300,300])expect(verify(binding,raw,sign(raw,String(Number(timestamp)+offset)),clock,300)).toEqual(valid);
 expect(verify(binding,raw,sign(raw),clock,300)).toEqual(valid);
});
it('signed account and malformed payload refusals retain nearby valid controls',()=>{
 const wrong=raw.replace('"account"','"other-account"');
 expect(mainVerify(binding,wrong,sign(wrong),clock,300)).toEqual({status:403});
 expect(mainVerify(binding,'{',sign('{'),clock,300)).toEqual({status:400});
 expect(mainVerify(binding,raw,sign(raw),clock,300)).toHaveProperty('providerSessionId','123');
 const challenge=JSON.stringify({event:'endpoint.url_validation',payload:{plainToken:'挑战🕊'}});
 expect(mainVerify(binding,challenge,sign(challenge),clock,300)).toEqual({status:200,body:{plainToken:'挑战🕊',encryptedToken:createHmac('sha256',binding.secret).update('挑战🕊').digest('hex')}});
});
it('accepts documented deauthorization timestamps only on the deauthorization event',()=>{
 const event='app_deauthorized',account_id=binding.accountId,time=clock().toISOString();
 const verify=(value:unknown)=>{
   const body=JSON.stringify(value);
   return mainVerify(binding,body,sign(body),clock,300);
 };
 expect(verify({event,payload:{account_id,deauthorization_time:time}})).toMatchObject({eventKind:event,eventTimestamp:clock().getTime()});
 expect(verify({event,payload:{account_id,event_ts:clock().getTime()}})).toMatchObject({eventKind:event,eventTimestamp:clock().getTime()});
 expect(verify({event,event_ts:clock().getTime(),payload:{account_id}})).toMatchObject({eventKind:event,eventTimestamp:clock().getTime()});
 expect(verify({event,payload:{account_id,deauthorization_time:'2026-02-30T12:00:00Z'}})).toEqual({status:400});
 expect(verify({event,payload:{account_id:'other',deauthorization_time:time}})).toEqual({status:403});
 expect(verify({event,event_ts:null,payload:{account_id,deauthorization_time:time}})).toEqual({status:400});
 expect(verify({event:'meeting.updated',payload:{account_id,event_ts:clock().getTime(),object:{id:'123'}}})).toEqual({status:400});
});
it('verification is synchronous, reads no private context and triggers no effects or input mutation',()=>{
 const denied=vi.fn(()=>{throw Error('unexpected I/O');});
 vi.stubGlobal('fetch',denied);vi.spyOn(globalThis,'setTimeout').mockImplementation(denied);vi.spyOn(globalThis,'setInterval').mockImplementation(denied);
 const privateBinding={...binding,get context():ZoomWebhookBinding['context']{throw Error('private context access');}};
 Object.freeze(privateBinding);const headers=Object.freeze(sign(raw));const before=JSON.stringify(headers);
 try {
  expect(mainVerify(privateBinding,raw,headers,clock,300)).toHaveProperty('eventKind','meeting.updated');
  expect(mainVerify(privateBinding,raw+' ',headers,clock,300)).toEqual({status:401});
  expect(denied).not.toHaveBeenCalled();expect(JSON.stringify(headers)).toBe(before);
  expect(()=>fetch('https://synthetic.invalid')).toThrow('unexpected I/O');expect(denied).toHaveBeenCalledTimes(1);
 }finally{vi.unstubAllGlobals();}
});
