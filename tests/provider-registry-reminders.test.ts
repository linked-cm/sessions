import {afterEach,describe,it,expect,vi} from 'vitest';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {connectionId} from './fixtures/main-dsl.js';
import {Session,SessionSyncCheckpoint,SessionReminderSource,SessionProviderRegistrant,SessionReminderAudience,SessionOccurrence,SessionReminderPolicy} from '../src/shapes/models.js';
import {DeliveryAttempt,NotificationDestination,NotificationPreference} from '@linked.cm/notifications/models';
import {deliveryKey} from '@linked.cm/notifications';
import {NotificationTemplates} from '@linked.cm/notifications/channels';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {OccurrenceReminderStore} from '../src/backend/main/occurrenceReminders.js';
import {providerRegistryCompletedObservationRevision,providerRegistryPrivateAad} from '../src/backend/main/registryIdentity.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import type {SessionRuntimeOptions} from '../src/backend/host/types.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
type ZeptoHttp=Extract<SessionRuntimeOptions['channels']['adapters'][number],{kind:'zeptomail'}>['options']['http'];
const now=new Date('2026-12-01T00:30:00Z'),meeting={id:'90071992547409931234',type:8,topic:'Synthetic call',start_time:'2026-12-01T01:00:00Z',duration:60,timezone:'UTC',occurrences:[{occurrence_id:'o1',start_time:'2026-12-01T01:00:00Z',duration:60}],settings:{approval_type:0,registration_type:2}};
const policy={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known' as const};
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
async function setup(count=2,activated=true,mode:'normal'|'credential-error'|'outbound-error'|'preference-disable'='normal',nativeAbsence?:{value:null|undefined},deliveryConcurrency?:number){
 vi.useFakeTimers();vi.setSystemTime(now);const f=hostFixture(),providerMeeting=structuredClone(meeting);if(deliveryConcurrency!==undefined)f.options.automation.deliveryConcurrency=deliveryConcurrency;const projected=nativeAbsence?nativeOptionalRows(f,nativeAbsence.value):undefined;f.options.configuration!.providerRegistry={locale:'en'};if(activated)f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};
 let credentialHook:(()=>Promise<void>)|undefined;const sent:unknown[]=[],send=vi.fn(async(input:unknown)=>{sent.push(structuredClone(input));if(mode==='outbound-error')throw Object.assign(new Error('private0@example.test https://zoom.us/j/123?tk=private0'),{cause:'private0@example.test https://zoom.us/j/123?tk=private0'});}),http=vi.fn<ZeptoHttp>(async()=>({status:200,body:{message:'OK'}}));f.options.channels.adapters=mode==='credential-error'||mode==='preference-disable'?[{kind:'zeptomail',options:{providerAccountId:'email-fixture',endpoint:'https://api.example.test/email',authorization:async()=>{if(mode==='credential-error')throw Object.assign(new Error('private0@example.test https://zoom.us/j/123?tk=private0'),{cause:'private0@example.test https://zoom.us/j/123?tk=private0'});await credentialHook?.();return 'synthetic-authorization';},sender:{address:'from@example.test',name:'Fixture'},http}}]:[{kind:'linked-email',options:{providerAccountId:'email-fixture',sender:{address:'from@example.test',name:'Fixture'},sendEmail:send}}];f.options.channels.templates=[{key:'session.reminder',version:'1',locales:{en:{title:'Reminder',subject:'Reminder',text:'Join {{joinUrl}}',html:'<a href="{{joinUrl}}">Join</a>',requiredVariables:['joinUrl']}}},{key:'session.changed',version:'1',locales:{en:{title:'Changed',subject:'Changed',text:'{{joinUrl}}',html:'{{joinUrl}}',requiredVariables:['joinUrl']}}}];
 f.fetcher.mockImplementation(async(input?:unknown)=>{const url=new URL(String(input));if(url.hostname!=='api.zoom.us')throw new Error('Synthetic unexpected host');if(url.pathname.endsWith('/registrants'))return Response.json({registrants:url.searchParams.get('status')==='approved'?Array.from({length:count+1},(_,i)=>({id:'r'+i,email:`private${i}@example.test`,status:'approved',join_url:`https://zoom.us/j/123?tk=private${i}`})):url.searchParams.get('status')==='pending'?[{id:'pending',email:'pending@example.test',status:'pending',join_url:'https://zoom.us/j/123?tk=pending'}]:[],next_page_token:''});return Response.json(providerMeeting);});
 const runtime=f.make();let sessionId='',occurrenceId='';await runtime.runNative(ctx,async c=>{await c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresAt:'2027-01-01T00:00:00.000Z',scopes:['synthetic'],accountId:'acct',hostUserId:'synthetic-host'});const result=await c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id});sessionId=result.sessionId;occurrenceId=f.ds.all(SessionOccurrence)[0].id;await c.services.reminderPolicies.setSeries(ctx,{sessionId,expectedRevision:null,policy});await c.services.reminderPolicies.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});await c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId});});
 const last=f.ds.all(SessionProviderRegistrant).find((r:{providerRegistrantId:string})=>r.providerRegistrantId==='r'+count);f.ds.all(NotificationDestination).find((d:{personId:string})=>d.personId===last.personId).revokedAt=new Date(now);
 return{...f,runtime,sent,send,http,projected,setCredentialHook:(hook:()=>Promise<void>)=>{credentialHook=hook;},providerMeeting,sessionId,occurrenceId,worker:{...ctx,actorId:'worker'},stop:()=>runtime.stop()};
}
describe('owned registry reminder host integration',()=>{
 it('keeps a cleared audience ineligible until a new roster publishes complete coverage',async()=>{
  const fixture=await setup(1);
  try{
   const audience=fixture.ds.all(SessionReminderAudience)[0];
   audience.health='stale';
   audience.coverageRevision='';
   const due=()=>fixture.runtime.runNative(fixture.worker,active=>active.source.read(fixture.worker,now.toISOString(),'due-only'));
   expect(await due()).toEqual([]);
   expect(await fixture.runtime.runNative(ctx,active=>active.services.organizer.reconcileProviderRegistrants(ctx,{
    sessionId:fixture.sessionId,
   }))).toMatchObject({state:'synced'});
   expect(fixture.ds.all(SessionReminderAudience)[0].coverageRevision).toMatch(/^[0-9a-f]{64}$/u);
   expect(await due()).toHaveLength(1);
  }finally{await fixture.stop();}
 });
 it('refuses malformed nonempty coverage during reminder planning',async()=>{
  const fixture=await setup(1);
  try{
   fixture.ds.all(SessionReminderAudience)[0].coverageRevision='invalid-coverage';
   await expect(fixture.runtime.runNative(fixture.worker,active=>
    active.source.read(fixture.worker,now.toISOString(),'due-only'))).rejects.toThrow('Registry reminder execution unavailable');
   expect(fixture.send).not.toHaveBeenCalled();
  }finally{await fixture.stop();}
 });
 it.each([false,true])('repairs an unrecorded no-send before the next scheduled batch (expired=%s)',async expired=>{
  const s=await setup(1);
  try{
   const read=s.ds.selectQuery.bind(s.ds),update=s.ds.updateQuery.bind(s.ds);
   let readsLost=0,writesLost=0;
   s.ds.selectQuery=async query=>{
    if(readsLost===0&&s.ds.all(DeliveryAttempt).length===1&&query.toJSON().shape===SessionOccurrence.shape.id){
     readsLost++;
     throw new Error('Synthetic post-attempt graph read outage');
    }
    return read(query);
   };
   s.ds.updateQuery=async query=>{
    const entry=query.toJSON();
    if(writesLost===0&&entry.shape===DeliveryAttempt.shape.id&&entry.data?.state==='failed'){
     writesLost++;
     throw new Error('Synthetic failure to record that no send happened');
    }
    return update(query);
   };
   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await expect(poll()).rejects.toBeInstanceOf(AggregateError);
   expect({readsLost,writesLost}).toEqual({readsLost:1,writesLost:1});
   expect(s.ds.all(DeliveryAttempt).map(row=>row.state)).toEqual(['attempting']);
   expect(s.send).not.toHaveBeenCalled();

   if(expired)vi.setSystemTime(now.getTime()+3*60000);
   await poll();
   await poll();
   expect(s.ds.all(DeliveryAttempt).map(row=>row.state)).toEqual(expired?['failed']:['failed','accepted']);
   expect(s.send).toHaveBeenCalledTimes(expired?0:1);
   if(!expired)expect(JSON.stringify(s.sent[0])).toContain('tk=private0');
  }finally{await s.stop();}
 });
 it('drains parallel handoffs before a queued pause and accepts the remaining recipients once after resume',async()=>{
  const s=await setup(5,true,'normal',undefined,2);
  const firstTwo=deferred<void>(),release=deferred<void>();
  const handler=createSessionHttpHandler(s.runtime);
  const status=()=>handler(s.request('organizer/getOccurrenceReminders',{occurrenceId:s.occurrenceId}));
  const setPaused=(paused:boolean,expectedGeneration:string)=>handler(s.request('organizer/setOccurrenceRemindersPaused',{
    occurrenceId:s.occurrenceId,paused,expectedGeneration,
  }));
  let inFlight=0,maxInFlight=0,sending:Promise<void>|undefined,pausing:Promise<Response>|undefined;
  try{
   const ready=await (await status()).json();
   expect(ready.state).toBe('ready');
   s.send.mockImplementation(async()=>{
    inFlight++;
    maxInFlight=Math.max(maxInFlight,inFlight);
    if(inFlight===2)firstTwo.resolve();
    await release.promise;
    inFlight--;
   });
   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   sending=poll();
   await Promise.race([firstTwo.promise,sending.then(()=>{throw new Error('Expected two overlapping handoffs');})]);
   expect(s.send).toHaveBeenCalledTimes(2);

   const coordinator=s.runtime.components.services.coordinator;
   const queued=vi.spyOn(coordinator,'runSchedule');
   const target=sessionSchedulePath(ctx,connectionId,s.sessionId,s.occurrenceId);
   pausing=setPaused(true,ready.generation);
   await vi.waitFor(()=>expect(queued.mock.calls.some(([paths])=>JSON.stringify(paths)===JSON.stringify([target]))).toBe(true));
   expect(s.send).toHaveBeenCalledTimes(2);
   release.resolve();
   await sending;
   const paused=await pausing;
   expect(paused.status).toBe(200);
   expect(s.send).toHaveBeenCalledTimes(2);
   await poll();
   expect(s.send).toHaveBeenCalledTimes(2);

   expect((await setPaused(false,(await paused.json()).generation)).status).toBe(200);
   await poll();
   await poll();
   expect(maxInFlight).toBe(2);
   const received=s.send.mock.calls.map(([input])=>(input as {to:{email_address:{address:string}}[];htmlbody:string}));
   expect(received).toHaveLength(5);
   expect(new Set(received.map(input=>input.to[0]!.email_address.address))).toHaveLength(5);
   expect(received.every(input=>input.htmlbody.includes('?tk='+input.to[0]!.email_address.address.split('@')[0]))).toBe(true);
  }finally{
   release.resolve();
   await Promise.allSettled([sending,pausing]);
   await s.stop();
  }
 });
 it('applies a queued series disable before the second handoff while another series on the same connection can change',async()=>{
  const s=await setup(2),entered=deferred<void>(),release=deferred<void>();
  let sending:Promise<void>|undefined;
  let pausing:Promise<{revision:string}>|undefined;
  let changingNeighbor:Promise<{revision:string}>|undefined;
  try{
   const neighborSessionId='https://test.example/another-series';
   s.ds.seed(Session,{...ctx,id:neighborSessionId,connection:{id:connectionId},providerSessionId:'different-zoom-meeting',title:meeting.topic,revision:'neighbor-r1'});
   const neighborPolicy=await s.runtime.runNative(ctx,async c=>{
    return c.services.reminderPolicies.setSeries(ctx,{sessionId:neighborSessionId,expectedRevision:null,policy:{...policy,offsetsMinutes:[60]}});
   });
   s.send.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
   await s.runtime.start();
   sending=s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await entered.promise;
   const coordinator=s.runtime.components.services.coordinator;
   const queued=vi.spyOn(coordinator,'runSchedule');
   const before=s.ds.all(SessionReminderPolicy)[0];
   pausing=s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setSeries(ctx,{
    sessionId:s.sessionId,expectedRevision:before.revision,policy:{...policy,enabled:false},
   }));
   await vi.waitFor(()=>expect(queued.mock.calls.map(([paths])=>paths)).toContainEqual([sessionSchedulePath(ctx,connectionId,s.sessionId)]));
   expect(s.ds.all(SessionReminderPolicy)[0].enabled).toBe(true);
   changingNeighbor=s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setSeries(ctx,{
    sessionId:neighborSessionId,expectedRevision:neighborPolicy.revision,policy:{...policy,offsetsMinutes:[45]},
   }));
   await vi.waitFor(()=>expect(s.ds.all(SessionReminderPolicy).find(row=>row.session.id===neighborSessionId)?.offsetsMinutes).toEqual([45]));
   await changingNeighbor;
   expect(s.ds.all(SessionReminderPolicy)[0].enabled).toBe(true);
   release.resolve();
   await Promise.all([sending,pausing]);
   expect(s.ds.all(SessionReminderPolicy)[0].enabled).toBe(false);
   expect(s.send).toHaveBeenCalledTimes(1);
   const paused=s.ds.all(SessionReminderPolicy)[0];
   await s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setSeries(ctx,{
    sessionId:s.sessionId,expectedRevision:paused.revision,policy,
   }));
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(2);
   const addressed=s.send.mock.calls.map(([input])=>(input as {to:{email_address:{address:string}}[]}).to[0]!.email_address.address);
   expect(new Set(addressed)).toEqual(new Set(['private0@example.test','private1@example.test']));
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(2);
  }finally{
   release.resolve();
   await Promise.allSettled([sending,pausing,changingNeighbor]);
   await s.stop();
  }
 });
 it('withholds queued old reminders when Zoom moves the meeting to another day during handoff',async()=>{
  const s=await setup(2),entered=deferred<void>(),release=deferred<void>();
  let sending:Promise<void>|undefined;
  let moving:Promise<unknown>|undefined;
  try{
   s.send.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
   await s.runtime.start();
   sending=s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await entered.promise;
   const queued=vi.spyOn(s.runtime.components.services.coordinator,'runSchedule');
   s.providerMeeting.start_time='2026-12-02T01:00:00Z';
   s.providerMeeting.occurrences[0]!.start_time=s.providerMeeting.start_time;
   moving=s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   await vi.waitFor(()=>expect(queued.mock.calls.map(([paths])=>paths)).toContainEqual([sessionSchedulePath(ctx,connectionId,s.sessionId)]));
   expect(s.ds.all(SessionOccurrence)[0].startUtc).toEqual(new Date('2026-12-01T01:00:00Z'));
   release.resolve();
   await Promise.all([sending,moving]);
   expect(s.send).toHaveBeenCalledTimes(1);
   expect(s.ds.all(SessionOccurrence)[0].startUtc).toEqual(new Date(s.providerMeeting.start_time));
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   const projected=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   expect(projected.filter(item=>item.template.key==='session.reminder').map(item=>item.dueAt)).toEqual([
    '2026-12-02T00:30:00.000Z','2026-12-02T00:30:00.000Z',
   ]);
  }finally{
   release.resolve();
   await Promise.allSettled([sending,moving]);
   await s.stop();
  }
 });
 it('sends a due reminder while another series holds its graph checkpoint on the same connection',async()=>{
  const s=await setup(1),entered=deferred<void>(),release=deferred<void>();
  let updating:Promise<unknown>|undefined;
  let sending:Promise<void>|undefined;
  try{
   const future=structuredClone(meeting);
   future.id='90071992547409931235';
   future.start_time='2026-12-04T01:00:00Z';
   future.occurrences[0]!.start_time=future.start_time;
   const fetch=s.fetcher.getMockImplementation()!;
   s.fetcher.mockImplementation(async(...args)=>{
    const url=new URL(String(args[0]));
    return url.pathname.endsWith('/'+future.id)?Response.json(future):fetch(...args);
   });
   const reconcileFuture=()=>s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:future.id}));
   const synced=await reconcileFuture();
   expect(synced.state).toBe('synced');
   const checkpoint=s.ds.all(SessionSyncCheckpoint).find(row=>row.session.id===synced.sessionId);
   expect(checkpoint).toBeDefined();

   const [due]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   expect(due?.source.id).toBe(s.occurrenceId);
   const update=s.ds.updateQuery.bind(s.ds);
   s.ds.updateQuery=async query=>{
    const request=query.toJSON(),result=await update(query);
    if(request.shape===SessionSyncCheckpoint.shape.id&&request.data?.state==='syncing'&&JSON.stringify(request.where).includes(checkpoint!.id)){
     entered.resolve();
     await release.promise;
    }
    return result;
   };
   future.start_time='2026-12-05T01:00:00Z';
   future.occurrences[0]!.start_time=future.start_time;
   updating=reconcileFuture();
   await Promise.race([entered.promise,updating.then(()=>{throw new Error('Series update missed checkpoint boundary');})]);
   expect(s.ds.all(SessionSyncCheckpoint).find(row=>row.id===checkpoint!.id)?.state).toBe('syncing');

   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   sending=s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await vi.waitFor(()=>expect(s.send).toHaveBeenCalledOnce());
   await sending;
   expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(due!)))).toMatchObject([{outcome:'accepted'}]);
   expect(s.ds.all(SessionSyncCheckpoint).find(row=>row.id===checkpoint!.id)?.state).toBe('syncing');

   release.resolve();
   await expect(updating).resolves.toMatchObject({state:'synced'});
   expect(s.ds.all(SessionSyncCheckpoint).find(row=>row.id===checkpoint!.id)?.state).toBe('synced');
  }finally{
   release.resolve();
   await Promise.allSettled([updating,sending]);
   await s.stop();
  }
 });
 it('defers a locked future observation without dropping a due sibling from the timer pass',async()=>{
  const s=await setup(1),entered=deferred<void>(),release=deferred<void>();
  let holding:Promise<void>|undefined;
  let planning:Promise<readonly unknown[]>|undefined;
  try{
   s.providerMeeting.occurrences.push({occurrence_id:'future',start_time:'2026-12-04T01:00:00Z',duration:60});
   await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   const future=s.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='future');
   expect(future).toBeDefined();
   const observed=()=>s.ds.all(SessionReminderSource).some(row=>row.occurrence.id===future!.id);
   expect(observed()).toBe(false);
   const due=()=>s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString(),'due-only'));
   const coordinator=s.runtime.components.services.coordinator;
   holding=coordinator.runSchedule([sessionSchedulePath(ctx,connectionId,s.sessionId,future!.id)],async()=>{
    entered.resolve();
    await release.promise;
   });
   await entered.promise;
   let settled=false;
   planning=due().finally(()=>{settled=true;});
   await vi.waitFor(()=>expect(settled).toBe(true));
   expect(await planning).toMatchObject([{source:{id:s.occurrenceId}}]);
   expect(observed()).toBe(false);

   release.resolve();
   await holding;
   expect(await due()).toMatchObject([{source:{id:s.occurrenceId}}]);
   expect(observed()).toBe(true);
  }finally{
   release.resolve();
   await Promise.allSettled([holding,planning]);
   await s.stop();
  }
 });
 it('delivers a later due candidate before a busy first occurrence and retries the first after release',async()=>{
  const s=await setup(1),entered=deferred<void>(),release=deferred<void>();
  let holding:Promise<void>|undefined;
  let sending:Promise<void>|undefined;
  try{
   s.providerMeeting.occurrences.push({occurrence_id:'another-due',start_time:'2026-12-01T00:59:00Z',duration:60});
   await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   const other=s.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='another-due');
   const excluded=s.ds.all(SessionProviderRegistrant).find(row=>row.occurrence.id===other!.id&&row.providerRegistrantId==='r1');
   s.ds.all(NotificationDestination).find(row=>row.personId===excluded!.personId).revokedAt=new Date(now);

   const due=()=>s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString(),'due-only'));
   const pending=await due();
   expect(pending).toHaveLength(2);
   const [first,second]=pending;
   expect(first!.source.id).not.toEqual(second!.source.id);
   const firstPath=sessionSchedulePath(ctx,connectionId,s.sessionId,first!.source.id);
   const secondPath=sessionSchedulePath(ctx,connectionId,s.sessionId,second!.source.id);
   const coordinator=s.runtime.components.services.coordinator;
   const tryDelivery=coordinator.tryDelivery.bind(coordinator);
   const reserved=vi.spyOn(coordinator,'tryDelivery').mockImplementation(async(path,operation,parallel)=>{
    if(!holding&&path.at(-1)===first!.source.id){
     holding=coordinator.runSchedule([firstPath],async()=>{
      entered.resolve();
      await release.promise;
     });
     await entered.promise;
    }
    return tryDelivery(path,operation,parallel);
   });
   const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   const history=(key:string)=>s.runtime.runNative(s.worker,c=>c.history.read(s.worker,key));
   // Advancing the fake timer to observe the worker must not start an unrelated audit.
   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   sending=poll();
   await vi.waitFor(()=>expect(s.send).toHaveBeenCalledOnce());
   await sending;
   expect(reserved.mock.calls.slice(0,2).map(([path,,parallel])=>[path,parallel])).toEqual([[firstPath,false],[secondPath,false]]);
   expect(await history(deliveryKey(first!))).toEqual([]);
   expect(await history(deliveryKey(second!))).toMatchObject([{outcome:'accepted'}]);

   release.resolve();
   await holding;
   expect((await due()).map(deliveryKey)).toEqual([deliveryKey(first!)]);
   const tried=reserved.mock.calls.length;
   await poll();
   expect(reserved.mock.calls.length).toBeGreaterThan(tried);
   expect(await history(deliveryKey(first!))).toMatchObject([{outcome:'accepted'}]);
   await poll();
   expect(s.send).toHaveBeenCalledTimes(2);
  }finally{
   release.resolve();
   await Promise.allSettled([holding,sending]);
   await s.stop();
  }
 });
 it('reads only the target schedule history twice during a due provider handoff',async()=>{
  const s=await setup(1);
  try{
   s.providerMeeting.occurrences.push({occurrence_id:'future-history',start_time:'2026-12-02T01:00:00Z',duration:60});
   await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString(),'due-only'));
   expect(s.ds.all(SessionReminderSource)).toHaveLength(2);

   const coordinator=s.runtime.components.services.coordinator,tryDelivery=coordinator.tryDelivery.bind(coordinator);
   let handingOff=false;
   vi.spyOn(coordinator,'tryDelivery').mockImplementation((path,operation,parallel)=>tryDelivery(path,async()=>{
    handingOff=path.at(-1)===s.occurrenceId;
    try{return await operation();}finally{handingOff=false;}
   },parallel));
   const select=s.ds.selectQuery.bind(s.ds),observed:string[]=[];
   s.ds.selectQuery=async query=>{
    const result=await select(query);
    if(handingOff&&query.toJSON().shape===SessionReminderSource.shape.id&&result?.occurrence?.id)observed.push(result.occurrence.id);
    return result;
   };
   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledOnce();
   expect(observed).toEqual([s.occurrenceId,s.occurrenceId]);
  }finally{await s.stop();}
 });
 it('loads the full roster once and rechecks only each due recipient before transport',async()=>{
  const s=await setup(8);
  try{
   await s.runtime.start();
   const select=s.ds.selectQuery.bind(s.ds);
   const rosterReadSizes:number[]=[];
   s.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
    const result=await select(query);
    if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&Array.isArray(result))rosterReadSizes.push(result.length);
    return result;
   };
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(8);
   expect(rosterReadSizes.filter(size=>size>1)).toEqual([10]);
   expect(rosterReadSizes.filter(size=>size===1).length).toBeGreaterThanOrEqual(8);
   const addresses=s.send.mock.calls.map(([input])=>(input as {to:{email_address:{address:string}}[]}).to[0]!.email_address.address);
   expect(new Set(addresses)).toEqual(new Set(Array.from({length:8},(_,index)=>`private${index}@example.test`)));
   for(const [input] of s.send.mock.calls){
    const payload=input as {to:{email_address:{address:string}}[];htmlbody:string};
    const recipient=payload.to[0]!.email_address.address.split('@')[0];
    expect(payload.htmlbody).toContain(`?tk=${recipient}`);
   }
  }finally{await s.stop();}
 });
 it.each(['person','occurrence','application'] as const)('withholds a mismatched %s graph row during handoff',async field=>{
  const s=await setup(2);
  try{
   const [target,other]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   expect(target).toBeDefined();expect(other).toBeDefined();
   const select=s.ds.selectQuery.bind(s.ds);
   let rejectedReads=0;
   s.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
    const result=await select(query),request=query.toJSON(),where=JSON.stringify(request.where);
    if(request.shape!==SessionProviderRegistrant.shape.id||!Array.isArray(result)||!where.includes(target!.recipientId)||!where.includes(s.occurrenceId))return result;
    rejectedReads+=1;
    const changes=field==='person'?{personId:other!.recipientId}:field==='occurrence'?{occurrence:{id:'https://test.example/other-occurrence'}}:{applicationId:'https://test.example/other-app'};
    return result.map(value=>({...value,...changes}));
   };
   await s.runtime.start();
   const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await expect(poll()).rejects.toThrow();
   expect(rejectedReads).toBe(1);
   expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(target!)))).toEqual([]);
   expect(s.send).toHaveBeenCalledTimes(1);
   expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(other!)))).toMatchObject([{outcome:'accepted'}]);
   s.ds.selectQuery=select;
   await poll();
   expect(s.send).toHaveBeenCalledTimes(2);
   expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(target!)))).toMatchObject([{outcome:'accepted'}]);
  }finally{await s.stop();}
 });
 it('pauses before the next handoff and resumes the same occurrence through scoped organizer HTTP',async()=>{
  const s=await setup(2),entered=deferred<void>(),release=deferred<void>();
  let sending:Promise<void>|undefined;
  let pausing:Promise<Response>|undefined;
  const handler=createSessionHttpHandler(s.runtime);
  const status=()=>handler(s.request('organizer/getOccurrenceReminders',{occurrenceId:s.occurrenceId}));
  const setPaused=(paused:boolean,expectedGeneration:string|null)=>handler(s.request('organizer/setOccurrenceRemindersPaused',{
   occurrenceId:s.occurrenceId,paused,expectedGeneration,
  }));
  try{
   const initialResponse=await status(),initial=await initialResponse.json();
   expect(initialResponse.status).toBe(200);
   expect(initial).toEqual({state:'ready',generation:expect.any(String)});
   expect(s.resource).toHaveBeenCalledWith([{kind:'occurrence',id:s.occurrenceId}]);
   s.send.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
   await s.runtime.start();
   sending=s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   await entered.promise;
   const queued=vi.spyOn(s.runtime.components.services.coordinator,'runSchedule');
   pausing=setPaused(true,initial.generation);
   await vi.waitFor(()=>expect(queued.mock.calls.map(([paths])=>paths)).toContainEqual([sessionSchedulePath(ctx,connectionId,s.sessionId,s.occurrenceId)]));
   release.resolve();
   await sending;
   const pauseResponse=await pausing,paused=await pauseResponse.json();
   expect(pauseResponse.status).toBe(200);
   expect(paused).toEqual({state:'paused',generation:expect.any(String)});
   expect(paused.generation).not.toEqual(initial.generation);
   expect(s.send).toHaveBeenCalledTimes(1);
   expect((await setPaused(false,initial.generation)).status).toBe(409);

   const checkpoint=s.ds.all(SessionSyncCheckpoint)[0];
   checkpoint.state='retry-needed';
   expect((await setPaused(false,paused.generation)).status).toBe(503);
   expect(await (await status()).json()).toEqual(paused);
   checkpoint.state='synced';
   const audience=s.ds.all(SessionReminderAudience)[0],lastComplete=audience.lastCompleteAt;
   delete (audience as {lastCompleteAt?:Date}).lastCompleteAt;
   expect((await setPaused(false,paused.generation)).status).toBe(503);
   expect(await (await status()).json()).toEqual(paused);
   audience.lastCompleteAt=lastComplete;
   const session=s.ds.all(Session)[0],mode=session.providerRegistrationMode;
   session.providerRegistrationMode='zoom:recurring:3:v1';
   expect((await setPaused(false,paused.generation)).status).toBe(503);
   expect(await (await status()).json()).toEqual(paused);
   session.providerRegistrationMode=mode;
   const member=s.ds.all(SessionProviderRegistrant).find(row=>row.providerRegistrantId==='r1');
   const oldRevision=member.dataRevision;
   member.dataRevision='changed-revision';
   expect((await setPaused(false,paused.generation)).status).toBe(503);
   expect(await (await status()).json()).toEqual(paused);
   member.dataRevision=oldRevision;
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   expect(await (await status()).json()).toEqual(paused);
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(1);

   const resumed=await setPaused(false,paused.generation);
   expect(resumed.status).toBe(200);
   expect(await resumed.json()).toEqual({state:'ready',generation:expect.any(String)});
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(2);
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(2);
  }finally{
   release.resolve();
   await Promise.allSettled([sending,pausing]);
   await s.stop();
  }
 });
 it('allows a permitted pause while delivery is disabled and keeps a denied pause side effect free',async()=>{
  const s=await setup(1),handler=createSessionHttpHandler(s.runtime);
  const status=()=>handler(s.request('organizer/getOccurrenceReminders',{occurrenceId:s.occurrenceId}));
  try{
   const initial=await (await status()).json();
   const pause=()=>handler(s.request('organizer/setOccurrenceRemindersPaused',{
    occurrenceId:s.occurrenceId,paused:true,expectedGeneration:initial.generation,
   }));
   s.resource.mockRejectedValueOnce(new Error('denied occurrence'));
   expect((await pause()).status).toBe(403);
   expect(await (await status()).json()).toEqual(initial);
   const currentPolicy=s.ds.all(SessionReminderPolicy)[0];
   await s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setSeries(ctx,{
    sessionId:s.sessionId,expectedRevision:currentPolicy.revision,policy:{...policy,enabled:false},
   }));
   const paused=await pause();
   expect(paused.status).toBe(200);
   expect(await paused.json()).toMatchObject({state:'paused'});
   expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it('publishes a pause for the parent session on the authorized organizer stream',async()=>{
  const s=await setup(1),handler=createSessionHttpHandler(s.runtime);
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  try{
   const initial=await (await handler(s.request('organizer/getOccurrenceReminders',{occurrenceId:s.occurrenceId}))).json();
   s.resource.mockImplementation(async resources=>{
    if(resources.some(value=>{
     const resource=value as {kind:string;id?:string};
     return resource.kind==='session'&&resource.id!==s.sessionId;
    }))throw new Error('Unknown session');
   });
   const response=await handler(s.request('events',{mode:'collection'}));
   expect(response.status).toBe(200);
   reader=response.body!.getReader();
   const control=reader.read();
   await s.runtime.components.events.publish(ctx,{type:'session-updated',id:s.sessionId});
   expect(new TextDecoder().decode((await control).value)).toContain(s.sessionId);
   const next=reader.read();
   const pause=await handler(s.request('organizer/setOccurrenceRemindersPaused',{
    occurrenceId:s.occurrenceId,paused:true,expectedGeneration:initial.generation,
   }));
   expect(pause.status).toBe(200);
   const event=await next;
   expect(event.done).toBe(false);
   const text=new TextDecoder().decode(event.value);
   expect(text).toContain(s.sessionId);
   expect(text).not.toContain(s.occurrenceId);
  }finally{await reader?.cancel();await s.stop();}
 });
 it.each(['invalidated','ready'] as const)('preserves a pause that wins the %s publication race',async state=>{
  const s=await setup(3),reached=deferred<void>(),release=deferred<void>();
  let refreshing:Promise<unknown>|undefined;
  const handler=createSessionHttpHandler(s.runtime);
  const status=()=>handler(s.request('organizer/getOccurrenceReminders',{occurrenceId:s.occurrenceId}));
  const setPaused=(paused:boolean,expectedGeneration:string)=>handler(s.request('organizer/setOccurrenceRemindersPaused',{
   occurrenceId:s.occurrenceId,paused,expectedGeneration,
  }));
  try{
   const fetch=s.fetcher.getMockImplementation()!;
   s.fetcher.mockImplementation(async(...args)=>{
    const response=await fetch(...args),url=new URL(String(args[0]));
    if(!url.pathname.endsWith('/registrants')||url.searchParams.get('status')!=='approved')return response;
    const body=await response.json();
    return Response.json({...body,registrants:body.registrants.filter((row:{id:string})=>row.id!=='r0')});
   });
   const publish=OccurrenceReminderStore.prototype.publish;
   vi.spyOn(OccurrenceReminderStore.prototype,'publish').mockImplementation(async function(this:OccurrenceReminderStore,...args){
    if(args[1]===s.occurrenceId&&args[3].state===state){reached.resolve();await release.promise;}
    return publish.apply(this,args);
   });
   refreshing=s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   await Promise.race([reached.promise,refreshing.then(()=>{throw new Error('Refresh missed publication boundary');})]);

   const current=await (await status()).json();
   const pauseResponse=await setPaused(true,current.generation),paused=await pauseResponse.json();
   expect(pauseResponse.status).toBe(200);
   expect(paused.state).toBe('paused');
   expect((await setPaused(false,paused.generation)).status).toBe(503);
   release.resolve();
   await expect(refreshing).resolves.toMatchObject({state:'synced',counts:{missing:1}});
   const refreshed=await (await status()).json();
   expect(refreshed).toEqual({state:'paused',generation:expect.any(String)});
   expect(refreshed.generation).not.toEqual(paused.generation);

   await s.runtime.start();
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).not.toHaveBeenCalled();
   expect((await setPaused(false,refreshed.generation)).status).toBe(200);
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   const addressed=s.send.mock.calls.map(([input])=>(input as {to:{email_address:{address:string}}[]}).to[0]!.email_address.address);
   expect(addressed.sort()).toEqual(['private1@example.test','private2@example.test']);
  }finally{
   release.resolve();
   await Promise.allSettled([refreshing]);
   await s.stop();
  }
 });
 it('keeps the unchanged occurrence ready while a withdrawal is being applied to its sibling',async()=>{
  const s=await setup(2),ready=deferred<void>(),resume=deferred<void>();
  let refresh:Promise<unknown>|undefined;
  try{
   s.providerMeeting.occurrences.push({occurrence_id:'o2',start_time:'2026-12-01T00:59:00Z',duration:60});
   await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   const reconcile=()=>s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   await reconcile();
   const sibling=s.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='o2');
   expect(sibling).toBeDefined();
   const read=()=>s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString(),'due-only'));
   const initial=(await read()).filter(item=>item.source.id===sibling.id);
   expect(initial.length).toBeGreaterThan(0);
   const rowsForSibling=()=>s.ds.all(SessionProviderRegistrant).filter(row=>row.occurrence.id===sibling.id);
   const witnessedAt=rowsForSibling().map(row=>row.recordedAt);
   expect(witnessedAt.length).toBeGreaterThan(0);
   vi.setSystemTime(new Date(now.getTime()+30_000));
   const fetch=s.fetcher.getMockImplementation()!;
   s.fetcher.mockImplementation(async(...args)=>{
    const response=await fetch(...args),url=new URL(String(args[0]));
    if(url.pathname.endsWith('/registrants')&&url.searchParams.get('occurrence_id')==='o1'&&url.searchParams.get('status')==='approved'){
      const body=await response.json();
      return Response.json({...body,registrants:body.registrants.filter((row:{id:string})=>row.id!=='r0')});
    }
    return response;
   });
   const withdrawn=s.ds.all(SessionProviderRegistrant).find(row=>row.occurrence.id===s.occurrenceId&&row.providerRegistrantId==='r0');
   expect(withdrawn).toBeDefined();
   const update=s.ds.updateQuery.bind(s.ds);
   s.ds.updateQuery=async query=>{
    const request=query.toJSON();
    if(request.shape===SessionProviderRegistrant.shape.id&&request.data?.present===false&&JSON.stringify(request.where).includes(withdrawn!.id)){
     ready.resolve();
     await resume.promise;
    }
    return update(query);
   };
   refresh=reconcile();
   await Promise.race([ready.promise,refresh.then(()=>{throw new Error('Refresh completed before the guarded phase');})]);
   const current=await read();
   expect(current.map(item=>item.source.id)).toEqual(initial.map(item=>item.source.id));
   expect(current.map(deliveryKey)).toEqual(initial.map(deliveryKey));
   expect(current.map(item=>item.sourceRevision)).toEqual(initial.map(item=>item.sourceRevision));
   const checkpoint=s.ds.all(SessionSyncCheckpoint)[0];
   checkpoint.state='retry-needed';
   expect(await read()).toEqual([]);
   checkpoint.state='synced';
   await s.runtime.start();
   await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   expect(s.send).toHaveBeenCalledTimes(initial.length);
   expect(s.ds.all(SessionReminderAudience)[0].health).toBe('refreshing');
   expect(s.ds.all(SessionProviderRegistrant).find(row=>row.id===withdrawn!.id)?.present).toBe(true);
   resume.resolve();
   await expect(refresh).resolves.toMatchObject({state:'synced',counts:{missing:1}});
   expect(rowsForSibling().map(row=>row.recordedAt)).toEqual(witnessedAt);
   expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({recipients:1});
  }finally{
   resume.resolve();
   await Promise.allSettled([refresh]);
   await s.stop();
  }
 });
 it('requires a live refresh owner before reusing a roster marked refreshing',async()=>{
  const s=await setup(1);
  try{
   const preview=()=>s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));
   const row=s.ds.all(SessionReminderAudience)[0];
   expect(await preview()).toMatchObject({recipients:1});
   row.health='refreshing';
   expect(await preview()).toMatchObject({recipients:0});
   row.health='synced';
   expect(await preview()).toMatchObject({recipients:1});
  }finally{await s.stop();}
 });
 it('withholds a changed registration witness until its replacement roster is published',async()=>{
  const s=await setup(2);
  try{
   const preview=()=>s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));
   expect(await preview()).toMatchObject({recipients:2});
   const changed=s.ds.all(SessionProviderRegistrant).find(row=>row.providerRegistrantId==='r0');
   expect(changed).toBeDefined();
   changed.dataRevision='changed-personal-link-version';
   changed.completedObservationRevision=providerRegistryCompletedObservationRevision(ctx,{
    ...changed,providerSessionId:meeting.id,providerOccurrenceId:'o1',present:true,
    connectionId:changed.connection.id,sessionId:changed.session.id,occurrenceId:changed.occurrence.id,
   });
   expect(await preview()).toMatchObject({recipients:1});
   await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   expect(await preview()).toMatchObject({recipients:2});
  }finally{await s.stop();}
 });
 it('keeps enabled last-known cancellation notices after refreshing surviving occurrences',async()=>{
  const s=await setup(1);
  try{
   s.providerMeeting.occurrences.push({occurrence_id:'o2',start_time:'2026-12-02T01:00:00Z',duration:60});
   const sync=()=>s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
   const reconcile=()=>s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
   const get=()=>s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   expect(await sync()).toMatchObject({state:'synced'});
   expect(await reconcile()).toMatchObject({state:'synced'});
   const baselineCoverage=s.ds.all(SessionReminderAudience)[0].coverageRevision;
   expect((await get()).some(input=>input.source.id===s.occurrenceId&&input.template.key==='session.reminder')).toBe(true);
   (s.providerMeeting.occurrences[0] as {status?:string}).status='deleted';
   expect(await sync()).toMatchObject({state:'synced'});
   expect((await get()).some(input=>input.source.id===s.occurrenceId&&input.template.key==='session.changed')).toBe(true);
   expect(await reconcile()).toMatchObject({state:'synced'});
   expect(s.ds.all(SessionReminderAudience)[0].coverageRevision).not.toBe(baselineCoverage);
   expect((await get()).some(input=>input.source.id===s.occurrenceId&&input.template.key==='session.changed')).toBe(true);
  }finally{await s.stop();}
 });
 it('keeps two approved recipients distinct, excludes pending/revoked, previews without effects and only injects each personal URL at fake outbound',async()=>{const s=await setup();try{const before=structuredClone([...s.ds.rows]);const preview=await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));expect(preview).toMatchObject({total:2,recipients:2,byChannel:{email:2}});expect([...s.ds.rows]).toEqual(before);expect(s.send).not.toHaveBeenCalled();const work=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));expect(work).toHaveLength(2);expect(new Set(work.map(w=>w.recipientId)).size).toBe(2);expect(JSON.stringify(work)).not.toMatch(/private[0-9]@|tk=private/);expect(JSON.stringify(preview)).not.toMatch(/private[0-9]@|tk=private/);await s.runtime.start();await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledTimes(2);for(let i=0;i<2;i++){const output=s.sent.find((x:any)=>x.to[0].email_address.address===`private${i}@example.test`) as any;expect(output.htmlbody).toContain(`tk=private${i}`);expect(output.htmlbody).not.toContain(`tk=private${1-i}`);}expect(JSON.stringify([...s.ds.rows])).not.toMatch(/private[0-9]@|tk=private/);expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:0,recipients:0});await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledTimes(2);}finally{await s.stop();}});
 it('raw N dispatch of known registry identities refuses before any K even with forged sourcekind, and an ordinary opaque hex neighbor is not classified by shape',async()=>{const s=await setup(1);try{const [work]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));expect(work).toBeDefined();const K=vi.spyOn(s.runtime.components.services.coordinator,'runSchedule');K.mockClear();await expect(s.runtime.runNative(s.worker,c=>c.dispatcher.dispatch(s.worker,work!))).rejects.toThrow();expect(K).not.toHaveBeenCalled();await expect(s.runtime.runNative(s.worker,c=>c.dispatcher.dispatch(s.worker,{...work!,source:{...work!.source,kind:'forged-account'}}))).rejects.toThrow();expect(K).not.toHaveBeenCalled();expect(s.send).not.toHaveBeenCalled();}finally{await s.stop();}});
 it('selected registry never falls back after its configuration is removed',async()=>{const s=await setup(1);await s.stop();delete s.options.configuration!.providerRegistry;const runtime=s.make();try{expect(await runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:0});expect(await runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()))).toEqual([]);const destination=s.ds.all(NotificationDestination)[0];await expect(runtime.runNative(ctx,c=>c.channels.privateValue(ctx,destination.privateDestinationReference))).rejects.toThrow();expect(s.send).not.toHaveBeenCalled();}finally{await runtime.stop();}});
 it('holds K through actual outbound settlement so a local disable queues, then prevents later sends without duplicate accepted history',async()=>{const s=await setup(1);try{const entered=deferred<void>(),release=deferred<void>();s.send.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});await s.runtime.start();const sending=s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());await entered.promise;const previous=s.ds.all(SessionReminderPolicy)[0];let disabled=false;const disabling=s.runtime.runNative(ctx,async c=>{await c.services.reminderPolicies.setSeries(ctx,{sessionId:s.sessionId,expectedRevision:previous.revision,policy:{...policy,enabled:false}});disabled=true;});await Promise.resolve();expect(disabled).toBe(false);release.resolve();await sending;await disabling;expect(disabled).toBe(true);expect(s.send).toHaveBeenCalledTimes(1);await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledTimes(1);}finally{await s.stop();}});
 it('requires explicit last-known for prior complete cancellation membership when current registration mode/coverage changed',async()=>{const s=await setup(1);try{await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));(s.providerMeeting.occurrences[0] as {status?:string}).status='deleted';s.providerMeeting.settings.approval_type=2;await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:1});const row=s.ds.all(SessionProviderRegistrant).find((r:{providerRegistrantId:string})=>r.providerRegistrantId==='r0'),proof=row.completedObservationRevision;delete row.completedObservationRevision;expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:0});row.completedObservationRevision=proof;const old=s.ds.all(SessionReminderPolicy)[0];await s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setSeries(ctx,{sessionId:s.sessionId,expectedRevision:old.revision,policy:{...policy,staleData:'suppress'}}));expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:0});expect(s.send).not.toHaveBeenCalled();}finally{await s.stop();}});

 it.each(['credential-error','router-error','outbound-error'] as const)('keeps contact/link errors out of history, HTTP and telemetry while preserving %s classification',async mode=>{if(mode==='router-error')vi.spyOn(NotificationTemplates.prototype,'message').mockImplementation(()=>{throw Object.assign(new Error('private0@example.test https://zoom.us/j/123?tk=private0'),{cause:'private0@example.test https://zoom.us/j/123?tk=private0'});});const s=await setup(1,true,mode==='router-error'?'normal':mode);try{const [work]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));expect(work).toBeDefined();vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);await s.runtime.start();/* Fake timers do not preserve Node's native async resource; invoke and await the actual existing worker run inside its real host frame. */await s.runtime.runNative(s.worker,async c=>{await vi.advanceTimersByTimeAsync(0);await(c.worker as unknown as {pending?:Promise<void>}).pending?.catch(()=>{});});const expected=mode==='outbound-error'?'uncertain':'failed';await vi.waitFor(async()=>{const rows=await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(work!)));expect(rows.at(-1)?.outcome).toBe(expected);});if(mode!=='outbound-error')await vi.waitFor(()=>expect(s.options.automation.onError).toHaveBeenCalledWith({operation:'session-reminders',code:'failed'}));else expect(s.options.automation.onError).not.toHaveBeenCalled();const response=await createSessionHttpHandler(s.runtime)(s.request('organizer/preview',{occurrenceId:s.occurrenceId}));const dto=await response.text();expect(dto).not.toMatch(/private0@|tk=private0/);expect(JSON.stringify([...s.ds.rows])).not.toMatch(/private0@|tk=private0/);expect(JSON.stringify((s.options.automation.onError as ReturnType<typeof vi.fn>).mock.calls)).not.toMatch(/private0@|tk=private0/);if(mode==='credential-error')expect(s.http).not.toHaveBeenCalled();if(mode==='router-error')expect(s.send).not.toHaveBeenCalled();if(mode==='outbound-error')expect(s.send).toHaveBeenCalledOnce();}finally{await s.stop();}});

 it('invalidates pre-K stale address/link work, preserves member IDs and accepted business history across later edits',async()=>{const s=await setup(1);try{const oldWork=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString())),before=structuredClone(s.ds.all(SessionProviderRegistrant).find((r:{providerRegistrantId:string})=>r.providerRegistrantId==='r0'));const original=s.fetcher.getMockImplementation()!;let version=1;s.fetcher.mockImplementation(async(input?:unknown,init?:unknown)=>{const response=await original(input,init),body=await response.json();if(Array.isArray(body.registrants))for(const row of body.registrants)if(row.id==='r0'){row.email=`new${version}@example.test`;row.join_url=`https://zoom.us/j/123?tk=new${version}`;}return Response.json(body);});await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));const after=s.ds.all(SessionProviderRegistrant).find((r:{providerRegistrantId:string})=>r.providerRegistrantId==='r0');expect(after).toMatchObject({id:before.id,personId:before.personId,aliasId:before.aliasId,revision:before.revision});expect(after.dataRevision).not.toBe(before.dataRevision);const fresh=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));expect(deliveryKey(fresh[0]!)).toBe(deliveryKey(oldWork[0]!));expect(fresh[0]!.sourceRevision).not.toBe(oldWork[0]!.sourceRevision);const fixed=(s.runtime.components.worker as unknown as {options:{dispatcher:{dispatch(ctx:typeof s.worker,input:typeof oldWork[number]):Promise<unknown>}}}).options.dispatcher;expect(await fixed.dispatch(s.worker,oldWork[0]!)).toMatchObject({state:'skipped',reason:'ineligible'});expect(s.send).not.toHaveBeenCalled();expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(oldWork[0]!)))).toEqual([]);await s.runtime.start();await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledOnce();expect(JSON.stringify(s.sent[0])).toContain('new1@example.test');expect(JSON.stringify(s.sent[0])).toContain('tk=new1');version=2;await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledOnce();expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(oldWork[0]!)))).toMatchObject([{outcome:'accepted'}]);}finally{await s.stop();}});

 it.each([false,true])('actual captured scheduled worker callback owns native authority without an outer frame (stopped=%s)',async stopped=>{const s=await setup(2);try{const schedule=globalThis.setTimeout.bind(globalThis),callbacks=new Map<ReturnType<typeof setTimeout>,()=>void>();vi.spyOn(globalThis,'setTimeout').mockImplementation(((callback:()=>void,delay?:number)=>{const handle=schedule(callback,delay);callbacks.set(handle,callback);return handle;}) as typeof setTimeout);await s.runtime.start();const worker=s.runtime.components.worker as unknown as {timer?:ReturnType<typeof setTimeout>;pending?:Promise<void>};expect(worker.timer).toBeDefined();const callback=callbacks.get(worker.timer!);expect(callback).toBeTypeOf('function');if(stopped)await s.stop();callback!();await expect(worker.pending??Promise.resolve()).resolves.toBeUndefined();await Promise.resolve();if(stopped){expect(s.send).not.toHaveBeenCalled();expect(s.ds.all(SessionProviderRegistrant)).toHaveLength(4);}else{expect(s.send).toHaveBeenCalledTimes(2);for(let i=0;i<2;i++){const item=s.sent.find((v:any)=>v.to[0].email_address.address===`private${i}@example.test`);expect(JSON.stringify(item)).toContain(`tk=private${i}`);}}expect(JSON.stringify([...s.ds.rows])).not.toMatch(/private0@|tk=private0/);}finally{await s.stop();}});

 it('refuses raw known-registry N work while the same K is held, then lets legitimate same-key work proceed',async()=>{const s=await setup(1),entered=deferred<void>(),release=deferred<void>();let held:Promise<void>|undefined,raw:Promise<void>|undefined;try{const [work]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));const coordinator=s.runtime.components.services.coordinator;held=coordinator.runSchedule([sessionSchedulePath(s.worker,connectionId,s.sessionId,s.occurrenceId)],async()=>{entered.resolve();await release.promise;});await entered.promise;const K=vi.spyOn(coordinator,'runSchedule');let settled=false,refused=false;raw=s.runtime.runNative(s.worker,c=>c.dispatcher.dispatch(s.worker,work!)).then(()=>{},()=>{refused=true;}).finally(()=>{settled=true;});try{await vi.waitFor(()=>expect(settled).toBe(true));expect(refused).toBe(true);expect(K).not.toHaveBeenCalled();expect(s.send).not.toHaveBeenCalled();}finally{release.resolve();await held;await raw;}await s.runtime.start();await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.send).toHaveBeenCalledOnce();}finally{release.resolve();await held;await raw;await s.stop();}});
 it.each(['consent','private binding','occurrence generation'] as const)('refuses changed %s in the final provider authorization and permits one safe retry',async change=>{
  const s=await setup(2,true,'preference-disable');
  try{
   const [target,other]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   expect(target).toBeDefined();
   expect(other).toBeDefined();
   const targetRegistrant=s.ds.all(SessionProviderRegistrant).find(row=>row.personId===target!.recipientId);
   const otherRegistrant=s.ds.all(SessionProviderRegistrant).find(row=>row.personId===other!.recipientId);
   const targetFixture='private'+targetRegistrant.providerRegistrantId.slice(1);
   const otherFixture='private'+otherRegistrant.providerRegistrantId.slice(1);
   const preferenceId='https://test.example/final-preflight-preference';
   const dataset=s.runtime.components.binding.dataset;
   const storedCiphertext=targetRegistrant.encryptedRegistrant;
   const changeCiphertext=(encryptedRegistrant:string)=>SessionProviderRegistrant.update({encryptedRegistrant})
    .where(p=>p.equals({id:targetRegistrant.id})).exec(dataset);
   const codec=new ZoomPrivateCodec(s.options.keyring);
   const replacement=codec.seal({email:'replacement@example.test',joinUrl:'https://zoom.us/j/123?tk=replacement'},
    providerRegistryPrivateAad(ctx,{
     connectionId:targetRegistrant.connection.id,providerAccountId:targetRegistrant.providerAccountId,
     sessionId:targetRegistrant.session.id,occurrenceId:s.occurrenceId,providerRegistrantId:targetRegistrant.providerRegistrantId,
     personId:targetRegistrant.personId,aliasId:targetRegistrant.aliasId,
    }));

   let credentialsReturned=false,changed=false;
   s.setCredentialHook(async()=>{credentialsReturned=true;});
   vi.mocked(s.options.authorizeNotification).mockImplementation(async()=>{
    if(!credentialsReturned||changed)return;
    changed=true;
    if(change==='consent'){
     await NotificationPreference.create({organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,
      branchId:'main',personId:target!.recipientId,channel:'email',enabled:false,language:'en'}).withId(preferenceId).exec(dataset);
    }else if(change==='private binding'){
     // Simulate a valid ciphertext replacement outside the scheduler without changing its revision.
     await changeCiphertext(replacement);
    }else{
     await SessionOccurrence.update({reminderGeneration:'replacement-generation'})
      .where(p=>p.equals({id:s.occurrenceId})).exec(dataset);
    }
   });
   const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
   const history=(input:NonNullable<typeof target>)=>s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(input)));
   const assertSentTo=(index:number,fixture:string)=>{
    const request=s.http.mock.calls[index]?.[0];
    expect(request?.body.to).toMatchObject([{email_address:{address:fixture+'@example.test'}}]);
    expect(request?.body.htmlbody).toContain('tk='+fixture+'"');
   };

   vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
   await s.runtime.start();
   await poll().catch(error=>expect(error).toMatchObject({errors:[{code:'notification-not-sent',reason:'check-failed'}]}));
   expect(changed).toBe(true);
   expect(s.http).toHaveBeenCalledTimes(1);
   assertSentTo(0,otherFixture);
   expect(await history(target!)).toMatchObject([{outcome:'failed'}]);
   expect(await history(other!)).toMatchObject([{outcome:'accepted'}]);

   await s.runtime.runNative(ctx,async()=>{
    if(change==='consent')await NotificationPreference.update({enabled:true}).where(p=>p.equals({id:preferenceId})).exec(dataset);
    else if(change==='private binding')await changeCiphertext(storedCiphertext);
   });
   // The replacement generation stays current for the retry.
   await poll();
   expect(s.http).toHaveBeenCalledTimes(2);
   assertSentTo(1,targetFixture);
   expect(await history(target!)).toMatchObject([{outcome:'failed'},{outcome:'accepted'}]);
   await poll();
   expect(s.http).toHaveBeenCalledTimes(2);
  }finally{await s.stop();}
 });
 it('rechecks a preference disabled during actual credential preparation and keeps safe same-key retry/history behavior',async()=>{const s=await setup(1,true,'preference-disable');try{const [work]=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));const person=work!.recipientId,preferenceId='https://test.example/private-pref';let once=true;s.setCredentialHook(async()=>{if(!once)return;once=false;await NotificationPreference.create({organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main',personId:person,channel:'email',enabled:false,language:'en'}).withId(preferenceId).exec(s.runtime.components.binding.dataset);});await s.runtime.start();const refused=await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow()).then(()=>undefined,(error:unknown)=>error);expect(refused).toMatchObject({errors:[{code:'notification-not-sent',reason:'check-failed'}]});expect(s.http).not.toHaveBeenCalled();expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(work!)))).toMatchObject([{outcome:'failed'}]);await s.runtime.runNative(ctx,()=>NotificationPreference.update({enabled:true}).where(p=>p.equals({id:preferenceId})).exec(s.runtime.components.binding.dataset));await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.http).toHaveBeenCalledOnce();expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(work!)))).toMatchObject([{outcome:'failed'},{outcome:'accepted'}]);await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());expect(s.http).toHaveBeenCalledOnce();expect(JSON.stringify([...s.ds.rows])).not.toMatch(/private0@|tk=private0/);}finally{await s.stop();}});

});


// Model the actual native SELECT representation, without persisting nulls or changing DTOs.
function nativeOptionalRows(s:Pick<ReturnType<typeof hostFixture>,'ds'>,absence:null|undefined){
 const changes=['changeId','changeAt','previousStartUtc','previousEndUtc','previousTimezone','previousState','previousTitle'];
 const fields=new Map<string,readonly string[]>([
  [Session.shape.id,['providerRegistrationMode']],
  [SessionReminderAudience.shape.id,['health','coverageRevision','lastCompleteAt']],
  [SessionProviderRegistrant.shape.id,['present','completedObservationRevision']],
  [NotificationDestination.shape.id,['platform','revokedAt']],
  [SessionSyncCheckpoint.shape.id,['pendingSnapshot']],
  [SessionReminderSource.shape.id,changes],
 ]),seen=new Set<string>(),select=s.ds.selectQuery.bind(s.ds);
 s.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
  const result=await select(query),shape=query.toJSON().shape;
  const project=(value:unknown)=>{
   if(!value||typeof value!=='object'||Array.isArray(value))return value;
   const row={...value};
   for(const key of fields.get(shape)??[]){if(Reflect.get(value,key)===undefined){Object.defineProperty(row,key,{value:absence,enumerable:true});seen.add(shape+':'+key);}}
   return row;
  };
  return Array.isArray(result)?result.map(project):project(result);
 };
 return seen;
}

describe('native optional absence across registry execution',()=>{
 it.each([null,undefined])('previews, schedules, sends once and rereads history with %s native optionals',async absence=>{
  const s=await setup(1,true,'normal',{value:absence}),seen=s.projected!;
  delete s.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot;
  try{
   expect(s.ds.all(SessionReminderAudience)).toHaveLength(1);
   for(const key of ['health','coverageRevision','lastCompleteAt'])expect(seen.has(SessionReminderAudience.shape.id+':'+key)).toBe(true);
   expect(s.ds.all(SessionReminderAudience)[0].health).toBe('synced');
   const audience=s.ds.all(SessionReminderAudience)[0],priorComplete=audience.lastCompleteAt;
   await s.runtime.runNative(ctx,c=>c.services.reminderPolicies.setProviderAudience(ctx,{sessionId:s.sessionId,expectedRevision:audience.revision,enabled:true}));
   expect(s.ds.all(SessionReminderAudience)[0].lastCompleteAt).toEqual(priorComplete);
   expect(await s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}))).toMatchObject({state:'synced'});
   const preview=()=>s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));
   expect(await preview()).toMatchObject({total:1,recipients:1});expect(s.send).not.toHaveBeenCalled();
   const work=await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));expect(work).toHaveLength(1);
   expect(s.ds.all(SessionReminderSource)).toHaveLength(1);
   expect(await preview()).toMatchObject({total:1});
   for(const key of ['changeId','changeAt','previousStartUtc','previousEndUtc','previousTimezone','previousState','previousTitle'])expect(seen.has(SessionReminderSource.shape.id+':'+key)).toBe(true);
   expect(seen.has(NotificationDestination.shape.id+':revokedAt')).toBe(true);
   expect(seen.has(SessionSyncCheckpoint.shape.id+':pendingSnapshot')).toBe(true);
   const poll=vi.spyOn(s.runtime.components.worker,'reconcileNow');await s.runtime.start();await vi.advanceTimersByTimeAsync(1);
   expect(poll).toHaveBeenCalledTimes(1);await poll.mock.results[0]!.value;
   expect(s.send).toHaveBeenCalledTimes(1);
   expect(await s.runtime.runNative(s.worker,c=>c.history.read(s.worker,deliveryKey(work[0]!)))).toMatchObject([{outcome:'accepted'}]);
   await vi.advanceTimersByTimeAsync(60000);expect(poll).toHaveBeenCalledTimes(2);await poll.mock.results[1]!.value;
   expect(s.send).toHaveBeenCalledTimes(1);expect(await preview()).toMatchObject({total:0});
  }finally{await s.stop();}
 });
 const readiness=[
  [Session,'providerRegistrationMode'],[SessionReminderAudience,'health'],[SessionReminderAudience,'coverageRevision'],[SessionReminderAudience,'lastCompleteAt'],
  [SessionProviderRegistrant,'present'],[SessionProviderRegistrant,'completedObservationRevision'],
 ] as const;
 it.each(readiness)('absent %s.%s refuses readiness without decoder failure or delivery',async(shape,key)=>{
  for(const absence of [null,undefined]){
   const s=await setup(1);try{
    delete s.ds.all(shape)[0][key];nativeOptionalRows(s,absence);
    expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:0});
    expect(await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()))).toEqual([]);expect(s.send).not.toHaveBeenCalled();
   }finally{await s.stop();}
  }
 });
 it.each(['present-false','revoked','disabled','empty-pending'] as const)('retains present %s rather than treating it as absence',async fault=>{
  const s=await setup(1);try{
   if(fault==='present-false')s.ds.all(SessionProviderRegistrant)[0].present=false;
   if(fault==='revoked')s.ds.all(NotificationDestination)[0].revokedAt=new Date(now);
   if(fault==='disabled')s.ds.all(SessionReminderAudience)[0].enabled=false;
   if(fault==='empty-pending')s.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot='';
   nativeOptionalRows(s,null);
   expect(await s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).toMatchObject({total:fault==='empty-pending'?1:0});
   expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 const malformed=[
  [Session,'providerRegistrationMode','invalid'],[SessionReminderAudience,'health',0],[SessionReminderAudience,'coverageRevision','bad'],[SessionReminderAudience,'lastCompleteAt',new Date(NaN)],
  [SessionProviderRegistrant,'present',0],[SessionProviderRegistrant,'completedObservationRevision','bad'],[NotificationDestination,'revokedAt','not-a-date'],
  [SessionSyncCheckpoint,'pendingSnapshot',false],[NotificationDestination,'verified',null],[SessionOccurrence,'startUtc',null],
 ] as const;
 it.each(malformed)('rejects malformed-present or required-null %s.%s',async(shape,key,value)=>{
  const s=await setup(1);try{
   s.ds.all(shape)[0][key]=value;nativeOptionalRows(s,null);
   await expect(s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).rejects.toThrow();expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it.each(['destination','preference'] as const)('batches scoped recipient routes and rejects an unrelated %s result',async kind=>{
  const s=await setup(2);
  try{
   const personId='unrelated-synthetic-person';
   const extraDestination={...s.ds.all(NotificationDestination)[0],id:'https://test.example/unrelated-destination',personId};
   const extraPreference={...ctx,id:'https://test.example/unrelated-preference',personId,channel:'email',enabled:true,language:'en'};
   s.ds.seed(NotificationDestination,extraDestination);
   s.ds.seed(NotificationPreference,extraPreference);

   const read=s.ds.selectQuery.bind(s.ds);
   const routeQueries:{shape:string;where:unknown}[]=[];
   const shapes=[NotificationDestination.shape.id,NotificationPreference.shape.id];
   const unrelated=kind==='destination'?extraDestination:extraPreference;
   const injectedShape=kind==='destination'?shapes[0]:shapes[1];
   let inject=false;
   s.ds.selectQuery=async query=>{
    const value=query.toJSON(),result=await read(query);
    if(shapes.includes(value.shape))routeQueries.push(value);
    return inject&&value.shape===injectedShape&&Array.isArray(result)?[...result,unrelated]:result;
   };

   const handler=createSessionHttpHandler(s.runtime);
   const preview=()=>handler(s.request('organizer/preview',{occurrenceId:s.occurrenceId}));
   const response=await preview();
   expect(response.status).toBe(200);
   expect(await response.json()).toMatchObject({recipients:2,total:2,byChannel:{email:2}});
   const capturedIds=[...new Set(s.ds.all(SessionProviderRegistrant).map(row=>row.personId))];
   expect(routeQueries.map(query=>query.shape)).toEqual(shapes);
   for(const query of routeQueries){
    expect(JSON.stringify(query.where)).toContain(JSON.stringify({personId:{oneOf:capturedIds}}));
    expect(JSON.stringify(query.where)).not.toContain(personId);
   }
   inject=true;
   const refused=await preview();
   expect(refused.status).toBe(403);
   expect(await refused.text()).not.toContain(personId);
   expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it('rejects a foreign projected destination scope with valid absent optionals',async()=>{
  const s=await setup(1);try{
   nativeOptionalRows(s,null);const select=s.ds.selectQuery.bind(s.ds);
   s.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(query.toJSON().shape===NotificationDestination.shape.id&&Array.isArray(result))return result.map(row=>({...row,organizationId:'foreign'}));return result;};
   await expect(s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}))).rejects.toThrow();expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it.each(['absent','complete','missing-date','missing-title','only-title','bad-date'] as const)('preserves complete schedule-change tuple validation (%s)',async kind=>{
  const s=await setup(1);try{
   await s.runtime.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString()));
   const row=s.ds.all(SessionReminderSource)[0];expect(row).toBeDefined();
   if(kind!=='absent')Object.assign(row,{changeId:'synthetic-change',changeAt:new Date(now),previousStartUtc:new Date('2026-12-01T00:59:00Z'),previousEndUtc:new Date('2026-12-01T01:59:00Z'),previousTimezone:'UTC',previousState:'scheduled',previousTitle:''});
   if(kind==='missing-date')delete row.changeAt;
   if(kind==='missing-title')delete row.previousTitle;
   if(kind==='only-title')for(const key of ['changeId','changeAt','previousStartUtc','previousEndUtc','previousTimezone','previousState'])delete row[key];
   if(kind==='bad-date')row.previousStartUtc=new Date(NaN);
   nativeOptionalRows(s,null);
   const result=s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));
   if(kind==='absent'||kind==='complete')expect(await result).toMatchObject({recipients:1});else await expect(result).rejects.toThrow();
   expect(s.send).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
});

it.each([1,2])('sends while organizer preview waits on history with %i delivery slots',async(concurrency)=>{
 const s=await setup(2,true,'normal',undefined,concurrency);
 const previewHeld=deferred<void>(),releasePreview=deferred<void>();
 let preview:Promise<unknown>|undefined;
 const poll=()=>s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
 try{
  vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
  await s.runtime.start();
  expect(s.ds.all(SessionReminderSource)).toEqual([]);
  let held=false;
  const readQuery=s.raw.readQuery.bind(s.raw);
  s.raw.readQuery=async query=>{
   if(!('toJSON' in query))return readQuery(query);
   const request=query.toJSON();
   if(!held&&request.shape===DeliveryAttempt.shape.id&&
      JSON.stringify(request.where).includes('idempotencyKey')){
    held=true;previewHeld.resolve();await releasePreview.promise;
   }
   return readQuery(query);
  };
  preview=s.runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:s.occurrenceId}));
  await Promise.race([previewHeld.promise,preview.then(()=>{throw Error('Preview did not reach the held read');})]);
  await poll();
  expect(s.send).toHaveBeenCalledTimes(2);
  releasePreview.resolve();
  await expect(preview).resolves.toEqual({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]});
  await poll();
  expect(s.send).toHaveBeenCalledTimes(2);
 }finally{
  releasePreview.resolve();
  await Promise.allSettled([preview]);
  await s.stop();
 }
});

it.each([1,2])('sends a due unchanged roster while refresh comparison is held with %i delivery slots',async(concurrency)=>{
 const s=await setup(2,true,'normal',undefined,concurrency);
 const comparing=deferred<void>(),release=deferred<void>();
 let refresh:Promise<unknown>|undefined;
 try{
  expect(s.ds.all(SessionReminderSource)).toEqual([]);
  let held=false;
  const readQuery=s.raw.readQuery.bind(s.raw);
  s.raw.readQuery=async query=>{
   const health=s.ds.all(SessionReminderAudience)[0].health;
   if(!held&&(health==='projecting'||health==='refreshing')&&'toJSON' in query&&query.toJSON().shape===SessionProviderRegistrant.shape.id){
    held=true;
    comparing.resolve();
    await release.promise;
   }
   return readQuery(query);
  };
  refresh=s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
  await Promise.race([comparing.promise,refresh.then(()=>{throw new Error('The roster comparison did not start');})]);
  vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
  await s.runtime.start();
  await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(2);
  expect(s.ds.all(SessionReminderSource)).toHaveLength(1);
  expect(s.ds.all(SessionReminderAudience)[0].registryRefreshEvidence).toEqual(expect.any(String));
  release.resolve();
  await expect(refresh).resolves.toMatchObject({state:'synced'});
  expect(s.ds.all(SessionReminderAudience)[0].registryRefreshEvidence).toBe('');
  await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(2);
 }finally{
  release.resolve();
  await Promise.allSettled([refresh]);
  await s.stop();
 }
});

it('recovers just the unchanged occurrence from complete evidence after an interrupted refresh and restart',async()=>{
 const s=await setup(2);
 let restarted:typeof s.runtime|undefined;
 try{
  s.providerMeeting.occurrences.push({occurrence_id:'o2',start_time:'2026-12-01T01:00:00Z',duration:60});
  await s.runtime.runNative(ctx,c=>c.services.sync.reconcile(ctx,{connectionId,providerSessionId:meeting.id}));
  const reconcile=()=>s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
  await reconcile();
  const sibling=s.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='o2');
  expect(sibling).toBeDefined();
  const fetch=s.fetcher.getMockImplementation()!;
  s.fetcher.mockImplementation(async(...args)=>{
   const response=await fetch(...args),url=new URL(String(args[0]));
   if(!url.pathname.endsWith('/registrants')||url.searchParams.get('occurrence_id')!=='o1'||url.searchParams.get('status')!=='approved')return response;
   const body=await response.json();
   return Response.json({...body,registrants:body.registrants.filter((row:{id:string})=>row.id!=='r0')});
  });
  let interrupted=false;
  const readQuery=s.raw.readQuery.bind(s.raw);
  s.raw.readQuery=async query=>{
   if(!interrupted&&s.ds.all(SessionReminderAudience)[0].health==='refreshing'&&
      'toJSON' in query&&query.toJSON().shape===SessionProviderRegistrant.shape.id){
    interrupted=true;
    throw new Error('Synthetic interruption before roster comparison');
   }
   return readQuery(query);
  };
  await expect(reconcile()).resolves.toMatchObject({state:'repair-required'});
  expect(interrupted).toBe(true);
  const persisted=s.ds.all(SessionReminderAudience)[0];
  expect(persisted.health).toBe('refreshing');
  expect(persisted.registryRefreshEvidence).not.toMatch(/@|zoom\.us|tk=/);
  expect(s.ds.all(SessionProviderRegistrant).find(row=>row.occurrence.id===s.occurrenceId&&row.providerRegistrantId==='r0')?.present).toBe(true);
  await s.stop();
  restarted=s.make();
  vi.spyOn(restarted.components.services.tasks,'start').mockResolvedValue(undefined);
  const source=()=>restarted!.runNative(s.worker,c=>c.source.read(s.worker,now.toISOString(),'due-only'));
  expect((await source()).map(item=>item.source.id)).toEqual([sibling.id,sibling.id,sibling.id]);
  await restarted.start();
  await restarted.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(3);
  await restarted.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(3);
 }finally{
  await restarted?.stop();
  await s.stop();
 }
});

