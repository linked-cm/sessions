import {afterEach,describe,expect,it,vi} from 'vitest';
import {getShapeGraphs,graphRoutingFor} from '@_linked/core/utils/graphRouting';
import {SessionConnection,Session,SessionOccurrence,SessionRegistration,SessionSyncCheckpoint,SessionReminderPolicy} from '../src/shapes/models.js';
import {NotificationDestination} from '@linked.cm/notifications/models';
import {createSessionRuntime} from '../src/backend/host/composition.js';
import {SessionHostAccessError} from '../src/backend/host/types.js';
import {createMainZoomServices} from '../src/backend/main/composition.js';
import {MainSessionStore,sessionSchedulePath} from '../src/backend/main/context.js';
import type {ReminderPolicyWrite} from '../src/backend/main/reminderPolicies.js';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {snapshot,now} from './reminder-fixture.js';
import {connectionId} from './fixtures/main-dsl.js';
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
function seedReminder(f:ReturnType<typeof hostFixture>){const s=snapshot();
  const seed=(shape:unknown,row:object)=>f.ds.seed(shape,{...ctx,...row});
  seed(Session,{id:'series-a',connection:{id:connectionId},providerSessionId:'meeting',title:s.occurrence.title});
  seed(SessionOccurrence,{id:'occ-a',session:{id:'series-a'},providerOccurrenceId:'provider-occ',startUtc:new Date(s.occurrence.startUtc),endUtc:new Date(s.occurrence.endUtc),timezone:s.occurrence.timezone,revision:'r1',state:'scheduled'});
  seed(SessionRegistration,{...s.registrations[0],session:{id:'series-a'}});seed(SessionSyncCheckpoint,{id:'checkpoint',session:{id:'series-a'},state:'synced'});
  seed(SessionReminderPolicy,{id:new MainSessionStore(f.binding).seriesReminderPolicyId(ctx,'series-a'),connection:{id:connectionId},session:{id:'series-a'},...s.policy,channels:['email'],reminderTemplateKey:'session.reminder',reminderTemplateVersion:'1',changeTemplateKey:'session.changed',changeTemplateVersion:'1'});
  const destination=s.destinations.find(value=>value.channel==='email')!;seed(NotificationDestination,{...destination,applicationId:ctx.applicationId,privateDestinationReference:destination.privateReference});
}
describe('supported same-instance host composition (unit ports)',()=>{
  it('default-off construction and missing setup have zero I/O, secrets, auth or timers; authorized reads remain available',async()=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make();
    expect(f.ds.queries).toHaveLength(0);expect(f.authorize).not.toHaveBeenCalled();expect(f.current).not.toHaveBeenCalled();expect(f.fetcher).not.toHaveBeenCalled();expect(f.readKey).not.toHaveBeenCalled();expect(f.secret).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
    await runtime.start();expect(runtime.components.services.tasks.started).toBe(false);expect(runtime.components.worker.running).toBe(false);expect(vi.getTimerCount()).toBe(0);
    expect(createSessionRuntime({...f.options,binding:undefined} as never)).toEqual({status:'setup-required'});
    const result=await runtime.runNative(ctx,c=>c.services.organizer.overview(ctx));expect(result.connections).toHaveLength(1);expect(result.worker.enabled).toBe(false);
    const reads=f.ds.queries.length;await expect(runtime.runNative({...ctx,actorId:'forged'},c=>c.services.organizer.overview({...ctx,actorId:'forged'}))).rejects.toThrow();expect(f.ds.queries).toHaveLength(reads);
    await runtime.stop();expect(vi.getTimerCount()).toBe(0);
  });
  it('all graph stores share one forwarding object and coordinator with unchanged physical graph routes and real current DSL',async()=>{
    const f=hostFixture(),runtime=f.make(),c=runtime.components,ds=c.binding.dataset;
    expect(ds).not.toBe(f.raw);for(const store of [c.history,c.receipts,c.reader,c.services.grants,c.services.organizer,c.services.reminderPolicies,c.channels])expect(store.binding.dataset).toBe(ds);
    expect(c.services.reminderPolicies.coordinator).toBe(c.services.coordinator);
    expect((c.reader as unknown as {options:{coordinator:unknown}}).options.coordinator).toBe(c.services.coordinator);
    expect((c.source as unknown as {options:{history:unknown;coordinator:unknown}}).options).toMatchObject({history:c.history,coordinator:c.services.coordinator});
    expect((c.dispatcher as unknown as {options:{history:unknown}}).options.history).toBe(c.history);
    expect((c.ledger as unknown as {options:{history:unknown;receipts:unknown}}).options).toMatchObject({history:c.history,receipts:c.receipts});
    expect(ds.dataRoot!()).toBe(f.raw.dataRoot());expect(getShapeGraphs(ds)).toEqual(getShapeGraphs(f.raw));
    expect(graphRoutingFor(ds)!.graphForShape(SessionConnection.shape.id)).toBe('https://test.example/data/graph/sessions');
    expect(graphRoutingFor(ds)!.readGraphsForShape(SessionConnection.shape.id)).toEqual(graphRoutingFor(f.raw)!.readGraphsForShape(SessionConnection.shape.id));
    const direct=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId})).exec(f.raw as never);
    const wrapped=await runtime.runNative(ctx,()=>SessionConnection.selectAll().where(p=>p.equals({id:connectionId})).exec(ds));
    expect(wrapped).toEqual(direct);expect(f.ds.queries.at(-1)).toEqual(f.ds.queries.at(-2));
    await expect(SessionConnection.selectAll().exec(ds)).rejects.toThrow();await runtime.stop();
  });
  it('same sending dispatcher supplies actual preview history eligibility and delivery uses the canonical stores',async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date(now));const f=hostFixture(),s=snapshot();
    f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};
    const send=vi.fn(async()=>{});f.options.channels.adapters=[{kind:'linked-email',options:{providerAccountId:'email-fixture',sender:{address:'from@example.test',name:'Fixture'},sendEmail:send}}];
    f.options.channels.templates=[{key:'session.reminder',version:'1',locales:{en:{title:'Reminder',text:'Join',subject:'Reminder',html:'Join',requiredVariables:[]}}}];
    f.options.reminders={staleData:()=> 'last-known'};
    seedReminder(f);
    const runtime=f.make(),history=vi.spyOn(runtime.components.dispatcher,'checkHistoryEligibility');
    expect((await runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:'occ-a'}))).total).toBe(1);expect(history).toHaveBeenCalledOnce();expect(send).not.toHaveBeenCalled();
    await runtime.start();const worker={...ctx,actorId:'worker'};await runtime.runNative(worker,c=>c.worker.reconcileNow());
    expect(send).toHaveBeenCalledOnce();expect((await runtime.runNative(ctx,c=>c.services.organizer.preview(ctx,{occurrenceId:'occ-a'}))).total).toBe(0);
    await runtime.stop();expect(vi.getTimerCount()).toBe(0);
  });
  it('idempotent starts and stop drain block replacement while a physical read remains unresolved',async()=>{
    vi.useFakeTimers();const f=hostFixture();f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make();await Promise.all([runtime.start(),runtime.start()]);expect(runtime.components.worker.running).toBe(true);expect(runtime.components.services.tasks.started).toBe(true);expect(vi.getTimerCount()).toBe(2);
    const entered=deferred<void>(),held=deferred<void>(),read=f.raw.selectQuery.bind(f.raw);let once=true;
    vi.spyOn(f.raw,'selectQuery').mockImplementation(async query=>{if(once){once=false;entered.resolve();await held.promise;}return read(query);});
    const call=runtime.runNative(ctx,c=>c.services.organizer.overview(ctx));const rejected=expect(call).rejects.toThrow();await entered.promise;
    let drained=false;const stop=runtime.stop().then(()=>{drained=true;});await Promise.resolve();expect(drained).toBe(false);
    const replacement=f.make();await expect(replacement.runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();
    held.resolve();await rejected;await stop;await runtime.stop();expect(vi.getTimerCount()).toBe(0);
    expect((await replacement.runNative(ctx,c=>c.services.organizer.overview(ctx))).connections).toHaveLength(1);await replacement.stop();
  });
  it('partial-start failure stops both loops and failed stop retains lifecycle ownership',async()=>{
    vi.useFakeTimers();const f=hostFixture();f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make(),stopTasks=vi.spyOn(runtime.components.services.tasks,'stop'),stopWorker=vi.spyOn(runtime.components.worker,'stop');
    vi.spyOn(runtime.components.worker,'start').mockRejectedValue(Error('start failed'));
    await expect(runtime.start()).rejects.toThrow('start failed');expect(stopTasks).toHaveBeenCalledOnce();expect(stopWorker).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
    const replacement=f.make();await expect(replacement.start()).rejects.toThrow();await runtime.stop();await replacement.stop();
    const g=hostFixture(),old=g.make();await old.runNative(ctx,c=>c.services.organizer.overview(ctx));vi.spyOn(old.components.worker,'stop').mockRejectedValue(Error('not drained'));
    await expect(old.stop()).rejects.toThrow('drain failed');await expect(g.make().runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();
  });
  it('the constructed management callback is checked after the schedule key and a replaced options callback does not take its place',async()=>{
    const f=hostFixture();const gate={enabled:true};const managementEnabled=()=>gate.enabled;
    const policy:ReminderPolicyWrite={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'};
    const options={binding:f.options.binding!,keyring:f.options.keyring,oauth:{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:['https://app.example/callback'],stateLifetimeMs:60000,fetcher:f.fetcher},
      publisher:{publish:vi.fn()},managementEnabled,authorizeOrganizer:f.options.authorizeOrganizer,authorizeProvider:f.options.authorizeProvider,
      preview:async()=>({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[] as string[]}),registration:f.options.registration,
      automation:{context:{...ctx,actorId:'worker' as const},auditLoopMs:60000}};
    const services=createMainZoomServices(options);
    options.managementEnabled=()=>true;
    expect(f.ds.queries).toHaveLength(0);expect(f.readKey).not.toHaveBeenCalled();expect(f.authorize).not.toHaveBeenCalled();expect(f.fetcher).not.toHaveBeenCalled();
    const block=deferred<void>(),entered=deferred<void>();
    const held=services.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await block.promise;});
    await entered.promise;
    const pending=services.reminderPolicies.setConnection(ctx,{connectionId,expectedRevision:null,policy});
    await new Promise(resolve=>setImmediate(resolve));
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(0);
    gate.enabled=false;block.resolve();await held;
    await expect(pending).rejects.toThrow('disabled');
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(0);expect(f.readKey).not.toHaveBeenCalled();expect(f.fetcher).not.toHaveBeenCalled();
  });
});

