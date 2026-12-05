import {afterEach,expect,it,vi} from 'vitest';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {MainReminderPolicyStore} from '../src/backend/main/reminderPolicies.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
import {GraphSessionReminderReader} from '../src/backend/reminders/GraphSessionReminderReader.js';
import {Session,SessionReminderPolicy,SessionOccurrence} from '../src/shapes/models.js';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {connectionId,fixture} from './fixtures/main-dsl.js';

const policy={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'one',version:'1'},changeTemplate:{key:'changed',version:'1'},notifyChanges:false,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'suppress' as const};
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});

it('isolates same-title series and prevents legacy policy and cross-series revision replay from arming them through real HTTP',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-01T00:30:00.000Z'));
 const f=hostFixture(),aId='90071992547409931234',bId='90071992547409931235';
 const meetings=[aId,bId].map(id=>({id,type:8,topic:'Same title',start_time:'2026-12-01T01:00:00Z',duration:60,timezone:'UTC',occurrences:[{occurrence_id:'o1',start_time:'2026-12-01T01:00:00Z',duration:60}],settings:{approval_type:0,registration_type:2}}));
 f.fetcher.mockImplementation(async(input?:unknown)=>{
  const url=new URL(String(input));
  if(url.hostname!=='api.zoom.us')throw new Error('unexpected fixture provider');
  const id=url.pathname.split('/').find(part=>part===aId||part===bId);
  const meeting=meetings.find(value=>value.id===id);
  if(!meeting)throw new Error('unexpected fixture meeting');
  if(url.pathname.endsWith('/registrants'))return Response.json({registrants:url.searchParams.get('status')==='approved'?[{id:'same-registrant-id',email:'test@example.test',status:'approved',join_url:'https://zoom.us/j/123?tk=fixture-'+id}]:[],next_page_token:''});
  return Response.json(meeting);
 });
 f.options.configuration!.providerRegistry={locale:'en'};
 const runtime=f.make(),handler=createSessionHttpHandler(runtime);
 async function call(operation:string,input:object){
   const res=await handler(f.request('organizer/'+operation,input));
   return {status:res.status,body:await res.json()};
 }
 try{
  const [a,b]=await runtime.runNative(ctx,async c=>{
   await c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresAt:'2027-01-01T00:00:00.000Z',scopes:['synthetic'],accountId:'acct',hostUserId:'synthetic-host'});
   const sessions=[];
   for(const providerSessionId of [aId,bId]){
    const {sessionId}=await c.services.sync.reconcile(ctx,{connectionId,providerSessionId});
    await c.services.reminderPolicies.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});
    sessions.push(sessionId);
   }
   return sessions;
  });
  expect(a).toBeTruthy();expect(b).toBeTruthy();expect(a).not.toBe(b);
  const occA=f.ds.all(SessionOccurrence).find((row:any)=>row.session.id===a).id,occB=f.ds.all(SessionOccurrence).find((row:any)=>row.session.id===b).id;
  expect(occA).not.toBe(occB);
  const before=await call('setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy});expect(before.status).toBe(200);
  for(const sessionId of [a,b]){
   expect(await call('getSeriesReminderPolicy',{sessionId})).toEqual({status:200,body:{policy:null}});
   const refresh=await call('reconcileProviderRegistrants',{sessionId});expect(refresh.body).toMatchObject({state:'synced'});
  }
  const preview=async(occurrenceId:string)=>{const result=await call('preview',{occurrenceId});expect(result.status,JSON.stringify(result)).toBe(200);return result.body.total;};
  expect(await preview(occA)).toBe(0);
  expect(await preview(occB)).toBe(0);
  const addedA=await call('setSeriesReminderPolicy',{sessionId:a,expectedRevision:null,policy});expect(addedA.status).toBe(200);
  expect(await preview(occA)).toBe(1);
  expect(await preview(occB)).toBe(0);
  const saved=structuredClone(f.ds.all(SessionReminderPolicy));
  f.resource.mockImplementation(async(resources)=>{
   expect(resources).toEqual([{kind:'session',id:b}]);
   throw new Error('deny resource');
  });
  expect((await call('setSeriesReminderPolicy',{sessionId:b,expectedRevision:null,policy})).status).toBe(403);
  expect((await call('getSeriesReminderPolicy',{sessionId:b})).status).toBe(403);
  expect(f.ds.all(SessionReminderPolicy)).toEqual(saved);
  f.resource.mockResolvedValue(undefined);
  expect((await call('setSeriesReminderPolicy',{sessionId:b,expectedRevision:addedA.body.revision,policy})).status).toBe(409);
  expect(f.ds.all(SessionReminderPolicy)).toEqual(saved);
  const bPolicy={...policy,offsetsMinutes:[15],reminderTemplate:{key:'two',version:'2'}};
  const addedB=await call('setSeriesReminderPolicy',{sessionId:b,expectedRevision:null,policy:bPolicy});
  expect(addedB.status).toBe(200);
  expect(await preview(occB)).toBe(1);
  const aState=await call('getSeriesReminderPolicy',{sessionId:a}),bState=await call('getSeriesReminderPolicy',{sessionId:b});
  expect(aState.body.policy).toMatchObject({reminderTemplate:policy.reminderTemplate,offsetsMinutes:policy.offsetsMinutes});
  expect(bState.body.policy).toMatchObject({reminderTemplate:bPolicy.reminderTemplate,offsetsMinutes:bPolicy.offsetsMinutes});
  const paused=await call('setSeriesReminderPolicy',{sessionId:a,expectedRevision:addedA.body.revision,policy:{...policy,enabled:false}});
  expect(paused.status).toBe(200);
  expect(await preview(occA)).toBe(0);
  expect(await preview(occB)).toBe(1);
 }finally{await runtime.stop();}
});