it('does not reserve a due occurrence while checking existing destination metadata in a refresh',async()=>{
 const s=await setup(2);
 const checking=deferred<void>(),release=deferred<void>();
 let refresh:Promise<unknown>|undefined;
 try{
  let held=false;
  const readQuery=s.raw.readQuery.bind(s.raw);
  s.raw.readQuery=async query=>{
   const audience=s.ds.all(SessionReminderAudience)[0];
   if(!held&&audience.health==='refreshing'&&audience.registryRefreshEvidence&&'toJSON' in query&&
      query.toJSON().shape===NotificationDestination.shape.id){
    held=true;
    checking.resolve();
    await release.promise;
   }
   return readQuery(query);
  };
  refresh=s.runtime.runNative(ctx,c=>c.services.organizer.reconcileProviderRegistrants(ctx,{sessionId:s.sessionId}));
  await Promise.race([checking.promise,refresh.then(()=>{throw new Error('Route check did not start');})]);
  vi.spyOn(s.runtime.components.services.tasks,'start').mockResolvedValue(undefined);
  await s.runtime.start();
  await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(2);
  release.resolve();
  await expect(refresh).resolves.toMatchObject({state:'synced'});
  await s.runtime.runNative(s.worker,c=>c.worker.reconcileNow());
  expect(s.send).toHaveBeenCalledTimes(2);
 }finally{
  release.resolve();
  await Promise.allSettled([refresh]);
  await s.stop();
 }
});