it('N channel secret preparation rechecks native authority before actual transport and a separate authorized control sends',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date(now));
  for(const deny of [true,false]){
    const f=hostFixture();f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};seedReminder(f);
    f.options.reminders={staleData:()=> 'last-known'};f.options.channels.templates=[{key:'session.reminder',version:'1',locales:{en:{title:'Reminder',text:'Join',subject:'Reminder',html:'Join',requiredVariables:[]}}}];
    const http=vi.fn(async()=>({status:200,body:{message:'OK',request_id:'receipt'}})),authorization=vi.fn(async()=>{if(deny)f.authorize.mockRejectedValue(Error('revoked'));return 'fixture-secret';});
    f.options.channels.adapters=[{kind:'zeptomail',options:{providerAccountId:'email-fixture',sender:{address:'from@example.test'},endpoint:'https://api.zeptomail.com/v1.1/email',authorization,http}}];
    const runtime=f.make(),worker={...ctx,actorId:'worker'};
    const work=await runtime.runNative(worker,c=>c.source.read(worker,now));expect(work).toHaveLength(1);
    const result=await runtime.runNative(worker,c=>c.dispatcher.dispatch(worker,work[0]!)).then(value=>value,error=>{if(!deny)throw error;return null;});
    expect(authorization).toHaveBeenCalledOnce();if(deny){expect(http).not.toHaveBeenCalled();expect(result).toBeNull();}else{expect(http).toHaveBeenCalledOnce();expect(result).toMatchObject({outcome:'accepted'});}
    await runtime.stop();
  }
});

