import {createHash} from 'node:crypto';
import type {SessionOrganizerAPI,AuthorizedMainContext} from '../../index.js';
import type {SessionRef,SessionCommands} from '../../contracts/sessions.js';
import type {ReadySessionRuntime,SessionRuntime} from './composition.js';
import {SessionHostAccessError,type SessionHostOperation,type SessionHostRequest,type VerifiedSessionHostRequest,type SessionHostResource} from './types.js';
import {inputDto,outputDto,freezeDto} from './dto.js';
import {MainZoomOAuthSetupError} from '../main/oauth.js';
import {ProviderRegistrySetupRequiredError,ProviderRegistryUnavailableError} from '../main/registryReconciliation.js';
import {ReminderSettingsConflictError,ReminderSettingsUnavailableError} from '../main/reminderPolicies.js';
import {sameContext} from './boundary.js';

/** IC binds these exact method/path literals and the original UTF-8 bytes. */
export const sessionHostRoutes=Object.freeze({
  '/sessions/runtime/organizer/overview':'organizer.overview',
  '/sessions/runtime/organizer/beginConnection':'organizer.beginConnection',
  '/sessions/runtime/organizer/completeConnection':'organizer.completeConnection',
  '/sessions/runtime/organizer/listImportable':'organizer.listImportable',
  '/sessions/runtime/organizer/importSession':'organizer.importSession',
  '/sessions/runtime/organizer/createSession':'organizer.createSession',
  '/sessions/runtime/organizer/updateSettings':'organizer.updateSettings',
  '/sessions/runtime/organizer/commandStatus':'organizer.commandStatus',
  '/sessions/runtime/organizer/connectionGrants':'organizer.connectionGrants',
  '/sessions/runtime/organizer/preview':'organizer.preview',
  '/sessions/runtime/organizer/setConnectionReminderPolicy':'organizer.setConnectionReminderPolicy',
  '/sessions/runtime/organizer/setProviderAudience':'organizer.setProviderAudience',
  '/sessions/runtime/organizer/getConnectionReminderPolicy':'organizer.getConnectionReminderPolicy',
  '/sessions/runtime/organizer/setSeriesReminderPolicy':'organizer.setSeriesReminderPolicy',
  '/sessions/runtime/organizer/getSeriesReminderPolicy':'organizer.getSeriesReminderPolicy',
  '/sessions/runtime/organizer/getProviderAudience':'organizer.getProviderAudience',
  '/sessions/runtime/organizer/reconcileProviderRegistrants':'organizer.reconcileProviderRegistrants',
  '/sessions/runtime/organizer/getOccurrenceReminders':'organizer.getOccurrenceReminders',
  '/sessions/runtime/organizer/setOccurrenceRemindersPaused':'organizer.setOccurrenceRemindersPaused',
  '/sessions/runtime/registration/register':'registration.register',
  '/sessions/runtime/registration/previewIdentityChange':'registration.previewIdentityChange',
  '/sessions/runtime/registration/confirmIdentityChange':'registration.confirmIdentityChange',
  '/sessions/runtime/registration/cancelRegistration':'registration.cancelRegistration',
  '/sessions/runtime/registration/resolveJoin':'registration.resolveJoin',
  '/sessions/runtime/events':'events',
  '/sessions/zoom/webhook':'webhook',
  '/sessions/zoom/deauthorization':'deauthorization',
} as const satisfies Record<string,SessionHostOperation>);
class SessionHttpInputError extends Error {}
class SessionHttpOutputError extends Error {}
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const registrySetupMessage='Provider registry setup required';
const failure=(code:string,status:number,message?:string)=>json(message===undefined?{error:{code}}:{error:{code,message}},status);
const runtimeFields=['organizationId','applicationId','environmentId','branchId','datasetConnectionId','automationActorId'] as const;
function verified(value:VerifiedSessionHostRequest,request:SessionHostRequest,now:number):VerifiedSessionHostRequest{
  if(!value||typeof value.authorize!=='function'||typeof value.isCurrent!=='function'||typeof value.close!=='function'||!value.context||!value.runtime)throw new SessionHostAccessError();
  const snapshot=Object.freeze({...value,context:Object.freeze({...value.context}),runtime:Object.freeze({...value.runtime}),
    authorize:value.authorize.bind(value),isCurrent:value.isCurrent.bind(value),close:value.close.bind(value)});
  if(snapshot.method!==request.method||snapshot.url!==request.url||snapshot.bodySha256!==request.bodySha256||snapshot.runtimeInstanceId!==request.runtimeInstanceId||
    runtimeFields.some(key=>snapshot.runtime[key]!==request.runtime[key])||snapshot.context.branchId!=='main'||
    ['organizationId','applicationId','environmentId'].some(key=>snapshot.context[key as keyof typeof snapshot.context]!==request.runtime[key as keyof typeof request.runtime])||
    typeof snapshot.context.actorId!=='string'||!snapshot.context.actorId.trim()||!Number.isFinite(snapshot.expiresAt)||snapshot.expiresAt<=now||snapshot.isCurrent()!==true)throw new SessionHostAccessError();
  return snapshot;
}
async function bytes(request:Request,limit:number,signal:AbortSignal){
  if(!request.body)return new Uint8Array();
  const reader=request.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  const abort=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
  try{while(true){if(signal.aborted)throw new SessionHostAccessError();const next=await reader.read();if(signal.aborted)throw new SessionHostAccessError();if(next.done)break;
    size+=next.value.byteLength;if(size>limit){await reader.cancel();throw new SessionHttpInputError();}chunks.push(next.value.slice());}
    const result=new Uint8Array(size);let offset=0;for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}return result;
  }finally{signal.removeEventListener('abort',abort);reader.releaseLock();}
}
function invoke(components:ReadySessionRuntime['components'],operation:Exclude<SessionHostOperation,'events'|'webhook'|'deauthorization'>,ctx:AuthorizedMainContext,body:Record<string,unknown>):Promise<unknown>{
  const organizer=components.services.organizer,registration=components.services.registration;
  switch(operation){
    case 'organizer.overview':return organizer.overview(ctx);
    case 'organizer.beginConnection':return organizer.beginConnection(ctx,body as Parameters<SessionOrganizerAPI['beginConnection']>[1]);
    case 'organizer.completeConnection':return organizer.completeConnection(ctx,body as Parameters<SessionOrganizerAPI['completeConnection']>[1]);
    case 'organizer.listImportable':return organizer.listImportable(ctx,body as Parameters<SessionOrganizerAPI['listImportable']>[1]);
    case 'organizer.importSession':return organizer.importSession(ctx,body as Parameters<SessionOrganizerAPI['importSession']>[1]);
    case 'organizer.createSession':return organizer.createSession(ctx,body as unknown as Parameters<SessionOrganizerAPI['createSession']>[1]);
    case 'organizer.updateSettings':return organizer.updateSettings(ctx,body as Parameters<SessionOrganizerAPI['updateSettings']>[1]);
    case 'organizer.commandStatus':return organizer.commandStatus(ctx,body as Parameters<SessionOrganizerAPI['commandStatus']>[1]);
    case 'organizer.connectionGrants':return organizer.connectionGrants(ctx,body as Parameters<SessionOrganizerAPI['connectionGrants']>[1]);
    case 'organizer.preview':return organizer.preview(ctx,body as Parameters<SessionOrganizerAPI['preview']>[1]);
    case 'organizer.setConnectionReminderPolicy':return organizer.setConnectionReminderPolicy(ctx,body as Parameters<SessionOrganizerAPI['setConnectionReminderPolicy']>[1]);
    case 'organizer.setProviderAudience':return organizer.setProviderAudience(ctx,body as Parameters<SessionOrganizerAPI['setProviderAudience']>[1]);
    case 'organizer.getConnectionReminderPolicy':return organizer.getConnectionReminderPolicy(ctx,body as Parameters<SessionOrganizerAPI['getConnectionReminderPolicy']>[1]);
    case 'organizer.setSeriesReminderPolicy':return organizer.setSeriesReminderPolicy(ctx,body as Parameters<SessionOrganizerAPI['setSeriesReminderPolicy']>[1]);
    case 'organizer.getSeriesReminderPolicy':return organizer.getSeriesReminderPolicy(ctx,body as Parameters<SessionOrganizerAPI['getSeriesReminderPolicy']>[1]);
    case 'organizer.getProviderAudience':return organizer.getProviderAudience(ctx,body as Parameters<SessionOrganizerAPI['getProviderAudience']>[1]);
    case 'organizer.getOccurrenceReminders':return organizer.getOccurrenceReminders(ctx,body as Parameters<SessionOrganizerAPI['getOccurrenceReminders']>[1]);
    case 'organizer.setOccurrenceRemindersPaused':return organizer.setOccurrenceRemindersPaused(ctx,body as Parameters<SessionOrganizerAPI['setOccurrenceRemindersPaused']>[1]);
    case 'organizer.reconcileProviderRegistrants':return organizer.reconcileProviderRegistrants(ctx,body as Parameters<SessionOrganizerAPI['reconcileProviderRegistrants']>[1]);
    case 'registration.register':return registration.register(ctx,body.ref as SessionRef,body.input as Parameters<SessionCommands['register']>[1]);
    case 'registration.previewIdentityChange':return registration.previewIdentityChange(ctx,body.registrationId as string,body.input as Parameters<SessionCommands['previewIdentityChange']>[1]);
    case 'registration.confirmIdentityChange':return registration.confirmIdentityChange(ctx,body.previewId as string,body.idempotencyKey as string);
    case 'registration.cancelRegistration':return registration.cancelRegistration(ctx,body.registrationId as string);
    case 'registration.resolveJoin':return registration.resolveJoin(ctx,body.ref as SessionRef);
  }
}
/** Fixed feature adapter; the mandatory host verifier performs actual authentication. */
export function createSessionHttpHandler(runtime:SessionRuntime):(request:Request)=>Promise<Response>{
  return async request=>{
    if(runtime.status!=='ready')return failure('setup-required',503);
    const url=new URL(request.url),operation=Object.hasOwn(sessionHostRoutes,url.pathname)?sessionHostRoutes[url.pathname as keyof typeof sessionHostRoutes]:undefined;
    if(!operation||url.origin!==new URL(runtime.configuration.publicBaseUrl).origin||url.search||url.hash||url.username||url.password)return failure('invalid-route',404);
    if(request.method!=='POST')return failure('method-not-allowed',405);
    if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type')??''))return failure('invalid-input',400);
    let owned:ReturnType<ReadySessionRuntime['requestController']>;try{owned=runtime.requestController();}catch{return failure('unavailable',503);}
    const {controller}=owned,signal=controller.signal,started=runtime.clock.now();
    let authority:VerifiedSessionHostRequest|undefined,closed=false,timer:unknown;
    const abort=()=>controller.abort();
    const close=()=>{if(closed)return;closed=true;runtime.clock.clearTimer(timer);request.signal.removeEventListener('abort',abort);owned.release();try{authority?.close();}catch{/* Local cancellation still invalidates execution. */}controller.abort();};
    let resolveAborted!:(value:Response)=>void;
    const aborted=new Promise<Response>(resolve=>{resolveAborted=resolve;});
    signal.addEventListener('abort',()=>{
      if(closed)return;
      close();
      // A timed-out uninstall can still require a fresh signed delivery.
      resolveAborted(operation==='deauthorization'?failure('unavailable',503):failure('access-denied',403));
    },{once:true});
    request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)abort();
    timer=runtime.clock.setTimer(abort,runtime.limits.requestMs);if(closed)runtime.clock.clearTimer(timer);
    const work=runtime.track((async()=>{
      let streaming=false;
      try{
        const original=await bytes(request,runtime.limits.maxBodyBytes,signal);if(signal.aborted)throw new SessionHostAccessError();
        let raw:string,parsed:unknown,body:Record<string,unknown>,resources:readonly SessionHostResource[];
        // Only original-byte decoding and input-schema validation can classify a
        // request as invalid input. Later failures may follow committed effects.
        try{
          raw=new TextDecoder('utf-8',{fatal:true}).decode(original);parsed=JSON.parse(raw) as unknown;
          ({body,resources}=inputDto(operation,parsed,runtime.runtime.applicationId));freezeDto(body);
          if(operation==='webhook'||operation==='deauthorization'){
            const event=(parsed as {event?:unknown})?.event;
            if(event!=='endpoint.url_validation'&&((operation==='deauthorization')!==(event==='app_deauthorized')))throw new TypeError('Callback kind mismatch');
          }
        }catch{throw new SessionHttpInputError();}
        const binding:SessionHostRequest=Object.freeze({operation,method:'POST',url:url.href,bodyBytes:Object.freeze(Array.from(original)),bodySha256:createHash('sha256').update(original).digest('hex'),
          resources,runtime:runtime.runtime,runtimeInstanceId:runtime.runtimeInstanceId});
        const headerValues:Record<string,string>={};request.headers.forEach((value,key)=>{headerValues[key]=value;});const headers=Object.freeze(headerValues);
        const candidate=await runtime.verifier.authenticate(binding,headers,signal);
        // Retain cleanup even when a verifier resolves after cancellation or returns an invalid binding.
        authority=candidate;if(signal.aborted||closed){try{candidate.close();}finally{throw new SessionHostAccessError();}}
        authority=verified(candidate,binding,runtime.clock.now());const retained=authority;
        runtime.clock.clearTimer(timer);timer=runtime.clock.setTimer(abort,Math.max(0,Math.min(started+runtime.limits.requestMs,retained.expiresAt)-runtime.clock.now()));
        if(operation==='events'){
          const authorize=async(selected:readonly SessionHostResource[])=>{
            try{return await runtime.runRequest({...binding,resources:selected},retained,signal,async()=>true);}catch{return false;}
          };
          const response=await runtime.runRequest(binding,retained,signal,components=>components.events.subscribe({context:retained.context,
            signal,expiresAt:Math.min(retained.expiresAt,started+runtime.limits.streamMs),
            authorize:()=>authorize(resources),...(body.mode==='collection'?{mode:'collection' as const,authorizeSession:(_ctx:AuthorizedMainContext,id:string)=>authorize([...resources,{kind:'session',id}])}:
              {mode:'sessions' as const,sessionIds:body.sessionIds as string[]})}));
          if(signal.aborted||closed)throw new SessionHostAccessError();
          const reader=response.body!.getReader();runtime.clock.clearTimer(timer);
          timer=runtime.clock.setTimer(abort,Math.max(0,Math.min(retained.expiresAt,started+runtime.limits.streamMs)-runtime.clock.now()));
          const stream=new ReadableStream<Uint8Array>({async pull(output){
            try{const next=await reader.read();if(next.done){close();output.close();return;}
              if(!await authorize(resources)||signal.aborted||retained.isCurrent()!==true||runtime.clock.now()>=retained.expiresAt){abort();await reader.cancel();output.close();return;}output.enqueue(next.value);
            }catch{abort();try{output.close();}catch{}}
          },async cancel(){abort();await reader.cancel();}});
          streaming=true;return new Response(stream,{headers:response.headers});
        }
        return await runtime.runRequest(binding,retained,signal,async components=>{
          if(operation==='webhook'||operation==='deauthorization'){
            const webhook=await runtime.verifier.webhook(binding,retained.context,headers,signal);
            await retained.authorize(resources);
            if(signal.aborted||runtime.clock.now()>=retained.expiresAt||retained.isCurrent()!==true||!sameContext(webhook.context,retained.context)||webhook.context.actorId!==runtime.runtime.automationActorId)throw new SessionHostAccessError();
            const result=await components.services.webhook.receive(webhook,raw,headers);
            return result.status===200?json(result.body):new Response(null,{status:result.status,headers:{'cache-control':'no-store'}});
          }
          const value=await invoke(components,operation,retained.context,body);
          try{return json(outputDto(operation,value));}catch{throw new SessionHttpOutputError();}
        });
      }catch(error){
        const reminderConflict=error instanceof ReminderSettingsConflictError&&(operation==='organizer.setConnectionReminderPolicy'||operation==='organizer.setSeriesReminderPolicy'||operation==='organizer.setProviderAudience'||operation==='organizer.setOccurrenceRemindersPaused');
        const reminderUnavailable=error instanceof ReminderSettingsUnavailableError&&(operation==='organizer.getConnectionReminderPolicy'||operation==='organizer.getSeriesReminderPolicy'||operation==='organizer.getProviderAudience'||operation==='organizer.getOccurrenceReminders'||operation==='organizer.setOccurrenceRemindersPaused');
        const registrySetup=error instanceof ProviderRegistrySetupRequiredError&&operation==='organizer.reconcileProviderRegistrants';
        const registryUnavailable=error instanceof ProviderRegistryUnavailableError&&operation==='organizer.reconcileProviderRegistrants';
        return error instanceof MainZoomOAuthSetupError?failure('setup-required',503):error instanceof SessionHttpInputError?failure('invalid-input',400):error instanceof SessionHttpOutputError?failure('unavailable',503):reminderConflict?failure('conflict',409):reminderUnavailable?failure('unavailable',503):registrySetup?failure('setup-required',503,registrySetupMessage):registryUnavailable?failure('unavailable',503):failure('access-denied',403);
      }
      finally{if(!streaming)close();}
    })());
    return Promise.race([work,aborted]);
  };
}
