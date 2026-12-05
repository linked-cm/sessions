import {describe,expect,it} from 'vitest';
import {OccurrenceReminderStore,unpreparedReminderGeneration} from '../src/backend/main/occurrenceReminders.js';
import {SessionOccurrence,SessionProviderRegistrant,SessionReminderRevision} from '../src/shapes/models.js';
import {ctx,fixture} from './fixtures/main-dsl.js';

const occurrence='https://test.example/occurrence';
const sibling='https://test.example/sibling';
const witness='a'.repeat(64);
const changedWitness='b'.repeat(64);

function setup(){
  const f=fixture();
  for(const id of [occurrence,sibling])f.ds.seed(SessionOccurrence,{...ctx,id,revision:'schedule-1',state:'scheduled',reminderGeneration:unpreparedReminderGeneration});
  const store=new OccurrenceReminderStore(f.binding,f.coordinator);
  const first=store.id(ctx,'provider-registrant','first'),second=store.id(ctx,'provider-registrant','second');
  const manifest={occurrenceRevision:'schedule-1',audienceRevision:'audience-1',coverageRevision:witness,
    members:[{registrantId:first,completionRevision:witness},{registrantId:second,completionRevision:changedWitness}]};
  for(const member of manifest.members)f.ds.seed(SessionProviderRegistrant,{...ctx,id:member.registrantId,occurrence:{id:occurrence},state:'approved',present:true,completedObservationRevision:member.completionRevision});
  return {...f,store,manifest};
}