it('holds a known missing Zoom meeting while a same-title peer keeps its reminders', async () => {
  const app = await setup(1);
  let targetStatus: 'ready' | 'missing' | 'transient' | 'ambiguous-404' = 'ready';
  const sibling = { ...app.providerMeeting, id: '90071992547409931235' };
  const fetchFixture = app.fetcher.getMockImplementation()!;
  app.fetcher.mockImplementation(async (...args) => {
    const { pathname } = new URL(String(args[0]));
    if (pathname === '/v2/meetings/' + sibling.id) return Response.json(sibling);
    if (pathname === '/v2/meetings/' + meeting.id) {
      if (targetStatus === 'missing') return Response.json({ code: 3001, message: 'Synthetic missing' }, { status: 404 });
      if (targetStatus === 'ambiguous-404') return new Response('Malformed synthetic response', { status: 404 });
      if (targetStatus === 'transient') return Response.json({ code: 500, message: 'Synthetic outage' }, { status: 503 });
    }
    return fetchFixture(...args);
  });
  try {
    const peerId = await app.runtime.runNative(ctx, async (runtime) => {
      const { sessionId } = await runtime.services.sync.reconcile(ctx, { connectionId, providerSessionId: sibling.id });
      await runtime.services.reminderPolicies.setSeries(ctx, { sessionId, expectedRevision: null, policy });
      await runtime.services.reminderPolicies.setProviderAudience(ctx, { sessionId, expectedRevision: null, enabled: true });
      await runtime.services.organizer.reconcileProviderRegistrants(ctx, { sessionId });
      return app.ds.all(SessionOccurrence).find(slot => slot.session.id === sessionId)!.id;
    });
    const read = () => app.runtime.runNative(app.worker, runtime => runtime.source.read(app.worker, now.toISOString(), 'due-only'));
    const sync = () => app.runtime.runNative(ctx, runtime => runtime.services.sync.reconcile(ctx, { connectionId, providerSessionId: meeting.id }));
    const work = await read();
    const old = work.find(input => input.source.id === app.occurrenceId)!;
    expect(old).toBeDefined();
    expect(work.some(input => input.source.id === peerId)).toBe(true);

    targetStatus = 'transient';
    await expect(sync()).rejects.toMatchObject({ status: 503 });
    expect((await read()).some(input => deliveryKey(input) === deliveryKey(old))).toBe(true);

    targetStatus = 'ambiguous-404';
    await expect(sync()).rejects.toMatchObject({ status: 404, code: 'provider-error' });
    expect((await read()).some(input => deliveryKey(input) === deliveryKey(old))).toBe(true);

    targetStatus = 'missing';
    await expect(sync()).rejects.toMatchObject({ status: 404, code: 'meeting-not-found' });
    const checkpoint = () => app.ds.all(SessionSyncCheckpoint).find(row => row.session.id === app.sessionId)!;
    expect(checkpoint().state).toBe('provider-missing');
    expect(app.ds.all(SessionOccurrence).find(slot => slot.id === app.occurrenceId)?.state).toBe('scheduled');
    const candidate = await read();
    const preview = await app.runtime.runNative(ctx, current => current.services.organizer.preview(ctx, { occurrenceId: app.occurrenceId }));
    const eligible = await app.runtime.runNative(app.worker, runtime => runtime.source.current(app.worker, old));
    expect.soft(candidate.map(item => item.source.id)).not.toContain(app.occurrenceId);
    expect.soft(candidate.map(item => item.source.id)).toContain(peerId);
    expect.soft(preview.total).toBe(0);
    expect.soft(eligible).toBeNull();

    vi.spyOn(app.runtime.components.services.tasks, 'start').mockResolvedValue(undefined);
    await app.runtime.start();
    await app.runtime.runNative(app.worker, runtime => runtime.worker.reconcileNow());
    const attempts = await app.runtime.runNative(app.worker, runtime => runtime.history.read(app.worker, deliveryKey(old)));
    expect(attempts).toHaveLength(0);

    targetStatus = 'transient';
    await expect(sync()).rejects.toMatchObject({ status: 503 });
    expect(checkpoint().state).toBe('provider-missing');
    expect((await read()).some(input => input.source.id === app.occurrenceId)).toBe(false);

    // A successful HTTP read can still fail while writing the fresh schedule to the graph.
    targetStatus = 'ready';
    app.providerMeeting.topic = 'Recovered call';
    const updateQuery = app.ds.updateQuery.bind(app.ds);
    let failProjection = true;
    vi.spyOn(app.ds, 'updateQuery').mockImplementation(async query => {
      const entry = query.toJSON();
      if (failProjection && entry.shape === Session.shape.id && entry.data.title === 'Recovered call') {
        throw new Error('Synthetic partial recovery');
      }
      return updateQuery(query);
    });
    await expect(sync()).rejects.toThrow('Synthetic partial recovery');
    expect(checkpoint()).toMatchObject({ state: 'provider-missing', pendingSnapshot: expect.stringContaining('Recovered call') });
    expect((await read()).some(input => input.source.id === app.occurrenceId)).toBe(false);

    failProjection = false;
    expect((await sync()).state).toBe('synced');
    expect(checkpoint()).toMatchObject({ state: 'synced', pendingSnapshot: '' });
    await app.runtime.runNative(ctx, runtime => runtime.services.organizer.reconcileProviderRegistrants(ctx, { sessionId: app.sessionId }));
    expect((await read()).some(input => input.source.id === app.occurrenceId && input.template.key === 'session.reminder')).toBe(true);
  } finally {
    await app.stop();
  }
});