it('refuses a policy attached to a series under an unrecognized record ID in the ordinary reader, while honoring a canonical policy row',async()=>{
 const f=fixture();
 const {sessionId}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const reader=new GraphSessionReminderReader(f.binding,{coordinator:f.coordinator,staleData:()=> 'last-known'});
 const policyStore=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>true);
 expect((await reader.read(ctx)).snapshots[0]!.policy).toBeUndefined();
 const write=await policyStore.setSeries(ctx,{sessionId,expectedRevision:null,policy});
 expect((await reader.read(ctx)).snapshots[0]!.policy).toMatchObject({revision:write.revision,enabled:true});
 // Simulate an orphaned or manually imported row with correct relationships and unexpected identity.
 f.ds.all(SessionReminderPolicy)[0]!.id='https://test.example/unrecognized-policy';
 expect(await policyStore.getSeries(ctx,{sessionId})).toEqual({policy:null});
 expect((await reader.read(ctx)).snapshots[0]!.policy).toBeUndefined();
});

it('never broadens a series suppress policy through ordinary callback fallback',async()=>{
 const f=fixture();
 const {sessionId}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const reader=new GraphSessionReminderReader(f.binding,{coordinator:f.coordinator,staleData:()=> 'last-known'});
 const policyStore=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>true);
 const first=await policyStore.setSeries(ctx,{sessionId,expectedRevision:null,policy});
 expect((await reader.read(ctx)).snapshots[0]!.policy).toMatchObject({staleData:'suppress'});
 await policyStore.setSeries(ctx,{sessionId,expectedRevision:first.revision,policy:{...policy,staleData:'last-known'}});
 expect((await reader.read(ctx)).snapshots[0]!.policy).toMatchObject({staleData:'last-known'});
});

it('protects a pending handoff for series A while allowing a sibling policy change for B',async()=>{
 const f=fixture();
 const {sessionId:a}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 f.raw.id='90071992547409931235';
 const {sessionId:b}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const occA=f.ds.all(SessionOccurrence).find((row:any)=>row.session.id===a).id;
 const store=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>true);
 const [startA,startB]=await Promise.all([store.setSeries(ctx,{sessionId:a,expectedRevision:null,policy}),store.setSeries(ctx,{sessionId:b,expectedRevision:null,policy})]);
 const entered=deferred<void>(),release=deferred<void>();
 const pending=f.coordinator.tryDelivery(sessionSchedulePath(ctx,connectionId,a,occA),async()=>{
   entered.resolve();
   await release.promise;
   return 'handed-off';
 });
 try{
  await entered.promise;
  let committedA=false;
  const pauseA=store.setSeries(ctx,{sessionId:a,expectedRevision:startA.revision,policy:{...policy,enabled:false}}).then(value=>{committedA=true;return value;});
  const pauseB=await store.setSeries(ctx,{sessionId:b,expectedRevision:startB.revision,policy:{...policy,enabled:false}});
  expect(pauseB.revision).not.toBe(startB.revision);
  expect(committedA).toBe(false);
  expect(await f.coordinator.tryDelivery(sessionSchedulePath(ctx,connectionId,a,occA),async()=>{throw new Error('writer priority lost');})).toBeUndefined();
  release.resolve();
  expect(await pending).toBe('handed-off');
  expect((await pauseA).revision).not.toBe(startA.revision);
  expect((await store.getSeries(ctx,{sessionId:a})).policy?.enabled).toBe(false);
  expect((await store.getSeries(ctx,{sessionId:b})).policy?.enabled).toBe(false);
 }finally{release.resolve();await pending;}
});

it('replays only one of two organizer writes for the same expected revision and rejects foreign app write before accessing graph',async()=>{
 const f=fixture();
 const {sessionId}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const authorize=vi.fn(async()=>{});
 const store=new MainReminderPolicyStore(f.binding,f.coordinator,authorize,()=>true);
 const alpha=await store.setSeries(ctx,{sessionId,expectedRevision:null,policy});
 const requested=[false,true].map(enabled=>store.setSeries(ctx,{sessionId,expectedRevision:alpha.revision,policy:{...policy,enabled}}));
 const results=await Promise.allSettled(requested);
 const accepted=results.filter(result=>result.status==='fulfilled');
 const refused=results.filter(result=>result.status==='rejected');
 expect(accepted).toHaveLength(1);
 expect(refused).toHaveLength(1);
 const persisted=await store.getSeries(ctx,{sessionId});
 expect(persisted.policy?.revision).toBe(accepted[0]?.value.revision);
 const calls=f.ds.queries.length;
 const writes=structuredClone(f.ds.all(SessionReminderPolicy));
 await expect(store.setSeries({...ctx,applicationId:'foreign'},{sessionId,expectedRevision:persisted.policy!.revision,policy})).rejects.toThrow();
 expect(f.ds.queries).toHaveLength(calls);
 expect(f.ds.all(SessionReminderPolicy)).toEqual(writes);
});

it('refuses the native automation identity before querying series settings',async()=>{
 const f=fixture();
 const {sessionId}=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const organizer=vi.fn(async()=>{});
 const store=new MainReminderPolicyStore(f.binding,f.coordinator,organizer,()=>true);
 await store.setSeries(ctx,{sessionId,expectedRevision:null,policy});
 const before=f.ds.queries.length;
 const native={...ctx,actorId:'worker'};
 await expect(store.getSeries(native,{sessionId})).rejects.toThrow();
 await expect(store.setSeries(native,{sessionId,expectedRevision:null,policy})).rejects.toThrow();
 expect(f.ds.queries).toHaveLength(before);
 expect((await store.getSeries(ctx,{sessionId})).policy?.enabled).toBe(true);
});