describe('private reminder occurrence publication',()=>{
  it('persists a canonical roster across restart and leaves staged replacements inactive',async()=>{
    const f=setup();
    const original=await f.store.stage(ctx,occurrence,f.manifest);
    const reversed={...f.manifest,members:[...f.manifest.members].reverse()};
    expect(await f.store.stage(ctx,occurrence,reversed)).toBe(original);
    const published=await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:original});
    expect(published?.state).toBe('ready');
    const changed=await f.store.stage(ctx,occurrence,{...f.manifest,members:f.manifest.members.slice(1)});
    const restarted=new OccurrenceReminderStore(f.binding,f.coordinator);
    const recovered=await restarted.readActive(ctx,occurrence);
    expect(recovered?.revision?.id).toBe(original);
    expect(new Set(recovered?.revision?.manifest.members)).toEqual(new Set(f.manifest.members));
    expect(await restarted.readActive(ctx,sibling)).toEqual({head:null,revision:null});
    expect(f.ds.all(SessionReminderRevision)).toHaveLength(2);
    expect((await restarted.publish(ctx,occurrence,published!.generation,{state:'ready',revisionId:changed}))?.activeRevisionId).toBe(changed);
    expect((await restarted.readActive(ctx,occurrence))?.revision?.manifest.members).toEqual(f.manifest.members.slice(1));
  });

  it('loads legacy rosters and persists a versioned provider witness on the new active generation',async()=>{
    const f=setup();
    const legacy=await f.store.stage(ctx,occurrence,f.manifest);
    const head=await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:legacy});
    expect((await f.store.readActive(ctx,occurrence))?.revision?.manifest).not.toHaveProperty('providerRosterWitness');
    const providerRosterWitness={scheme:'zoom-roster-hmac-v1' as const,keyId:'test-key',digest:changedWitness};
    const updated={...f.manifest,providerRosterWitness};
    const keyed=await f.store.stage(ctx,occurrence,updated);
    expect(keyed).not.toBe(legacy);
    expect((await f.store.readActive(ctx,occurrence))?.revision?.id).toBe(legacy);
    expect((await f.store.publish(ctx,occurrence,head!.generation,{state:'ready',revisionId:keyed}))?.activeRevisionId).toBe(keyed);
    const restarted=new OccurrenceReminderStore(f.binding,f.coordinator);
    expect((await restarted.readActive(ctx,occurrence))?.revision?.manifest.providerRosterWitness).toEqual(providerRosterWitness);
    await expect(f.store.stage(ctx,occurrence,{...updated,providerRosterWitness:{...providerRosterWitness,digest:'private@example.test'}})).rejects.toThrow();
    expect(f.ds.all(SessionReminderRevision)).toHaveLength(2);
  });

  it('rejects an out-of-date generation and refuses to unpause on refresh',async()=>{
    const f=setup();
    const id=await f.store.stage(ctx,occurrence,f.manifest);
    const ready=await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:id});
    const replacement=await f.store.stage(ctx,occurrence,{...f.manifest,members:[]});
    const paused=await f.store.publish(ctx,occurrence,ready!.generation,{state:'paused'});
    expect(paused?.state).toBe('paused');
    expect(await f.store.publish(ctx,occurrence,ready!.generation,{state:'ready',revisionId:replacement})).toBeNull();
    expect(await f.store.publish(ctx,occurrence,paused!.generation,{state:'ready',revisionId:replacement})).toBeNull();
    expect(await f.store.publish(ctx,occurrence,paused!.generation,{state:'invalidated'})).toBeNull();
    expect(await f.store.readActive(ctx,occurrence)).toMatchObject({head:{state:'paused'},revision:null});
    await expect(f.store.stage(ctx,sibling,f.manifest)).rejects.toThrow();
    const siblingRevision=await f.store.stage(ctx,sibling,{...f.manifest,members:[]});
    expect((await f.store.publish(ctx,sibling,null,{state:'ready',revisionId:siblingRevision}))?.state).toBe('ready');
    expect((await f.store.readActive(ctx,occurrence))?.head?.generation).toBe(paused?.generation);
  });

  it('refuses publication when a staged member is removed before the head advances',async()=>{
    const f=setup();
    const id=await f.store.stage(ctx,occurrence,f.manifest);
    f.ds.all(SessionProviderRegistrant)[0].present=false;
    await expect(f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:id})).rejects.toThrow();
    expect(await f.store.readHead(ctx,occurrence)).toBeNull();
    const next=await f.store.stage(ctx,occurrence,{...f.manifest,members:f.manifest.members.slice(1)});
    expect((await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:next}))?.activeRevisionId).toBe(next);
  });

  it('does not infer a new head generation from a legacy occurrence',async()=>{
    const f=setup();
    delete f.ds.all(SessionOccurrence)[0].reminderGeneration;
    const id=await f.store.stage(ctx,occurrence,f.manifest);
    expect(await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:id})).toBeNull();
    expect(await f.store.readActive(ctx,occurrence)).toBeNull();
    await expect(f.store.initialize(ctx,occurrence,'outdated-schedule')).rejects.toThrow();
    expect(await f.store.readActive(ctx,occurrence)).toBeNull();
    await f.store.initialize(ctx,occurrence,'schedule-1');
    const head=await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:id});
    expect(head?.activeRevisionId).toBe(id);
    await f.store.initialize(ctx,occurrence,'schedule-1');
    expect(await f.store.readHead(ctx,occurrence)).toEqual(head);
  });

  it('refuses foreign recipient references, unconfirmed revisions, and an old schedule',async()=>{
    const f=setup();
    await expect(f.store.stage(ctx,occurrence,{...f.manifest,members:[{registrantId:'foreign@example.test',completionRevision:witness}]})).rejects.toThrow();
    expect(f.ds.all(SessionReminderRevision)).toEqual([]);
    const id=await f.store.stage(ctx,occurrence,f.manifest);
    f.ds.all(SessionOccurrence)[0].revision='schedule-2';
    expect(await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:id})).toBeNull();
    const next=await f.store.stage(ctx,occurrence,{...f.manifest,occurrenceRevision:'schedule-2'});
    expect((await f.store.publish(ctx,occurrence,null,{state:'ready',revisionId:next}))?.activeRevisionId).toBe(next);
    f.ds.all(SessionReminderRevision).find(row=>row.id===next).manifest='[]';
    await expect(f.store.readActive(ctx,occurrence)).rejects.toThrow('Occurrence reminder state unavailable');
  });
});
