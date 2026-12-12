import {MainSessionStore} from '../src/backend/main/context.js';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {deliveryKey,type DeliveryRecord} from '@linked.cm/notifications';
import {SimpleNotificationDispatcher} from '@linked.cm/notifications/runtime';
import {NotificationDestination,NotificationPreference} from '@linked.cm/notifications/models';
import {GraphSessionReminderReader} from '../src/backend/reminders/GraphSessionReminderReader.js';
import type {ProviderSnapshot} from '../src/contracts/provider.js';
import {SessionReminderWorkSource} from '../src/backend/reminders/SessionReminderWorkSource.js';
import {SessionConnection,Session,SessionOccurrence,SessionRegistration,SessionSyncCheckpoint,SessionReminderPolicy,SessionReminderSource} from '../src/shapes/models.js';
import {ctx,now,routes,fixture,snapshot,accepted,History} from './reminder-fixture.js';
import {fixture as graphFixture,ctx as graphCtx,connectionId} from './fixtures/main-dsl.js';
afterEach(()=>vi.useRealTimers());
describe('S5 reconstructed N3 work',()=>{
 it('rebuilds due work through a fresh source, dispatcher and worker without repeating accepted delivery',async()=>{
  vi.useFakeTimers();const f=fixture(),a=f.runtime();expect(vi.getTimerCount()).toBe(0);
  await a.worker.start();await a.worker.reconcileNow();await a.worker.stop();expect(f.send).toHaveBeenCalledTimes(3);
  const b=f.runtime();await b.worker.start();await b.worker.reconcileNow();await b.worker.stop();expect(f.send).toHaveBeenCalledTimes(3);expect(vi.getTimerCount()).toBe(0);
 });
 it.each(['accepted','delivered','uncertain','attempting'] as const)('restart suppresses %s business history, treating an interrupted attempt as uncertainty',async outcome=>{
  const f=fixture(),input=(await f.source().read(ctx,now))[0]!;f.history.rows.push({...accepted(input),outcome});
  const reconstructed=f.source(),inputs=await reconstructed.read(ctx,now);expect(inputs).toHaveLength(2);expect(inputs.map(deliveryKey)).not.toContain(deliveryKey(input));
  const runtime=f.runtime(reconstructed);expect(await runtime.dispatcher.dispatch(ctx,input)).toMatchObject({state:'skipped',reason:'already-recorded'});expect(f.send).not.toHaveBeenCalled();
  expect(await runtime.dispatcher.dispatch(ctx,inputs[0]!)).toMatchObject({outcome:'accepted'});expect(f.send).toHaveBeenCalledOnce();
 });
 it('new reconstruction skips expired reminders and missing policy while a within-window reminder remains eligible',async()=>{
  const f=fixture();f.state.time='2026-11-01T17:32:00.001Z';expect(await f.source().read(ctx,f.state.time)).toEqual([]);
  f.state.time='2026-11-01T17:32:00.000Z';expect(await f.source().read(ctx,f.state.time)).toHaveLength(3);
  f.state.snapshots[0]!.policy!.offsetsMinutes=[0];f.state.time='2026-11-01T18:15:00.000Z';f.state.snapshots[0]!.policy!.lateGraceMinutes=30;expect(await f.source().read(ctx,f.state.time)).toEqual([]);
  delete f.state.snapshots[0]!.policy;expect(await f.source().read(ctx,now)).toEqual([]);
 });
 it('late consent is eligible only inside project catchup, without changing anyone else’s delivery key',async()=>{
  const f=fixture();f.state.snapshots[0]!.destinations[0]!.permission='denied';const initial=await f.source().read(ctx,now);f.history.rows.push(...initial.map(accepted));
  f.state.snapshots[0]!.destinations[0]!.permission='granted';f.state.time='2026-11-01T17:31:00.000Z';expect((await f.source().read(ctx,f.state.time)).map(i=>i.destinationId)).toEqual(['dest-email']);
  f.state.time='2026-11-01T17:33:00.000Z';expect(await f.source().read(ctx,f.state.time)).toEqual([]);
 });
 it.each(['optout','cancel','reschedule','revision','destination'] as const)('beforeSend refuses %s drift during async preparation with a valid positive control',async change=>{
  const f=fixture(),source=f.source(),input=(await source.read(ctx,now))[0]!;
  const runtime=f.runtime(source,async()=>{const s=f.state.snapshots[0]!;
   if(change==='optout')s.destinations[0]!.permission='denied';
   if(change==='cancel')s.occurrence.state='cancelled';
   if(change==='reschedule')s.occurrence.startUtc='2026-11-01T18:30:00.000Z';
   if(change==='revision')s.policy!.reminderTemplate.version='2';
   if(change==='destination')s.destinations[0]!.privateReference='new-reference';
  });
  expect(await runtime.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});expect(f.send).not.toHaveBeenCalled();
  const positive=fixture(),work=positive.source(),valid=(await work.read(ctx,now))[0]!;
  expect(await positive.runtime(work).dispatcher.dispatch(ctx,valid)).toMatchObject({outcome:'accepted'});expect(positive.send).toHaveBeenCalledOnce();
 });
 it('source/observation/history failures stay visible and never release untracked work',async()=>{
  for(const fail of ['read','save','history']){
   const f=fixture();if(fail==='read')vi.mocked(f.reader.read).mockRejectedValueOnce(Error('domain down'));
   if(fail==='save')vi.mocked(f.reader.saveObservation).mockRejectedValueOnce(Error('observation down'));
   if(fail==='history')vi.spyOn(f.history,'read').mockRejectedValueOnce(Error('history down'));
   await expect(f.source().read(ctx,now)).rejects.toThrow('down');expect(f.send).not.toHaveBeenCalled();expect(f.history.rows).toEqual([]);
   expect(await f.source().read(ctx,now)).toHaveLength(3);
  }
 });
 it('scope, draft and actor refusal precede private reads; operator activation remains independent',async()=>{
  const f=fixture(),source=f.source();
  for(const value of [{...ctx,branchId:'draft'},{...ctx,applicationId:'other'},{...ctx,actorId:'forged'}])await expect(source.read(value,now)).rejects.toThrow();
  expect(f.reader.read).not.toHaveBeenCalled();const input=(await source.read(ctx,now))[0]!;
  expect(await f.runtime(source,undefined,false).dispatcher.dispatch(ctx,input)).toMatchObject({state:'skipped',reason:'ineligible'});expect(f.send).not.toHaveBeenCalled();
  expect(await f.runtime(source).dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'accepted'});
 });
});
function graph(){
 const f=graphFixture(),s=snapshot(),scope={organizationId:graphCtx.organizationId,applicationId:graphCtx.applicationId,environmentId:graphCtx.environmentId,branchId:'main'};
 const seed=(shape:unknown,value:object)=>f.ds.seed(shape,{...scope,...value});
 seed(Session,{id:'series-a',connection:{id:connectionId},providerSessionId:'meeting',title:s.occurrence.title});
 seed(SessionOccurrence,{id:'occ-a',session:{id:'series-a'},providerOccurrenceId:'occ-provider',startUtc:new Date(s.occurrence.startUtc),endUtc:new Date(s.occurrence.endUtc),timezone:s.occurrence.timezone,revision:'r1',state:'scheduled'});
 seed(SessionRegistration,{...s.registrations[0],session:{id:'series-a'}});
 seed(SessionSyncCheckpoint,{id:'checkpoint',session:{id:'series-a'},state:'synced'});
 seed(SessionReminderPolicy,{id:new MainSessionStore(f.binding).seriesReminderPolicyId(graphCtx,'series-a'),connection:{id:connectionId},session:{id:'series-a'},...s.policy,reminderTemplateKey:'session.reminder',reminderTemplateVersion:'1',changeTemplateKey:'session.changed',changeTemplateVersion:'1'});
 for(const d of s.destinations)seed(NotificationDestination,{...d,applicationId:graphCtx.applicationId,privateDestinationReference:d.privateReference});
 const reader=new GraphSessionReminderReader(f.binding,{coordinator:f.coordinator,staleData:()=> 'last-known'}),history=new History();
 const source=()=>{
  const work:SessionReminderWorkSource=new SessionReminderWorkSource({scope:{...graphCtx,branchId:'main'},reader,history,coordinator:f.coordinator,routes,clock:()=>new Date(now),
   previewHistoryEligibility:(context,input)=>dispatcher.checkHistoryEligibility(context,input)});
  const dispatcher=new SimpleNotificationDispatcher({scope:graphCtx,history,authorize:async context=>{await reader.admit(context);},
   current:work.current.bind(work),resolveDestination:work.resolveDestination.bind(work),provider:()=>({kind:'fixture',accountId:'account'}),
   attemptId:(_ctx,op)=>op,clock:()=>new Date(now),deliver:async()=>{throw Error('Preview cannot deliver');}});
  return work;
 };
 return {...f,reader,history,source,seed};
}
describe('S5 serialized Query DSL batch reader (fixture, not real graph certification)',()=>{
 it('reads fixed batches, persists only schedule business facts and survives reader reconstruction',async()=>{
  const f=graph(),source=f.source(),work=await source.read(graphCtx,now);expect(work).toHaveLength(3);
  const rows=f.ds.all(SessionReminderSource);expect(rows).toHaveLength(1);expect(Object.keys(rows[0])).not.toEqual(expect.arrayContaining(['initialized','generation','personId','fingerprint']));
  const before=f.ds.queries.length;expect((await source.preview(graphCtx,'occ-a')).total).toBe(3);
  const reads=f.ds.queries.slice(before);
  expect(reads.slice(0,2).map(query=>query.shape)).toEqual([SessionOccurrence.shape.id,Session.shape.id]);
  expect(reads.slice(2)).toHaveLength(9);expect(rows).toHaveLength(1);
  const beforeUnchanged=f.ds.queries.length;
  expect(await f.source().read(graphCtx,now,'due-only')).toHaveLength(3);
  expect(f.ds.queries.slice(beforeUnchanged)).toHaveLength(9);
  const occurrence=f.ds.all(SessionOccurrence)[0];occurrence.startUtc=new Date('2026-11-01T19:00:00Z');occurrence.endUtc=new Date('2026-11-01T20:00:00Z');occurrence.revision='r2';
  expect(await source.current(graphCtx,work[0]!)).toBeNull();const moved=await f.source().read(graphCtx,now);expect(moved).toHaveLength(6);expect(rows[0].startUtc.toISOString()).toBe('2026-11-01T19:00:00.000Z');expect(rows[0].previousStartUtc.toISOString()).toBe('2026-11-01T18:00:00.000Z');
  expect((await f.source().read(graphCtx,now)).map(deliveryKey)).toEqual(moved.map(deliveryKey));
 });
 it('missing stale configuration disables delivery; duplicate preference fails visibly with canonical positive control',async()=>{
  const f=graph(),reader=new GraphSessionReminderReader(f.binding,{coordinator:f.coordinator});
  expect((await reader.read(graphCtx)).snapshots[0]!.policy).toBeUndefined();expect(await f.source().read(graphCtx,now)).toHaveLength(3);
  for(const id of ['p1','p2'])f.seed(NotificationPreference,{id,personId:'person-a',channel:'email',enabled:true,language:'en'});
  await expect(f.source().read(graphCtx,now)).rejects.toThrow('Ambiguous notification preference');
 });
 it('cross-meeting occurrence coverage cannot alias through a matching provider occurrence string',async()=>{
  const f=graph();f.seed(Session,{id:'foreign-series',connection:{id:connectionId},providerSessionId:'different-meeting',title:'Other'});
  f.seed(SessionOccurrence,{id:'foreign-occurrence',session:{id:'foreign-series'},providerOccurrenceId:'occ-provider',startUtc:new Date(snapshot().occurrence.startUtc),endUtc:new Date(snapshot().occurrence.endUtc),timezone:'UTC',revision:'r',state:'scheduled'});
  f.ds.all(SessionRegistration)[0].coveredOccurrenceIds=['foreign-occurrence'];expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(0);
  f.ds.all(SessionRegistration)[0].coveredOccurrenceIds=['occ-a'];expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(3);
 });
 it.each(['update','readback'] as const)('complete observation create survives a later %s failure without a stranded baseline or invented event',async failure=>{
  const f=graph(),update=f.ds.updateQuery.bind(f.ds),select=f.ds.selectQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async query=>{if(failure==='update'&&fail&&query.toJSON().shape===SessionReminderSource.shape.id){fail=false;throw Error('observation update failed');}return update(query);};
  f.ds.selectQuery=async query=>{const value=query.toJSON();if(failure==='readback'&&fail&&value.shape===SessionReminderSource.shape.id&&value.one){fail=false;throw Error('observation readback failed');}return select(query);};
  await expect(f.source().read(graphCtx,now)).rejects.toThrow('failed');
  expect(f.ds.all(SessionReminderSource)).toHaveLength(1);expect(f.ds.all(SessionReminderSource)[0].startUtc.toISOString()).toBe('2026-11-01T18:00:00.000Z');
  const before=structuredClone(f.ds.all(SessionReminderSource)),writes=vi.spyOn(f.ds,'updateQuery'),creates=vi.spyOn(f.ds,'createQuery');
  expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(3);expect(writes).not.toHaveBeenCalled();expect(creates).not.toHaveBeenCalled();expect(f.ds.all(SessionReminderSource)).toEqual(before);
  const restarted=await f.source().read(graphCtx,now);expect(restarted).toHaveLength(3);expect(restarted.every(input=>input.template.key==='session.reminder')).toBe(true);expect(f.ds.all(SessionReminderSource)).toEqual(before);
 });
 it.each(['update','readback'] as const)('changed observation %s failure stays visible and retry preserves one forward event',async failure=>{
  const f=graph();await f.source().read(graphCtx,now);const occurrence=f.ds.all(SessionOccurrence)[0];occurrence.startUtc=new Date('2026-11-01T19:00:00Z');occurrence.endUtc=new Date('2026-11-01T20:00:00Z');occurrence.revision='r2';
  const update=f.ds.updateQuery.bind(f.ds),select=f.ds.selectQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async query=>{if(failure==='update'&&fail&&query.toJSON().shape===SessionReminderSource.shape.id){fail=false;throw Error('observation update failed');}return update(query);};
  f.ds.selectQuery=async query=>{const value=query.toJSON();if(failure==='readback'&&fail&&value.shape===SessionReminderSource.shape.id&&value.one){fail=false;throw Error('observation readback failed');}return select(query);};
  await expect(f.source().read(graphCtx,now)).rejects.toThrow('failed');const persisted=structuredClone(f.ds.all(SessionReminderSource));
  const writes=vi.spyOn(f.ds,'updateQuery'),creates=vi.spyOn(f.ds,'createQuery');expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(6);
  expect(writes).not.toHaveBeenCalled();expect(creates).not.toHaveBeenCalled();expect(f.ds.all(SessionReminderSource)).toEqual(persisted);
  const restarted=await f.source().read(graphCtx,now),again=await f.source().read(graphCtx,now);expect(restarted).toHaveLength(6);expect(again.map(deliveryKey)).toEqual(restarted.map(deliveryKey));
  expect(f.ds.all(SessionReminderSource)[0].previousStartUtc.toISOString()).toBe('2026-11-01T18:00:00.000Z');expect(f.ds.all(SessionReminderSource)[0].startUtc.toISOString()).toBe('2026-11-01T19:00:00.000Z');
 });
 it('private-main admission rejects draft, physical mismatch and revoked access before queries',async()=>{
  const f=graph();await expect(f.reader.read({...graphCtx,branchId:'draft'} as unknown as typeof graphCtx)).rejects.toThrow();expect(f.ds.queries).toHaveLength(0);
  expect(()=>new GraphSessionReminderReader({...f.binding,executionBranchId:'physical-draft'},{coordinator:f.coordinator})).toThrow();
  const denied=new GraphSessionReminderReader({...f.binding,verifyPrivateAccess:async()=>{throw Error('private denied');}},{coordinator:f.coordinator});
  await expect(denied.read(graphCtx)).rejects.toThrow();expect(f.ds.queries).toHaveLength(0);
  expect((await f.reader.read(graphCtx)).snapshots).toHaveLength(1);
 });
 it('query failures and unconfirmed writes reject instead of empty success',async()=>{
  const f=graph(),select=vi.spyOn(f.ds,'selectQuery');select.mockRejectedValueOnce(Error('query failed'));
  await expect(f.source().read(graphCtx,now)).rejects.toThrow('query failed');expect(f.ds.all(SessionReminderSource)).toHaveLength(0);
  expect(await f.source().read(graphCtx,now)).toHaveLength(3);
  f.ds.all(SessionOccurrence)[0].revision='r2';
  const update=vi.spyOn(f.ds,'updateQuery').mockResolvedValueOnce([]);await expect(f.source().read(graphCtx,now)).rejects.toThrow('persistence unconfirmed');update.mockRestore();
  expect(await f.source().read(graphCtx,now)).toHaveLength(3);
 });
 it('a disconnected Zoom connection fences ordinary reminders for planning and current reads; restored and unrelated fixtures stay eligible',async()=>{
  const f=graph(),prior=await f.source().read(graphCtx,now);
  expect(prior).toHaveLength(3);
  const selected=f.ds.all(SessionConnection).find(row=>row.id===connectionId&&row.providerKind==='zoom');
  expect(selected?.health).not.toBe('disconnected');
  selected!.health='disconnected';
  expect(await f.source().read(graphCtx,now)).toEqual([]);
  for(const input of prior)expect(await f.source().current(graphCtx,input)).toBeNull();
  expect(await f.reader.readForPlanning(graphCtx)).toMatchObject({snapshots:[],observations:[]});
  expect(await f.source().preview(graphCtx,'occ-a')).toMatchObject({total:0,staleOccurrenceIds:[]});
  selected!.health='connected';
  expect(await f.source().read(graphCtx,now)).toHaveLength(3);
  expect((await f.reader.readForPlanning(graphCtx)).snapshots).toHaveLength(1);
  expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(3);
  const siblingConnectionId=connectionId+'-sibling';
  const siblingSessionId='series-sibling',siblingOccurrenceId='occ-sibling';
  f.seed(SessionConnection,{...selected,id:siblingConnectionId});
  f.seed(Session,{...f.ds.all(Session)[0],id:siblingSessionId,connection:{id:siblingConnectionId}});
  f.seed(SessionOccurrence,{...f.ds.all(SessionOccurrence)[0],id:siblingOccurrenceId,session:{id:siblingSessionId}});
  f.seed(SessionRegistration,{...f.ds.all(SessionRegistration)[0],id:'registration-sibling',session:{id:siblingSessionId},coveredOccurrenceIds:[siblingOccurrenceId]});
  f.seed(SessionSyncCheckpoint,{...f.ds.all(SessionSyncCheckpoint)[0],id:'checkpoint-sibling',session:{id:siblingSessionId}});
  f.seed(SessionReminderPolicy,{...f.ds.all(SessionReminderPolicy)[0],
    id:new MainSessionStore(f.binding).seriesReminderPolicyId(graphCtx,siblingSessionId),
    session:{id:siblingSessionId},connection:{id:siblingConnectionId}});
  selected!.health='disconnected';
  const unaffected=await f.source().read(graphCtx,now);
  expect(unaffected).toHaveLength(3);
  expect(unaffected.every(input=>input.source.id===siblingOccurrenceId)).toBe(true);
 });
});

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
async function synchronizedFixture(twoMeetings=false){
 const f=graphFixture(),s=snapshot(),seed=(shape:unknown,value:object)=>f.ds.seed(shape,{...graphCtx,...value});
 const provider=(meeting='meeting-a',start='2026-11-01T18:00:00.000Z',title='Original',revision='r1',providerOccurrenceId='o1'):ProviderSnapshot=>({
  ref:{connectionId,providerSessionId:meeting},revision,cancelled:false,settings:{},
  common:{title,startUtc:start,endUtc:new Date(Date.parse(start)+3_600_000).toISOString(),timezone:'UTC',kind:'meeting' as const},
  occurrences:[{providerOccurrenceId,startUtc:start,endUtc:new Date(Date.parse(start)+3_600_000).toISOString()}]});
 for(const meeting of twoMeetings?['meeting-a','meeting-b']:['meeting-a']){
  await f.sync.applyConfirmed(graphCtx,provider(meeting));
  const session=f.ds.all(Session).find(row=>row.providerSessionId===meeting),occurrence=f.ds.all(SessionOccurrence).find(row=>row.session.id===session.id);
  seed(SessionRegistration,{...s.registrations[0]!,id:'registration-'+meeting,session:{id:session.id},coveredOccurrenceIds:[occurrence.id]});
 }
 for(const session of f.ds.all(Session))
  seed(SessionReminderPolicy,{id:new MainSessionStore(f.binding).seriesReminderPolicyId(graphCtx,session.id),connection:{id:connectionId},session:{id:session.id},...s.policy,channels:['email'],reminderTemplateKey:'session.reminder',reminderTemplateVersion:'1',changeTemplateKey:'session.changed',changeTemplateVersion:'1'});
 seed(NotificationDestination,{...s.destinations[0]!,applicationId:graphCtx.applicationId,privateDestinationReference:'opaque:email'});
 const policy={staleData:'last-known' as 'last-known'|'suppress'};
 const reader=new GraphSessionReminderReader(f.binding,{coordinator:f.coordinator,staleData:()=>policy.staleData}),history=new History();
 const source:SessionReminderWorkSource=new SessionReminderWorkSource({scope:{...graphCtx,branchId:'main'},reader,history,coordinator:f.coordinator,routes,clock:()=>new Date(now),
  previewHistoryEligibility:(context,input)=>dispatcher.checkHistoryEligibility(context,input)});
 const sent:import('@linked.cm/notifications').DeliveryInput[]=[];let operation=0;
 const dispatcher=new SimpleNotificationDispatcher({scope:graphCtx,enabled:true,history,authorize:async context=>{await reader.admit(context);},
  current:source.current.bind(source),resolveDestination:source.resolveDestination.bind(source),provider:()=>({kind:'fixture',accountId:'account'}),
  attemptId:(_ctx,id)=>id,operationId:()=>String(++operation),clock:()=>new Date(now),deliver:async(_ctx,request)=>{await request.beforeSend();sent.push(request.input);return {state:'accepted',acceptedAt:now};}});
 const drain=async()=>{for(const input of await source.read(graphCtx,now))await dispatcher.dispatch(graphCtx,input);};
 return {...f,source,reader,history,dispatcher,sent,provider,policy,drain};
}
describe('S3/S5 coherent schedule reads and recovery',()=>{
 it.each([false,true])('one reschedule sends one change; concurrent read/current/preview wait for the completed projection (overlap=%s)',async overlap=>{
  const f=await synchronizedFixture(),old=(await f.source.read(graphCtx,now))[0]!,paused=deferred(),release=deferred();
  const update=f.ds.updateQuery.bind(f.ds);
  f.ds.updateQuery=async query=>{const value=query.toJSON();if(overlap&&value.shape===Session.shape.id&&value.data.title==='Moved title'){paused.resolve();await release.promise;}return update(query);};
  const moving=f.sync.applyConfirmed(graphCtx,f.provider('meeting-a','2026-11-01T19:00:00.000Z','Moved title','r2'));
  let reads:Promise<unknown[]>;
  if(overlap){
   await paused.promise;let completed=0;
   reads=Promise.all([f.source.read(graphCtx,now),f.source.current(graphCtx,old),f.source.preview(graphCtx,old.source.id),f.source.resolveDestination(graphCtx,old)])
    .then(value=>{completed++;return value;});
   await new Promise<void>(done=>setImmediate(done));const during=completed;release.resolve();await moving;expect(during).toBe(0);
  }else{await moving;reads=Promise.all([f.source.read(graphCtx,now),f.source.current(graphCtx,old),f.source.preview(graphCtx,old.source.id),f.source.resolveDestination(graphCtx,old)]);}
  const results=await reads;expect(results[1]).toBeNull();expect(results[2]).toMatchObject({total:2});expect(results[3]).toBeNull();
  await f.drain();expect(f.sent).toHaveLength(1);expect(f.sent[0]!.template.data).toMatchObject({title:'Moved title',startUtc:'2026-11-01T19:00:00.000Z',previousStartUtc:'2026-11-01T18:00:00.000Z'});
  await f.drain();expect(f.sent).toHaveLength(1);
 });
 it('partial failure retains complete observed facts, suppress policy blocks, and recovery emits one actual change',async()=>{
  const f=await synchronizedFixture();await f.source.read(graphCtx,now);const before=structuredClone(f.ds.all(SessionReminderSource));
  const update=f.ds.updateQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async query=>{const value=query.toJSON();if(fail&&value.shape===Session.shape.id&&value.data.title==='Moved title'){fail=false;throw Error('partial title failure');}return update(query);};
  const moved=f.provider('meeting-a','2026-11-01T19:00:00.000Z','Moved title','r2');
  await expect(f.sync.applyConfirmed(graphCtx,moved)).rejects.toThrow('partial title failure');
  expect(f.ds.all(SessionSyncCheckpoint)[0]).toMatchObject({state:'retry-needed'});expect(f.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot).not.toBe('');
  const batch=await f.reader.read(graphCtx);expect(batch.snapshots[0]!.occurrence).toMatchObject({title:'Original',startUtc:'2026-11-01T18:00:00.000Z',endUtc:'2026-11-01T19:00:00.000Z',timezone:'UTC',revision:'r1',state:'scheduled',syncState:'retry-needed'});
  const work=await f.source.read(graphCtx,now);expect(work).toHaveLength(1);expect(work[0]!.template.key).toBe('session.reminder');expect(f.ds.all(SessionReminderSource)).toEqual(before);
  f.policy.staleData='suppress';expect(await f.source.read(graphCtx,now)).toEqual([]);f.policy.staleData='last-known';
  await f.drain();expect(f.sent).toHaveLength(1);expect(f.sent[0]!.template.data.title).toBe('Original');
  await f.sync.applyConfirmed(graphCtx,moved);await f.drain();expect(f.sent).toHaveLength(2);expect(f.sent[1]!.template.data).toMatchObject({title:'Moved title',previousStartUtc:'2026-11-01T18:00:00.000Z'});
  await f.drain();expect(f.sent).toHaveLength(2);
 });
 it('incomplete first projection has no invented baseline or work, but keeps a warning and recovers normally',async()=>{
  const f=await synchronizedFixture(),update=f.ds.updateQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async query=>{const value=query.toJSON();if(fail&&value.shape===Session.shape.id&&value.data.title==='Moved title'){fail=false;throw Error('partial title failure');}return update(query);};
  const moved=f.provider('meeting-a','2026-11-01T19:00:00.000Z','Moved title','r2');await expect(f.sync.applyConfirmed(graphCtx,moved)).rejects.toThrow();
  const occurrence=f.ds.all(SessionOccurrence)[0];expect(await f.source.read(graphCtx,now)).toEqual([]);expect(f.ds.all(SessionReminderSource)).toHaveLength(0);
  expect(await f.source.preview(graphCtx,occurrence.id)).toMatchObject({total:0,staleOccurrenceIds:[occurrence.id]});
  await f.sync.applyConfirmed(graphCtx,moved);const recovered=await f.source.read(graphCtx,now);expect(recovered).toHaveLength(1);expect(recovered[0]!.template.key).toBe('session.reminder');
 });
 it.each(['series','occurrence','item','removed'] as const)('accepted partial %s cancellation never revives target reminders; unaffected peers remain eligible',async kind=>{
  const f=await synchronizedFixture(true),baseline=f.provider();baseline.occurrences=[...baseline.occurrences,{...baseline.occurrences[0]!,providerOccurrenceId:'o2'}];
  await f.sync.applyConfirmed(graphCtx,baseline);f.ds.all(SessionRegistration).find(row=>row.id==='registration-meeting-a').coverageScope='series';
  const before=await f.source.read(graphCtx,now),session=f.ds.all(Session).find(row=>row.providerSessionId==='meeting-a');
  const target=f.ds.all(SessionOccurrence).find(row=>row.session.id===session.id&&row.providerOccurrenceId==='o1'),peer=f.ds.all(SessionOccurrence).find(row=>row.session.id===session.id&&row.providerOccurrenceId==='o2');
  const pending=structuredClone(baseline);pending.revision='cancel-r2';
  if(kind==='series'||kind==='occurrence')pending.cancelled=true;
  if(kind==='occurrence')pending.ref.providerOccurrenceId='o1';
  if(kind==='item')pending.occurrences[0]!.cancelled=true;
  if(kind==='removed')pending.occurrences=pending.occurrences.filter(item=>item.providerOccurrenceId!=='o1');
  const update=f.ds.updateQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async query=>{const value=query.toJSON();if(fail&&value.shape===SessionOccurrence.shape.id&&value.data.state==='cancelled'){fail=false;throw Error('partial cancellation projection');}return update(query);};
  const apply=()=>kind==='series'||kind==='occurrence'?f.sync.applyCancellation(graphCtx,pending.ref,kind,pending):f.sync.applyConfirmed(graphCtx,pending);
  await expect(apply()).rejects.toThrow('partial cancellation projection');
  const retained=await f.source.read(graphCtx,now);expect(retained.some(input=>input.source.id===target.id)).toBe(false);
  expect(retained.some(input=>input.source.id===peer.id)).toBe(kind!=='series');expect(retained).toHaveLength(kind==='series'?1:2);
  expect(await f.source.current(graphCtx,before.find(input=>input.source.id===target.id)!)).toBeNull();
  const preview=await f.source.preview(graphCtx,target.id);expect(preview).toMatchObject({total:0,staleOccurrenceIds:[target.id]});
  await f.drain();expect(f.sent.some(input=>input.source.id===target.id)).toBe(false);expect(f.sent).toHaveLength(kind==='series'?1:2);
  await apply();const recovered=await f.source.read(graphCtx,now);expect(recovered.filter(input=>input.source.id===target.id).every(input=>input.template.key==='session.changed')).toBe(true);
 });
 it('foreign or malformed accepted pending evidence refuses visibly; a mapping proposal holds reminders without parsing its details',async()=>{
  const f=await synchronizedFixture();await f.source.read(graphCtx,now);const checkpoint=f.ds.all(SessionSyncCheckpoint)[0],initial=structuredClone(checkpoint);
  for(const raw of ['not-json',JSON.stringify({...f.provider(),ref:{connectionId:'foreign',providerSessionId:'meeting-a'}})]){
   Object.assign(checkpoint,{state:'retry-needed',pendingSnapshot:raw});await expect(f.source.read(graphCtx,now)).rejects.toThrow();expect(f.sent).toHaveLength(0);
  }
  Object.assign(checkpoint,{state:'retry-needed',pendingSnapshot:JSON.stringify(f.provider()),providerSessionId:'foreign'});await expect(f.source.read(graphCtx,now)).rejects.toThrow('binding mismatch');
  Object.assign(checkpoint,initial,{state:'mapping-review',pendingSnapshot:'unapplied opaque proposal'});expect(await f.source.read(graphCtx,now)).toHaveLength(0);
 });
 it('ordinary provider outage preserves coherent old schedules while mapping review holds reminders',async()=>{
  const f=await synchronizedFixture(),initial=(await f.source.read(graphCtx,now))[0]!;
  vi.spyOn(f.sync.provider,'read').mockRejectedValueOnce(Error('provider unavailable'));
  await expect(f.sync.reconcile(graphCtx,{connectionId,providerSessionId:'meeting-a'})).rejects.toThrow('provider unavailable');
  expect(f.ds.all(SessionSyncCheckpoint)[0]).toMatchObject({state:'retry-needed',pendingSnapshot:''});
  const outage=await f.source.read(graphCtx,now);expect(outage).toHaveLength(1);expect(deliveryKey(outage[0]!)).toBe(deliveryKey(initial));
  const result=await f.sync.applyConfirmed(graphCtx,f.provider('meeting-a','2026-11-01T19:00:00.000Z','Unapplied title','r2','new-provider-occurrence'));
  expect(result.state).toBe('mapping-review');const proposed=await f.reader.read(graphCtx);expect(proposed.snapshots[0]).toMatchObject({scheduleComplete:true,occurrence:{title:'Original',syncState:'mapping-review'}});
  expect((await f.source.preview(graphCtx,initial.source.id))).toMatchObject({total:0,staleOccurrenceIds:[initial.source.id]});
 });
 it('replacing every date of one recurring series holds its old reminders and leaves a same-title series eligible',async()=>{
  const f=await synchronizedFixture(true);
  const before=f.provider();
  const week=7*24*60*60_000;
  before.occurrences=Array.from({length:3},(_,index)=>({
   providerOccurrenceId:index===0?'o1':'before-'+index,
   startUtc:new Date(Date.parse(before.common.startUtc)+index*week).toISOString(),
   endUtc:new Date(Date.parse(before.common.endUtc)+index*week).toISOString(),
  }));
  const first=f.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='o1'&&
   row.session.id===f.ds.all(Session).find(row=>row.providerSessionId==='meeting-a').id);
  await f.sync.applyConfirmed(graphCtx,before);
  f.ds.all(SessionRegistration).find(row=>row.id==='registration-meeting-a').coverageScope='series';
  const affected=new Set(f.ds.all(SessionOccurrence).filter(row=>row.session.id===first.session.id).map(row=>row.id));
  const initial=await f.source.read(graphCtx,now);
  expect(initial.filter(input=>affected.has(input.source.id))).toHaveLength(3);
  const replacement=structuredClone(before);
  replacement.revision='series-moved';
  replacement.occurrences=replacement.occurrences.map((row,index)=>({
   providerOccurrenceId:'after-'+index,
   startUtc:new Date(Date.parse(row.startUtc)+week).toISOString(),
   endUtc:new Date(Date.parse(row.endUtc)+week).toISOString(),
  }));
  replacement.common.startUtc=replacement.occurrences[0]!.startUtc;
  replacement.common.endUtc=replacement.occurrences[0]!.endUtc;
  expect(await f.sync.applyConfirmed(graphCtx,replacement)).toMatchObject({
   state:'mapping-review',missingProviderOccurrenceIds:expect.arrayContaining(['o1','before-1','before-2']),
  });
  for(const input of initial.filter(item=>affected.has(item.source.id))){
   expect(await f.source.current(graphCtx,input)).toBeNull();
   expect(await f.source.resolveDestination(graphCtx,input)).toBeNull();
   expect(await f.source.preview(graphCtx,input.source.id)).toMatchObject({total:0,staleOccurrenceIds:[input.source.id]});
  }
  await f.drain();
  expect(f.sent).toHaveLength(1);
  expect(affected.has(f.sent[0]!.source.id)).toBe(false);
 });
 it('business observation writes and readback share the schedule boundary with concurrent previews/current reads',async()=>{
  const f=await synchronizedFixture(),old=(await f.source.read(graphCtx,now))[0]!;
  await f.sync.applyConfirmed(graphCtx,f.provider('meeting-a','2026-11-01T19:00:00.000Z','Moved title','r2'));
  const paused=deferred(),release=deferred(),update=f.ds.updateQuery.bind(f.ds);
  f.ds.updateQuery=async query=>{if(query.toJSON().shape===SessionReminderSource.shape.id){paused.resolve();await release.promise;}return update(query);};
  const observing=f.source.read(graphCtx,now);await paused.promise;let completed=0;
  const readers=Promise.all([f.source.preview(graphCtx,old.source.id),f.source.current(graphCtx,old)]).then(values=>{completed++;return values;});
  await new Promise<void>(done=>setImmediate(done));const during=completed;release.resolve();const work=await observing,views=await readers;
  expect(during).toBe(0);expect(views[0]).toMatchObject({total:2});expect(views[1]).toBeNull();
  const after=await f.source.read(graphCtx,now);expect(after.map(deliveryKey)).toEqual(work.map(deliveryKey));
  expect(f.ds.all(SessionReminderSource)[0].previousStartUtc.toISOString()).toBe('2026-11-01T18:00:00.000Z');
 });
 it('one shared scope read prevents another meeting commit splitting the fixed query batch',async()=>{
  const f=await synchronizedFixture(true),paused=deferred(),release=deferred(),select=f.ds.selectQuery.bind(f.ds),update=vi.spyOn(f.ds,'updateQuery');let held=false;
  f.ds.selectQuery=async query=>{const value=query.toJSON();if(!held&&value.shape===Session.shape.id){held=true;paused.resolve();await release.promise;}return select(query);};
  const batch=f.reader.read(graphCtx);await paused.promise;
  const before=update.mock.calls.length,moving=f.sync.applyConfirmed(graphCtx,f.provider('meeting-b','2026-11-01T19:00:00.000Z','Moved B','r2'));
  await new Promise<void>(done=>setImmediate(done));const during=update.mock.calls.length;release.resolve();const complete=await batch;await moving;
  expect(during).toBe(before);expect(complete.snapshots).toHaveLength(2);expect(complete.snapshots.every(s=>s.occurrence.title==='Original'&&s.occurrence.startUtc==='2026-11-01T18:00:00.000Z')).toBe(true);
  const after=await f.reader.read(graphCtx);expect(after.snapshots.map(s=>s.occurrence.title).sort()).toEqual(['Moved B','Original']);
 });
});


it('preview of an unselected occurrence cannot count another meeting; selected Main occurrence remains read-only and eligible',async()=>{
  const f=graph(),before=structuredClone([...f.ds.rows]);
  expect(await f.source().preview(graphCtx,'foreign-occurrence')).toEqual({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]});
  expect((await f.source().preview(graphCtx,'occ-a')).total).toBe(3);
  expect([...f.ds.rows]).toEqual(before);expect(f.ds.queries.every(q=>!q.op)).toBe(true);
});