it('current Core negation in history queries excludes empty keys while equality and negation positive controls remain observable',async()=>{
  const f=hostFixture(),runtime=f.make();
  const positive=await runtime.runNative(ctx,c=>SessionConnection.selectAll().where(p=>p.providerAccountId.equals('acct').not()).exec(c.binding.dataset));
  expect(positive).toHaveLength(0);
  const negative=await runtime.runNative(ctx,c=>SessionConnection.selectAll().where(p=>p.providerAccountId.equals('different').not()).exec(c.binding.dataset));expect(negative).toHaveLength(1);
  expect(await runtime.runNative(ctx,c=>SessionConnection.selectAll().where(p=>p.providerAccountId.equals('acct')).exec(c.binding.dataset))).toHaveLength(1);await runtime.stop();
});

it('failed partial-start drain never releases ownership on a later apparently successful stop',async()=>{
  vi.useFakeTimers();const f=hostFixture();f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};const runtime=f.make();
  vi.spyOn(runtime.components.worker,'start').mockRejectedValue(Error('start failed'));
  const stop=vi.spyOn(runtime.components.worker,'stop').mockRejectedValueOnce(Error('drain failed'));
  await expect(runtime.start()).rejects.toThrow('failed to drain');stop.mockRestore();
  await expect(runtime.stop()).rejects.toThrow('drain failed');await expect(f.make().runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();expect(vi.getTimerCount()).toBe(0);
});