it.each(['roster refresh', 'organizer edit'] as const)('holds reminders when %s discovers the meeting is gone', async entry => {
  const app = await setup(1);
  const reference = { connectionId, providerSessionId: meeting.id };
  let missing = false;
  const fetchFixture = app.fetcher.getMockImplementation()!;
  app.fetcher.mockImplementation(async (...args) => {
    const { pathname } = new URL(String(args[0]));
    if (missing && pathname === '/v2/meetings/' + meeting.id) {
      return Response.json({ code: 3001 }, { status: 404 });
    }
    return fetchFixture(...args);
  });
  try {
    const due = () => app.runtime.runNative(app.worker, runtime => runtime.source.read(app.worker, now.toISOString(), 'due-only'));
    const refreshRoster = () => app.runtime.runNative(ctx, runtime => runtime.services.organizer.reconcileProviderRegistrants(ctx, { sessionId: app.sessionId }));
    expect((await due()).some(input => input.source.id === app.occurrenceId)).toBe(true);
    const occurrence = app.ds.all(SessionOccurrence).find(row => row.id === app.occurrenceId)!;

    missing = true;
    if (entry === 'roster refresh') {
      expect((await refreshRoster()).state).toBe('stale');
    } else {
      const status = await app.runtime.runNative(ctx, runtime => runtime.services.organizer.updateSettings(ctx, {
        operationId: 'edit-missing-series', occurrenceId: occurrence.id, scope: 'series',
        expectedRevision: occurrence.revision, common: { title: 'Proposed change' },
      }));
      expect(status.state).toBe('failed');
      expect(app.fetcher.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(false);
    }
    expect(app.ds.all(SessionSyncCheckpoint)[0]?.state).toBe('provider-missing');
    expect(await due()).toEqual([]);

    missing = false;
    const recovered = await app.runtime.runNative(ctx, runtime => runtime.services.sync.reconcile(ctx, reference));
    expect(recovered.state).toBe('synced');
    expect(app.ds.all(SessionReminderAudience)[0]?.health).toBe('repair-required');
    expect(await due()).toEqual([]);
    expect((await refreshRoster()).state).toBe('synced');
    expect((await due()).some(input => input.source.id === app.occurrenceId)).toBe(true);
  } finally {
    await app.stop();
  }
});

it('rejects an older repair roster whose provider fetch straddles a same-revision missing-and-restored transition', async () => {
  const app = await setup(1);
  const fetchFixture = app.fetcher.getMockImplementation()!;
  const enter = deferred<void>();
  const resume = deferred<void>();
  let stage: 'start' | 'missing' | 'restored' = 'start';
  let delayed = false;
  app.fetcher.mockImplementation(async (...args) => {
    const url = new URL(String(args[0]));
    if (stage === 'missing' && url.pathname === '/v2/meetings/' + meeting.id) {
      return Response.json({ code: 3001 }, { status: 404 });
    }
    if (url.pathname.endsWith('/registrants') && url.searchParams.get('status') === 'approved') {
      const original = await fetchFixture(...args);
      const body = await original.json();
      if (!delayed) {
        delayed = true;
        enter.resolve();
        await resume.promise;
        return Response.json(body);
      }
      if (stage === 'restored') {
        for (const row of body.registrants) row.join_url = 'https://zoom.us/j/123?tk=restored';
      }
      return Response.json(body);
    }
    return fetchFixture(...args);
  });
  const sync = () => app.runtime.runNative(ctx, runtime =>
    runtime.services.sync.reconcile(ctx, { connectionId, providerSessionId: meeting.id }));
  const refresh = () => app.runtime.runNative(ctx, runtime =>
    runtime.services.organizer.reconcileProviderRegistrants(ctx, { sessionId: app.sessionId }));
  const due = () => app.runtime.runNative(app.worker, runtime => runtime.source.read(app.worker, now.toISOString(), 'due-only'));
  try {
    expect((await due()).length).toBeGreaterThan(0);
    const audience = app.ds.all(SessionReminderAudience)[0];
    audience.health = 'repair-required';
    expect(await due()).toHaveLength(0);
    const oldRead = refresh().catch(error => error);
    await enter.promise;
    stage = 'missing';
    await expect(sync()).rejects.toMatchObject({ code: 'meeting-not-found' });
    stage = 'restored';
    await expect(sync()).resolves.toMatchObject({ state: 'synced' });
    expect(await due()).toHaveLength(0);
    resume.resolve();
    expect.soft((await oldRead)?.state).not.toBe('synced');
    expect.soft(await due()).toHaveLength(0);
    await expect(refresh()).resolves.toMatchObject({ state: 'synced' });
    expect((await due()).length).toBeGreaterThan(0);
  } finally {
    resume.resolve();
    await app.stop();
  }
});
