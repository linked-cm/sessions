import {it,expect} from 'vitest';
import {fixture,ctx,connectionId} from './fixtures/main-dsl.js';
import {Session,SessionOccurrence,SessionSyncCheckpoint} from '../src/shapes/models.js';
import {MainSessionSyncService} from '../src/backend/main/sync.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
import {zoomSnapshot} from '../src/backend/providers/zoom/ZoomConnector.js';
import {ZoomApiError} from '../src/backend/providers/zoom/ZoomHttp.js';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
const series=(f:ReturnType<typeof fixture>)=>({connectionId,providerSessionId:f.raw.id});
async function schedule(f:ReturnType<typeof fixture>){return f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{
 const [sessions,occurrences,checkpoints]=await Promise.all([Session.selectAll().exec(f.binding.dataset),SessionOccurrence.selectAll().exec(f.binding.dataset),SessionSyncCheckpoint.selectAll().exec(f.binding.dataset)]);
 return {sessions,occurrences,checkpoints};
});}
it('schedule key joins actors in one admitted main scope and separates foreign scopes',()=>{
 expect(sessionSchedulePath(ctx)).toEqual(sessionSchedulePath({...ctx,actorId:'worker'}));
 for(const patch of [{organizationId:'other'},{applicationId:'other'},{environmentId:'other'}])expect(sessionSchedulePath({...ctx,...patch})).not.toEqual(sessionSchedulePath(ctx));
 expect(()=>sessionSchedulePath({...ctx,branchId:'draft'} as any)).toThrow();
});
it('batch readers wait for complete title/time/checkpoint projection; non-overlap reads remain coherent',async()=>{
 const f=fixture();await f.sync.reconcile(ctx,series(f));const before=await schedule(f);expect(before.sessions[0]!.title).toBe('Initial');
 f.raw.topic='New title';f.raw.occurrences[0].start_time='2026-12-01T04:00:00Z';
 const gate=deferred(),entered=deferred(),update=f.ds.updateQuery.bind(f.ds);let once=true;
 f.ds.updateQuery=async q=>{if(once&&q.toJSON().shape===Session.shape.id){once=false;entered.resolve();await gate.promise;}return update(q);};
 const syncing=f.sync.reconcile(ctx,series(f));await entered.promise;let started=false;
 const reading=f.coordinator.runSchedule([sessionSchedulePath({...ctx,actorId:'worker'})],async()=>{started=true;return {session:await Session.selectAll().one().exec(f.binding.dataset),occurrence:await SessionOccurrence.selectAll().one().exec(f.binding.dataset),checkpoint:await SessionSyncCheckpoint.selectAll().one().exec(f.binding.dataset)};});
 await Promise.resolve();expect(started).toBe(false);gate.resolve();await syncing;const after=await reading;
 expect(after.session!.title).toBe('New title');expect(after.occurrence!.startUtc.toISOString()).toBe('2026-12-01T04:00:00.000Z');expect(after.checkpoint!.state).toBe('synced');expect(after.checkpoint!.pendingSnapshot).toBe('');
});
it('provider wait holds no schedule boundary and publication can reenter schedule and same-series sync without deadlock',async()=>{
 const f=fixture(),gate=deferred(),entered=deferred();let once=true;
 f.provider.options.fetcher=async()=>{entered.resolve();await gate.promise;return Response.json(f.raw);};
 const syncing=f.sync.reconcile(ctx,series(f));await entered.promise;expect((await schedule(f)).sessions).toHaveLength(0);gate.resolve();await syncing;
 const snapshot=zoomSnapshot(series(f),f.raw);let events=0,sync!:MainSessionSyncService;
 sync=new MainSessionSyncService(f.binding,f.provider,f.coordinator,{auditMs:60000,publisher:{publish:async()=>{
  events++;await schedule(f);if(once){once=false;await sync.applyConfirmed(ctx,snapshot);}
 }}});
 await sync.applyConfirmed(ctx,snapshot);expect(events).toBe(2);
});
it('ordinary provider outage preserves coherent last-known with empty pending snapshot and serializes health writes',async()=>{
 const f=fixture();await f.sync.reconcile(ctx,series(f));const before=await schedule(f),gate=deferred(),entered=deferred(),update=f.ds.updateQuery.bind(f.ds);let once=true;
 f.provider.read=async()=>{throw new ZoomApiError(503,'offline');};
 f.ds.updateQuery=async q=>{if(once&&q.toJSON().shape===SessionSyncCheckpoint.shape.id){once=false;entered.resolve();await gate.promise;}return update(q);};
 const syncing=f.sync.reconcile(ctx,series(f));const handled=syncing.catch(error=>error);await entered.promise;let read=false;
 const reading=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{read=true;return SessionSyncCheckpoint.selectAll().one().exec(f.binding.dataset);});
 await Promise.resolve();expect(read).toBe(false);gate.resolve();expect(await handled).toBeInstanceOf(ZoomApiError);expect((await reading)!.state).toBe('retry-needed');
 const after=await schedule(f);expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(after.sessions).toEqual(before.sessions);expect(after.occurrences).toEqual(before.occurrences);
});
it('failed projection retains nonempty existing pending snapshot across outage until complete repair; no healthy/event claim',async()=>{
 const f=fixture();await f.sync.reconcile(ctx,series(f));f.events.length=0;const read=f.provider.read.bind(f.provider),update=f.ds.updateQuery.bind(f.ds);let fail=true;
 f.raw.topic='New title';f.raw.occurrences[0].start_time='2026-12-01T05:00:00Z';
 f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('partial');return update(q);};
 await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('partial');const partial=await schedule(f),pending=partial.checkpoints[0]!.pendingSnapshot;
 expect(partial.checkpoints[0]!.state).toBe('retry-needed');expect(JSON.parse(pending).common.title).toBe('New title');expect(partial.sessions[0]!.title).toBe('Initial');expect(partial.occurrences[0]!.startUtc.toISOString()).toBe('2026-12-01T05:00:00.000Z');expect(f.events).toHaveLength(0);
 f.provider.read=async()=>{throw Error('outage');};await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('outage');expect((await schedule(f)).checkpoints[0]!.pendingSnapshot).toBe(pending);
 fail=false;f.provider.read=read;await f.sync.reconcile(ctx,series(f));const repaired=await schedule(f);expect(repaired.checkpoints[0]!.state).toBe('synced');expect(repaired.checkpoints[0]!.pendingSnapshot).toBe('');expect(repaired.sessions[0]!.title).toBe('New title');
});
it('occurrence cancellation is protected and a failed write retains the existing acknowledged snapshot shape for repair',async()=>{
 const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));f.events.length=0;
 const snapshot={...zoomSnapshot({...series(f),providerOccurrenceId:'o1'},f.raw),cancelled:true,revision:'cancelled:known'},update=f.ds.updateQuery.bind(f.ds);let fail=true;
 f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('cancel gap');return update(q);};
 await expect(f.sync.applyCancellation(ctx,snapshot.ref,'occurrence',snapshot)).rejects.toThrow('cancel gap');const partial=await schedule(f),pending=JSON.parse(partial.checkpoints[0]!.pendingSnapshot);
 expect(partial.checkpoints[0]!.state).toBe('retry-needed');expect(pending.cancelled).toBe(true);expect(pending.ref.providerOccurrenceId).toBe('o1');expect(pending.occurrences).toHaveLength(2);expect(f.events).toHaveLength(0);
 fail=false;const calls=f.calls.length;await f.sync.applyCancellation(ctx,pending.ref,'occurrence',pending);const repaired=await schedule(f);
 expect(repaired.checkpoints[0]!.pendingSnapshot).toBe('');expect(repaired.checkpoints[0]!.state).toBe('retry-needed');expect(repaired.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');expect(repaired.occurrences.find(o=>o.providerOccurrenceId==='peer')!.state).toBe('scheduled');expect(f.calls).toHaveLength(calls);
});
it('mapping correction uses the shared boundary and releases it before provider reconciliation',async()=>{
 const f=fixture();await f.sync.reconcile(ctx,series(f));const id=f.ds.all(SessionOccurrence)[0].id;f.raw.occurrences[0].occurrence_id='new';f.raw.topic='Later';
 const proposal=await f.sync.reconcile(ctx,series(f));expect(proposal.state).toBe('mapping-review');expect((await schedule(f)).sessions[0]!.title).toBe('Initial');
 const checkpoint=f.ds.all(SessionSyncCheckpoint)[0],pending=JSON.parse(checkpoint.pendingSnapshot),gate=deferred(),entered=deferred(),providerGate=deferred(),providerEntered=deferred(),update=f.ds.updateQuery.bind(f.ds);let once=true;
 f.ds.updateQuery=async q=>{const json=q.toJSON();const result=await update(q);if(once&&json.shape===SessionOccurrence.shape.id&&json.data.providerOccurrenceId==='new'){once=false;entered.resolve();await gate.promise;}return result;};
 f.provider.options.fetcher=async()=>{providerEntered.resolve();await providerGate.promise;return Response.json(f.raw);};
 const mapping=f.sync.resolveOccurrenceMapping(ctx,id,'new',pending.revision);await entered.promise;let read=false;
 const reading=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{read=true;return SessionOccurrence.selectAll().one().exec(f.binding.dataset);});await Promise.resolve();expect(read).toBe(false);gate.resolve();expect((await reading)!.providerOccurrenceId).toBe('new');await providerEntered.promise;
 expect((await schedule(f)).sessions[0]!.title).toBe('Initial');providerGate.resolve();expect((await mapping).state).toBe('synced');expect((await schedule(f)).sessions[0]!.title).toBe('Later');
});
it('partial accepted projection completes before a new mapping proposal; failed repair retains original pending state',async()=>{
 for(const repairFails of [false,true]){
  const f=fixture();await f.sync.reconcile(ctx,series(f));f.raw.topic='Accepted';f.raw.occurrences[0].start_time='2026-12-01T06:00:00Z';
  const update=f.ds.updateQuery.bind(f.ds);let fail=true;f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('projection gap');return update(q);};
  await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('projection gap');const original=f.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot;f.events.length=0;
  f.raw.topic='New proposal';f.raw.occurrences[0].occurrence_id='replacement';f.raw.occurrences[0].start_time='2026-12-01T07:00:00Z';fail=repairFails;
  const calls=f.calls.length,run=f.sync.reconcile(ctx,series(f));
  if(repairFails){await expect(run).rejects.toThrow('projection gap');const state=await schedule(f);expect(state.checkpoints[0]!.state).toBe('retry-needed');expect(state.checkpoints[0]!.pendingSnapshot).toBe(original);expect(f.events).toHaveLength(0);}
  else{expect((await run).state).toBe('mapping-review');const state=await schedule(f);expect(state.sessions[0]!.title).toBe('Accepted');expect(state.occurrences[0]!.startUtc.toISOString()).toBe('2026-12-01T06:00:00.000Z');expect(state.checkpoints[0]!.state).toBe('mapping-review');expect(JSON.parse(state.checkpoints[0]!.pendingSnapshot).common.title).toBe('New proposal');expect(f.events).toHaveLength(1);expect(f.events[0].event.revision).toBeUndefined();}
  expect(f.calls.slice(calls).every(call=>call.method==='GET')).toBe(true);
 }
});
it('coherent mapping proposal survives provider outage without being mistaken for accepted partial projection',async()=>{
 const f=fixture();await f.sync.reconcile(ctx,series(f));f.raw.occurrences[0].occurrence_id='proposal';f.raw.topic='Proposed';expect((await f.sync.reconcile(ctx,series(f))).state).toBe('mapping-review');const before=await schedule(f),read=f.provider.read.bind(f.provider);
 f.provider.read=async()=>{throw Error('offline');};await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('offline');const outage=await schedule(f);
 expect(outage.checkpoints[0]!.state).toBe('mapping-review');expect(outage.checkpoints[0]!.pendingSnapshot).toBe(before.checkpoints[0]!.pendingSnapshot);expect(outage.sessions[0]!.title).toBe('Initial');expect(outage.occurrences[0]!.providerOccurrenceId).toBe('o1');
 f.provider.read=read;expect((await f.sync.reconcile(ctx,series(f))).state).toBe('mapping-review');expect((await schedule(f)).occurrences[0]!.providerOccurrenceId).toBe('o1');
});
it('foreign or malformed incomplete pending snapshots refuse before schedule changes or healthy relabelling',async()=>{
 for(const mutation of [(p:any)=>{p.ref.connectionId='foreign';},(p:any)=>{p.ref.providerSessionId='foreign';},(p:any)=>{p.common.startUtc='invalid';},(p:any)=>{p.occurrences='invalid';}]){
  const f=fixture();await f.sync.reconcile(ctx,series(f));const pending=zoomSnapshot(series(f),f.raw);mutation(pending);
  await SessionSyncCheckpoint.update({state:'retry-needed',pendingSnapshot:JSON.stringify(pending)}).where(p=>p.equals({id:f.ds.all(SessionSyncCheckpoint)[0].id})).exec(f.binding.dataset);const before=await schedule(f);f.events.length=0;
  await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow();const after=await schedule(f);expect(after.sessions).toEqual(before.sessions);expect(after.occurrences).toEqual(before.occurrences);expect(after.checkpoints[0]!.state).toBe('retry-needed');expect(after.checkpoints[0]!.pendingSnapshot).toBe(before.checkpoints[0]!.pendingSnapshot);expect(f.events).toHaveLength(0);
 }
});
it('quiescent syncing projection transitions to existing retry-needed before repair; failed transition changes no schedule facts',async()=>{
 for(const transitionFails of [false,true]){
  const f=fixture();await f.sync.reconcile(ctx,series(f));const pending=zoomSnapshot(series(f),f.raw);pending.common.title='Previously accepted';
  await SessionSyncCheckpoint.update({state:'syncing',pendingSnapshot:JSON.stringify(pending)}).where(p=>p.equals({id:f.ds.all(SessionSyncCheckpoint)[0].id})).exec(f.binding.dataset);
  const before=await schedule(f),update=f.ds.updateQuery.bind(f.ds);f.events.length=0;f.raw.topic='Current truth';
  f.ds.updateQuery=async q=>{const json=q.toJSON();if(transitionFails&&json.shape===SessionSyncCheckpoint.shape.id&&json.data.state==='retry-needed')throw Error('transition failed');return update(q);};
  const run=f.sync.reconcile(ctx,series(f));
  if(transitionFails){await expect(run).rejects.toThrow('transition failed');const after=await schedule(f);expect(after.sessions).toEqual(before.sessions);expect(after.occurrences).toEqual(before.occurrences);expect(after.checkpoints[0]!.state).toBe('syncing');expect(after.checkpoints[0]!.pendingSnapshot).toBe(before.checkpoints[0]!.pendingSnapshot);expect(f.events).toHaveLength(0);}
  else{expect((await run).state).toBe('synced');const after=await schedule(f);expect(after.sessions[0]!.title).toBe('Current truth');expect(after.checkpoints[0]!.state).toBe('synced');expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(f.events).toHaveLength(1);}
  expect(f.calls.every(call=>call.method==='GET')).toBe(true);
 }
});
it('actual occurrence-cancel command repairs an earlier partial series projection before clearing pending, with one DELETE',async()=>{
 for(const partial of [false,true]){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));
  f.raw.topic='Moved title';f.raw.occurrences[1].start_time='2026-12-02T09:00:00Z';const update=f.ds.updateQuery.bind(f.ds);let fail=partial;
  f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('title gap');return update(q);};
  if(partial)await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('title gap');else await f.sync.reconcile(ctx,series(f));fail=false;
  expect((await f.commands.execute(ctx,'cancel-after-partial',{kind:'cancel',scope:'occurrence',ref:{...series(f),providerOccurrenceId:'o1'}})).state).toBe('confirmed');const after=await schedule(f);
  expect(after.sessions[0]!.title).toBe('Moved title');expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');const peer=after.occurrences.find(o=>o.providerOccurrenceId==='peer')!;expect(peer.state).toBe('scheduled');expect(peer.startUtc.toISOString()).toBe('2026-12-02T09:00:00.000Z');expect(f.calls.filter(c=>c.method==='DELETE')).toHaveLength(1);
 }
});
it('occurrence cancellation refuses malformed prior evidence or failed prior repair without overwriting it or repeating DELETE',async()=>{
 for(const failure of ['repair','foreign'] as const){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));f.raw.topic='Accepted';f.raw.occurrences[1].start_time='2026-12-02T08:00:00Z';const update=f.ds.updateQuery.bind(f.ds);let fail=true;
  f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('prior repair failed');return update(q);};await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('prior repair failed');
  if(failure==='foreign'){const value=JSON.parse(f.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot);value.ref.providerSessionId='foreign';await SessionSyncCheckpoint.update({pendingSnapshot:JSON.stringify(value)}).where(p=>p.equals({id:f.ds.all(SessionSyncCheckpoint)[0].id})).exec(f.binding.dataset);fail=false;}
  const original=f.ds.all(SessionSyncCheckpoint)[0].pendingSnapshot;f.events.length=0;const command={kind:'cancel' as const,scope:'occurrence' as const,ref:{...series(f),providerOccurrenceId:'o1'}};
  expect((await f.commands.execute(ctx,'cancel-needs-repair',command)).state).toBe('uncertain');let after=await schedule(f);expect(after.checkpoints[0]!.state).toBe('retry-needed');expect(after.checkpoints[0]!.pendingSnapshot).toBe(original);expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('scheduled');expect(f.events.every(change=>change.event.id.includes('session-command-result'))).toBe(true);expect(f.calls.filter(c=>c.method==='DELETE')).toHaveLength(1);
  if(failure==='repair'){fail=false;expect((await f.commands.execute(ctx,'cancel-needs-repair',command)).state).toBe('confirmed');after=await schedule(f);expect(after.sessions[0]!.title).toBe('Accepted');expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');expect(f.calls.filter(c=>c.method==='DELETE')).toHaveLength(1);}
 }
});
it('an older prepared occurrence-cancel snapshot does not replace newer complete title/time or cancel surviving peers',async()=>{
 const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));const older={...zoomSnapshot({...series(f),providerOccurrenceId:'o1'},f.raw),cancelled:true,revision:'acknowledged-old'};
 f.raw.topic='Newer complete';f.raw.occurrences[1].start_time='2026-12-02T11:00:00Z';await f.sync.reconcile(ctx,series(f));const calls=f.calls.length;await f.sync.applyCancellation(ctx,older.ref,'occurrence',older);const after=await schedule(f);
 expect(after.sessions[0]!.title).toBe('Newer complete');const peer=after.occurrences.find(o=>o.providerOccurrenceId==='peer')!;expect(peer.startUtc.toISOString()).toBe('2026-12-02T11:00:00.000Z');expect(peer.state).toBe('scheduled');expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(f.calls).toHaveLength(calls);
});
it('shared pending parser validates exact binding and preserves whole-series, target-only and per-occurrence cancellation facts',async()=>{
 const {parseAcceptedPendingSnapshot}=await import('../src/backend/main/pendingSnapshot.js');const f=fixture(),base=zoomSnapshot(series(f),f.raw);
 for(const input of [{...base,cancelled:true},{...base,cancelled:true,ref:{...base.ref,providerOccurrenceId:'o1'}},{...base,occurrences:[{...base.occurrences[0]!,cancelled:true}]}])expect(parseAcceptedPendingSnapshot(JSON.stringify(input),series(f))).toEqual(input);
 expect(()=>parseAcceptedPendingSnapshot(JSON.stringify(base),{...series(f),providerSessionId:'foreign'})).toThrow();
 expect(()=>parseAcceptedPendingSnapshot(JSON.stringify({...base,ref:{...base.ref,providerOccurrenceId:'o1'}}),series(f))).toThrow();
 expect(()=>parseAcceptedPendingSnapshot('{broken',series(f))).toThrow();
});
it('full-series cancellation after accepted partial write repairs all facts and cancels both targets with only its acknowledged DELETE',async()=>{
 const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));f.raw.topic='Moved series';f.raw.occurrences[1].start_time='2026-12-02T12:00:00Z';const update=f.ds.updateQuery.bind(f.ds);let fail=true;
 f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('series gap');return update(q);};await expect(f.sync.reconcile(ctx,series(f))).rejects.toThrow('series gap');fail=false;
 expect((await f.commands.execute(ctx,'cancel-series',{kind:'cancel',scope:'series',ref:series(f)})).state).toBe('confirmed');const after=await schedule(f);expect(after.sessions[0]!.title).toBe('Moved series');expect(after.occurrences.every(o=>o.state==='cancelled')).toBe(true);expect(after.occurrences.find(o=>o.providerOccurrenceId==='peer')!.startUtc.toISOString()).toBe('2026-12-02T12:00:00.000Z');expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(f.calls.filter(c=>c.method==='DELETE')).toHaveLength(1);
});
it('cancellation target and optional scope evidence agree exactly before any graph/checkpoint mutation',async()=>{
 for(const mode of ['matching-occurrence','matching-series','other-occurrence','omitted-occurrence','occurrence-for-series','series-selected-occurrence'] as const){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));
  const occurrenceRef={...series(f),providerOccurrenceId:'o1'},evidence={...zoomSnapshot(mode==='matching-series'||mode==='series-selected-occurrence'?series(f):occurrenceRef,f.raw),cancelled:true};
  if(mode==='other-occurrence')evidence.ref.providerOccurrenceId='peer';if(mode==='omitted-occurrence')delete evidence.ref.providerOccurrenceId;
  const scope=mode==='matching-series'||mode==='occurrence-for-series'||mode==='series-selected-occurrence'?'series':'occurrence',reference=mode==='matching-series'||mode==='occurrence-for-series'?series(f):occurrenceRef;
  const before=await schedule(f),queryCount=f.ds.queries.length;f.events.length=0;const run=f.sync.applyCancellation(ctx,reference,scope,evidence);
  if(mode.startsWith('matching')){await run;const after=await schedule(f);expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');expect(after.occurrences.find(o=>o.providerOccurrenceId==='peer')!.state).toBe(scope==='series'?'cancelled':'scheduled');}
  else{await expect(run).rejects.toThrow('target and scope');expect(f.ds.queries.slice(queryCount).filter(query=>query.data!==undefined)).toHaveLength(0);expect(await schedule(f)).toEqual(before);expect(f.events).toHaveLength(0);}
 }
});
it('interrupted matching cancellation replays only its own target; mismatched/omitted evidence never enters pending state or touches peer',async()=>{
 for(const mode of ['matching','other','omitted'] as const){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));
  const reference={...series(f),providerOccurrenceId:'o1'},evidence={...zoomSnapshot(reference,f.raw),cancelled:true};if(mode==='other')evidence.ref.providerOccurrenceId='peer';if(mode==='omitted')delete evidence.ref.providerOccurrenceId;
  const before=await schedule(f),update=f.ds.updateQuery.bind(f.ds);let fail=true;f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('after occurrence');return update(q);};
  await expect(f.sync.applyCancellation(ctx,reference,'occurrence',evidence)).rejects.toThrow();fail=false;
  if(mode==='matching'){await f.sync.applyCancellation(ctx,reference,'occurrence',evidence);expect((await schedule(f)).occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');}
  else{await expect(f.sync.applyCancellation(ctx,reference,'occurrence',evidence)).rejects.toThrow('target and scope');expect(await schedule(f)).toEqual(before);}
  expect((await schedule(f)).occurrences.find(o=>o.providerOccurrenceId==='peer')!.state).toBe('scheduled');
 }
});
it('selected-occurrence series command projects normalized evidence fresh and after reconstruction, retaining attribution and one DELETE',async()=>{
 const {MainZoomCommandService}=await import('../src/backend/main/commands.js');const {SessionCommandResult}=await import('../src/shapes/models.js');
 for(const restart of [false,true]){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));const update=f.ds.updateQuery.bind(f.ds);let fail=restart;
  f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===Session.shape.id)throw Error('projection after DELETE');return update(q);};
  const command={kind:'cancel' as const,scope:'series' as const,ref:{...series(f),providerOccurrenceId:'o1'}},result=await f.commands.execute(ctx,'selected-series',command);
  if(restart){expect(result.state).toBe('uncertain');fail=false;const reconstructed=new MainZoomCommandService(f.binding,f.provider,new MainSessionSyncService(f.binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher}),f.commands.codec,f.coordinator,{publisher:f.publisher});expect((await reconstructed.execute(ctx,'selected-series',command)).state).toBe('confirmed');}
  else expect(result.state).toBe('confirmed');
  const after=await schedule(f);expect(after.occurrences.every(o=>o.state==='cancelled')).toBe(true);expect(after.checkpoints[0]!.pendingSnapshot).toBe('');const deletes=f.calls.filter(call=>call.method==='DELETE');expect(deletes).toHaveLength(1);expect(new URL(deletes[0].url).searchParams.has('occurrence_id')).toBe(false);
  const row=f.ds.all(SessionCommandResult)[0],envelope=f.commands.codec.open<any>(row.encryptedResult,row.id+'|'+row.actorId);expect(envelope.command.ref.providerOccurrenceId).toBe('o1');expect(envelope.command.scope).toBe('series');expect(envelope.status.actorId).toBe(ctx.actorId);expect(envelope.status.operationId).toBe('selected-series');
 }
});
it('mismatched snapshot after a real acknowledged DELETE stays locally uncertain and never claims no remote side effect or repeats DELETE',async()=>{
 const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));const cancel=f.provider.cancel.bind(f.provider);
 f.provider.cancel=async(...args)=>{const result=await cancel(...args);if(result.state==='confirmed')result.value.ref.providerOccurrenceId='peer';return result;};
 const command={kind:'cancel' as const,scope:'occurrence' as const,ref:{...series(f),providerOccurrenceId:'o1'}};
 expect(await f.commands.execute(ctx,'bad-ack',command)).toMatchObject({state:'uncertain',reason:'persistence-unconfirmed'});expect(await f.commands.execute(ctx,'bad-ack',command)).toMatchObject({state:'uncertain',reason:'persistence-unconfirmed'});const after=await schedule(f);expect(after.occurrences.every(o=>o.state==='scheduled')).toBe(true);expect(after.checkpoints[0]!.pendingSnapshot).toBe('');expect(f.calls.filter(call=>call.method==='DELETE')).toHaveLength(1);
});
it('submitted cancellation refs and evidence cannot be retargeted during admission or the shared schedule queue',async()=>{
 for(const waitAt of ['admission','schedule'] as const){
  const f=fixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,series(f));
  const reference={...series(f),providerOccurrenceId:'o1'},value={...zoomSnapshot(reference,f.raw),cancelled:true},entered=deferred(),resume=deferred();let hold:Promise<void>|undefined;
  let binding=f.binding;
  if(waitAt==='admission'){let first=true;binding={...f.binding,authorize:async(c:any,mode:any)=>{await f.binding.authorize(c,mode);if(first){first=false;entered.resolve();await resume.promise;}}};}
  else{const running=f.coordinator.runSchedule.bind(f.coordinator);hold=running([sessionSchedulePath(ctx)],async()=>resume.promise);f.coordinator.runSchedule=(paths,fn)=>{entered.resolve();return running(paths,fn);};}
  const sync=new MainSessionSyncService(binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher}),run=sync.applyCancellation(ctx,reference,'occurrence',value);await entered.promise;
  reference.providerOccurrenceId='peer';value.ref.providerOccurrenceId='peer';value.common.title='Changed after submit';resume.resolve();if(hold)await hold;await run;const after=await schedule(f);
  expect(after.occurrences.find(o=>o.providerOccurrenceId==='o1')!.state).toBe('cancelled');expect(after.occurrences.find(o=>o.providerOccurrenceId==='peer')!.state).toBe('scheduled');expect(after.sessions[0]!.title).toBe('Initial');
 }
});
it('submitted reconcile ref is fixed before admission or series-queue waits; provider receives only the submitted target',async()=>{
 for(const waitAt of ['admission','series'] as const){
  const f=fixture(),reference=series(f),entered=deferred(),resume=deferred();let hold:Promise<void>|undefined,binding=f.binding;
  if(waitAt==='admission'){let first=true;binding={...f.binding,authorize:async(c:any,mode:any)=>{await f.binding.authorize(c,mode);if(first){first=false;entered.resolve();await resume.promise;}}};}
  else{const key=f.sync.key(ctx,'sync',JSON.stringify([reference.connectionId,reference.providerSessionId])),running=f.coordinator.run.bind(f.coordinator);hold=running(key,async()=>resume.promise);f.coordinator.run=(keyInput,fn)=>{if(keyInput===key)entered.resolve();return running(keyInput,fn);};}
  const sync=new MainSessionSyncService(binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher}),run=sync.reconcile(ctx,reference);await entered.promise;reference.providerSessionId='changed';reference.connectionId='changed';resume.resolve();if(hold)await hold;await run;
  expect(f.calls).toHaveLength(1);expect(new URL(f.calls[0].url).pathname).toContain(f.raw.id);expect((await schedule(f)).sessions[0]!.providerSessionId).toBe(f.raw.id);
 }
});
it('confirmed projection keeps submitted nested title/time and ref through admission and schedule waits',async()=>{
 for(const waitAt of ['admission','schedule'] as const){
  const f=fixture(),value=zoomSnapshot(series(f),f.raw),entered=deferred(),resume=deferred();let hold:Promise<void>|undefined,binding=f.binding;
  if(waitAt==='admission'){let first=true;binding={...f.binding,authorize:async(c:any,mode:any)=>{await f.binding.authorize(c,mode);if(first){first=false;entered.resolve();await resume.promise;}}};}
  else{const running=f.coordinator.runSchedule.bind(f.coordinator);hold=running([sessionSchedulePath(ctx)],async()=>resume.promise);f.coordinator.runSchedule=(paths,fn)=>{entered.resolve();return running(paths,fn);};}
  const sync=new MainSessionSyncService(binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher}),run=sync.applyConfirmed(ctx,value);await entered.promise;
  value.ref.providerSessionId='changed';value.common.title='Mutated';value.occurrences[0]!.startUtc='2030-01-01T00:00:00Z';resume.resolve();if(hold)await hold;await run;const after=await schedule(f);
  expect(after.sessions[0]!.providerSessionId).toBe(f.raw.id);expect(after.sessions[0]!.title).toBe('Initial');expect(after.occurrences[0]!.startUtc.toISOString()).toBe('2026-12-01T01:00:00.000Z');expect(f.calls).toHaveLength(0);
 }
});
it('sync submission rejects getter/thenable/proxy data and nonprimitive mapping decisions without evaluating caller code or effects',async()=>{
 let invoked=0;
 for(const kind of ['getter-ref','thenable-snapshot','proxy-ref','mapping'] as const){
  const f=fixture();let admission=0;const binding={...f.binding,authorize:async()=>{admission++;}},sync=new MainSessionSyncService(binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher});
  if(kind==='getter-ref'){const reference:any={connectionId,get providerSessionId(){invoked++;return f.raw.id;}};await expect(sync.reconcile(ctx,reference)).rejects.toThrow();}
  if(kind==='thenable-snapshot'){const value:any=zoomSnapshot(series(f),f.raw);value.then=()=>{invoked++;};await expect(sync.applyConfirmed(ctx,value)).rejects.toThrow();}
  if(kind==='proxy-ref'){const reference=new Proxy(series(f),{get(){invoked++;throw Error('must not evaluate');}});await expect(sync.applyCancellation(ctx,reference,'series',{...zoomSnapshot(series(f),f.raw),cancelled:true})).rejects.toThrow();}
  if(kind==='mapping'){const decision:any={toString(){invoked++;return 'occurrence';}};await expect(sync.resolveOccurrenceMapping(ctx,decision,'new','revision')).rejects.toThrow();}
  expect(admission).toBe(0);expect(f.ds.queries).toHaveLength(0);expect(f.calls).toHaveLength(0);expect(f.events).toHaveLength(0);
 }
 expect(invoked).toBe(0);
});
it('submitted snapshot field validation refuses malformed plain evidence before admission, keeping exact target checks separate',async()=>{
 for(const change of [(v:any)=>{v.cancelled='true';},(v:any)=>{v.common.startUtc='bad';},(v:any)=>{v.common.timezone='Not/Timezone';},(v:any)=>{v.occurrences.push({...v.occurrences[0]});},(v:any)=>{v.settings=[];}]){
  const f=fixture();let admits=0;const binding={...f.binding,authorize:async()=>{admits++;}},sync=new MainSessionSyncService(binding,f.provider,f.coordinator,{auditMs:60000,publisher:f.publisher}),value=zoomSnapshot(series(f),f.raw);change(value);
  await expect(sync.applyConfirmed(ctx,value)).rejects.toThrow();expect(admits).toBe(0);expect(f.ds.queries).toHaveLength(0);expect(f.calls).toHaveLength(0);
 }
});