it('safe settings reload shares the runtime schedule key and admits read without activating delivery',async()=>{
  const f=hostFixture(),runtime=f.make(),services=runtime.components.services,entered=deferred<void>(),held=deferred<void>();
  const blocker=services.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await held.promise;});await entered.promise;
  const pending=runtime.runNative(ctx,c=>c.services.organizer.getConnectionReminderPolicy(ctx,{connectionId}));
  await new Promise(resolve=>setImmediate(resolve));expect(f.ds.queries).toHaveLength(0);
  held.resolve();await blocker;expect(await pending).toEqual({policy:null});
  expect(f.authorize.mock.calls.length).toBeGreaterThan(0);expect(f.authorize.mock.calls.every(call=>call[1]==='read')).toBe(true);
  expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(0);expect(f.fetcher).not.toHaveBeenCalled();expect(runtime.components.worker.running).toBe(false);
  const before=f.ds.queries.length;await runtime.stop();await expect(runtime.runNative(ctx,c=>c.services.organizer.getConnectionReminderPolicy(ctx,{connectionId}))).rejects.toThrow();expect(f.ds.queries).toHaveLength(before);
});


it.each([false, true])('owned stop drains a genuine native maintenance read; handled audit failure=%s remains reported', async handledFailure => {
  vi.useFakeTimers(); const f = hostFixture();
  f.options.configuration!.maintenanceActivation = {enabled: true, runtime: f.options.runtime};
  const runtime = f.make(), entered = deferred<void>(), held = deferred<void>();
  const read = f.raw.selectQuery.bind(f.raw); let first = true;
  vi.spyOn(f.raw, 'selectQuery').mockImplementation(async query => {
    if (first && query.toJSON().shape === SessionSyncCheckpoint.shape.id) { first = false; entered.resolve(); await held.promise; if (handledFailure) throw new Error('synthetic handled audit failure'); }
    return read(query);
  });
  await runtime.start(); const tick = vi.advanceTimersByTimeAsync(0); await entered.promise;
  expect(runtime.components.services.tasks.started).toBe(true); expect(runtime.components.worker.running).toBe(false);
  let settled = false; const stopping = runtime.stop().then(() => { settled = true; });
  const outcome = stopping.then(() => ({ok: true as const}), error => ({ok: false as const, error}));
  await Promise.resolve(); expect(settled).toBe(false);
  const replacement = f.make(); await expect(replacement.runNative(ctx, c => c.services.organizer.overview(ctx))).rejects.toThrow();
  held.resolve(); await tick; expect(await outcome).toEqual({ok: true});
  expect(settled).toBe(true); expect(vi.getTimerCount()).toBe(0);
  if (handledFailure) expect(f.options.automation.onError).toHaveBeenCalledWith({operation: 'session-maintenance', code: 'failed'});
  expect(f.fetcher).not.toHaveBeenCalled();
  expect((await replacement.runNative(ctx, c => c.services.organizer.overview(ctx))).connections).toHaveLength(1);
  await replacement.stop(); await runtime.stop();
});

it.each(['provider', 'unowned-access'] as const)('unhandled %s stop failure retains ownership after all work settles', async kind => {
  const f = hostFixture(), runtime = f.make();
  await runtime.runNative(ctx, c => c.services.organizer.overview(ctx));
  const error = kind === 'provider' ? new Error('synthetic provider failure') : new SessionHostAccessError();
  vi.spyOn(runtime.components.worker, 'stop').mockRejectedValue(error);
  const failure = await runtime.stop().then(() => undefined, reason => reason);
  expect(failure).toBeInstanceOf(AggregateError); expect(failure.errors).toContain(error);
  await expect(f.make().runNative(ctx, c => c.services.organizer.overview(ctx))).rejects.toThrow();
  await expect(runtime.stop()).rejects.toBe(failure);
});

it('one runtime cannot accept another boundary own-stop cancellation as its own drain success', async () => {
  const a = hostFixture(), first = a.make(), entered = deferred<void>(), held = deferred<void>();
  const call = first.runNative(ctx, async () => { entered.resolve(); await held.promise; });
  const rejected = call.then(() => undefined, error => error);
  await entered.promise; const stopped = first.stop(); held.resolve(); const foreign = await rejected; await stopped;
  expect(foreign).toBeInstanceOf(SessionHostAccessError);
  const b = hostFixture(), second = b.make(); await second.runNative(ctx, c => c.services.organizer.overview(ctx));
  vi.spyOn(second.components.worker, 'stop').mockRejectedValue(foreign);
  await expect(second.stop()).rejects.toThrow('drain failed');
  await expect(b.make().runNative(ctx, c => c.services.organizer.overview(ctx))).rejects.toThrow();
});
