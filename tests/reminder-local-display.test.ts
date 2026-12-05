import {describe,expect,it} from 'vitest';
import {deliveryKey} from '@linked.cm/notifications';
import {accepted,ctx,fixture,now,routes,snapshot} from './reminder-fixture.js';
import {observeReminderSchedule,projectSessionReminders,reminderDigest} from '../src/backend/reminders/projectSessionReminders.js';
import type {ReminderScheduleFacts,ReminderSnapshot} from '../src/backend/reminders/types.js';

const rawFacts=(s:ReminderSnapshot):ReminderScheduleFacts=>{const o=s.occurrence;return {startUtc:o.startUtc,endUtc:o.endUtc,timezone:o.timezone,state:o.state,title:o.title};};
const project=(s:ReminderSnapshot,history:ReturnType<typeof accepted>[]=[])=>projectSessionReminders(ctx,s,observeReminderSchedule(s,undefined,now),history,{routes,now});
const enLocal=(instant:string,timeZone:string)=>new Intl.DateTimeFormat('en',{year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',timeZoneName:'short',timeZone}).format(new Date(instant));
const EST_START='11/1/2026, 1:00 PM EST',EST_END='11/1/2026, 2:00 PM EST';

describe('reminder local display',()=>{
  it('pins raw fields, due, expiry, and sourceRevision while adding event-local date, time, and zone',()=>{
    const s=snapshot(),work=project(s),o=s.occurrence,facts=rawFacts(s);
    expect(enLocal(facts.startUtc,'America/New_York')).toBe(EST_START);
    expect(work).toHaveLength(3);
    for(const input of work){
      const destination=s.destinations.find(d=>d.id===input.destinationId)!;
      expect(input.eventId).toBe(reminderDigest(['reminder',o.id,facts.startUtc,'2026-11-01T17:30:00.000Z']));
      expect(input.dueAt).toBe('2026-11-01T17:30:00.000Z');
      expect(input.expiresAt).toBe('2026-11-01T18:15:00.000Z');
      expect(input.sourceRevision).toBe(reminderDigest([o.revision,facts,o.syncState,s.policy,s.registrations,destination]));
      expect(input.template.data).toEqual({title:o.title,startUtc:facts.startUtc,endUtc:facts.endUtc,timeZone:'America/New_York',joinUrl:'https://app.example.test/sessions/occ-a/join',startLocal:EST_START,endLocal:EST_END,minutesBeforeStart:30});
      const baseline={...input,template:{...input.template,data:{title:o.title,startUtc:facts.startUtc,endUtc:facts.endUtc,timeZone:facts.timezone,joinUrl:'https://app.example.test/sessions/occ-a/join',minutesBeforeStart:30}}};
      expect(deliveryKey(input)).toBe(deliveryKey(baseline));
      expect(JSON.stringify([input.template.data.startLocal,input.template.data.endLocal])).not.toMatch(/T18:00:00\.000Z|startLocalUtc|endLocalUtc/);
    }
    expect(work.map(i=>i.template.data.startLocal)).toEqual([EST_START,EST_START,EST_START]);
  });
  it('keeps registry sourceRevision on raw facts, policy, registrations, destination, and registry',()=>{
    const s=snapshot();s.registrations=[];s.destinations=s.destinations.filter(d=>d.channel==='email');
    s.registry={source:'provider-registry',member:{id:'row',personId:s.personId,aliasId:'alias',revision:'domain',dataRevision:'data',completedObservationRevision:'witness'},currentEligible:true,cancellationEligible:false,selectionRevision:'selection'};
    const input=project(s)[0]!,o=s.occurrence,facts=rawFacts(s),destination=s.destinations[0]!;
    expect(input.sourceRevision).toBe(reminderDigest([o.revision,facts,o.syncState,s.policy,s.registrations,destination,s.registry]));
    expect(input.template.data.startLocal).toBe(EST_START);
    const presentationOnly={...input,sourceRevision:'other',template:{...input.template,data:{minutesBeforeStart:30}}};
    expect(deliveryKey(presentationOnly)).toBe(deliveryKey(input));
  });
  it('formats DST spring and fall instants with distinct offsets',()=>{
    const spring=(startUtc:string,endUtc:string)=>{const s=snapshot();s.occurrence.startUtc=startUtc;s.occurrence.endUtc=endUtc;const at=new Date(Date.parse(startUtc)-30*60_000).toISOString();return projectSessionReminders(ctx,s,observeReminderSchedule(s,undefined,at),[],{routes,now:at})[0]!.template.data.startLocal;};
    expect(spring('2026-03-08T06:30:00.000Z','2026-03-08T06:45:00.000Z')).toBe('3/8/2026, 1:30 AM EST');
    expect(spring('2026-03-08T07:30:00.000Z','2026-03-08T07:45:00.000Z')).toBe('3/8/2026, 3:30 AM EDT');
    expect(spring('2026-11-01T05:30:00.000Z','2026-11-01T05:45:00.000Z')).toBe('11/1/2026, 1:30 AM EDT');
    expect(spring('2026-11-01T06:30:00.000Z','2026-11-01T06:45:00.000Z')).toBe('11/1/2026, 1:30 AM EST');
  });
  it('shows previous and new zones from the previous instant and previous timezone',()=>{
    const s=snapshot(),previous=observeReminderSchedule(s,undefined,now);
    s.occurrence.timezone='America/Los_Angeles';s.occurrence.revision='r2';
    const observation=observeReminderSchedule(s,previous,now);
    const work=projectSessionReminders(ctx,s,observation,[],{routes,now});
    const change=work.find(i=>i.template.key==='session.changed')!;
    expect(change.template.data).toMatchObject({startUtc:'2026-11-01T18:00:00.000Z',endUtc:'2026-11-01T19:00:00.000Z',timeZone:'America/Los_Angeles',startLocal:'11/1/2026, 10:00 AM PST',endLocal:'11/1/2026, 11:00 AM PST',previousStartUtc:'2026-11-01T18:00:00.000Z',previousEndUtc:'2026-11-01T19:00:00.000Z',previousTimeZone:'America/New_York',previousStartLocal:EST_START,previousEndLocal:EST_END,cancelled:false});
    expect(change.eventId).toBe(reminderDigest(['schedule-change',s.occurrence.id,observation.change!.id]));
    expect(change.dueAt).toBe(now);expect(change.expiresAt).toBe('2026-11-01T19:00:00.000Z');
    const reminder=work.find(i=>i.template.key==='session.reminder')!;
    expect(reminder.template.data).not.toHaveProperty('previousStartLocal');
    expect(reminder.eventId).toBe(reminderDigest(['reminder',s.occurrence.id,'2026-11-01T18:00:00.000Z','2026-11-01T17:30:00.000Z']));
  });
  it('canonicalizes a valid locale and falls back to en without mutating the destination',()=>{
    expect(Intl.getCanonicalLocales('fr-fr')).toEqual(['fr-FR']);
    expect(Intl.DateTimeFormat.supportedLocalesOf('xx')).toEqual([]);
    const s=snapshot(),before=structuredClone(s);
    s.destinations[0]!.locale='fr-fr';s.destinations[1]!.locale='not a locale';s.destinations[2]!.locale='xx';
    const work=project(s);
    const fr=new Intl.DateTimeFormat('fr-FR',{year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',timeZoneName:'short',timeZone:'America/New_York'}).format(new Date('2026-11-01T18:00:00.000Z'));
    expect(fr).not.toBe(EST_START);
    expect(work.map(i=>i.template.data.startLocal)).toEqual([fr,EST_START,EST_START]);
    expect(s.destinations.map(d=>d.locale)).toEqual(['fr-fr','not a locale','xx']);
    expect(s.occurrence).toEqual(before.occurrence);
    expect(work[0]!.template.data.startUtc).toBe(before.occurrence.startUtc);
  });
  it('formats an explicit UTC zone and ignores ambient process.env.TZ',()=>{
    const prior=process.env.TZ;
    process.env.TZ='Pacific/Auckland';
    try {
      const utc=snapshot();utc.occurrence.timezone='UTC';
      expect(project(utc)[0]!.template.data).toMatchObject({timeZone:'UTC',startLocal:'11/1/2026, 6:00 PM UTC',endLocal:'11/1/2026, 7:00 PM UTC'});
      expect(project(snapshot())[0]!.template.data.startLocal).toBe(EST_START);
    } finally {
      if(prior===undefined)delete process.env.TZ;else process.env.TZ=prior;
    }
    expect(process.env.TZ).toBe(prior);
  });
  it('refuses a malformed previous zone and does not invent a fallback display',()=>{
    const s=snapshot(),previous=observeReminderSchedule(s,undefined,now);
    s.occurrence.title='Moved';
    const observation=observeReminderSchedule(s,previous,now);
    observation.change!.previous.timezone='Not/A_Zone';
    expect(()=>projectSessionReminders(ctx,s,observation,[],{routes,now})).toThrow(TypeError);
  });
  it('projects a cancelled change only when notifyChanges is set, once per destination',()=>{
    const s=snapshot(),previous=observeReminderSchedule(s,undefined,now);
    s.occurrence.state='cancelled';s.occurrence.revision='r2';
    const observation=observeReminderSchedule(s,previous,now);
    s.policy!.notifyChanges=false;
    expect(projectSessionReminders(ctx,s,observation,[],{routes,now})).toEqual([]);
    s.policy!.notifyChanges=true;
    const first=projectSessionReminders(ctx,s,observation,[],{routes,now});
    expect(first.map(i=>i.template.key)).toEqual(['session.changed','session.changed','session.changed']);
    expect(first[0]!.template.data).toMatchObject({cancelled:true,previousStartUtc:'2026-11-01T18:00:00.000Z',previousEndUtc:'2026-11-01T19:00:00.000Z',previousTimeZone:'America/New_York',previousStartLocal:EST_START,previousEndLocal:EST_END,startLocal:EST_START,endLocal:EST_END});
    expect(projectSessionReminders(ctx,s,observation,first.map(accepted),{routes,now})).toEqual([]);
    expect(projectSessionReminders(ctx,s,observation,first.map(i=>({...accepted(i),outcome:'delivered' as const})),{routes,now})).toEqual([]);
    expect(projectSessionReminders(ctx,s,observation,[],{routes,now}).map(i=>i.eventId)).toEqual(first.map(i=>i.eventId));
  });
  it('suppresses accepted and delivered source reads when presentation data is the only addition',async()=>{
    const f=fixture(),source=f.source(),first=await source.read(ctx,now);
    expect(first).toHaveLength(3);
    const email=first.find(i=>i.destinationId==='dest-email')!,ios=first.find(i=>i.destinationId==='dest-ios')!;
    expect(email.template.data).toMatchObject({startUtc:'2026-11-01T18:00:00.000Z',endUtc:'2026-11-01T19:00:00.000Z',timeZone:'America/New_York',startLocal:EST_START,endLocal:EST_END});
    expect(email.dueAt).toBe('2026-11-01T17:30:00.000Z');expect(email.expiresAt).toBe('2026-11-01T18:15:00.000Z');
    const s=f.state.snapshots[0]!,facts=rawFacts(s);
    expect(email.sourceRevision).toBe(reminderDigest([s.occurrence.revision,facts,s.occurrence.syncState,s.policy,s.registrations,s.destinations[0]]));
    f.history.rows.push(accepted(email),{...accepted(ios),outcome:'delivered'});
    const next=await source.read(ctx,now);
    expect(next.map(i=>i.destinationId)).toEqual(['dest-android']);
    expect(deliveryKey(next[0]!)).toBe(deliveryKey(first.find(i=>i.destinationId==='dest-android')!));
    expect(next[0]!.template.data.startLocal).toBe(EST_START);
  });
});
