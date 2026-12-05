import {describe,expect,it,vi} from 'vitest';
import {deliveryKey} from '@linked.cm/notifications';
import {observeReminderSchedule,projectSessionReminders,registrationReceivesReminder,validateReminderPolicy} from '../src/backend/reminders/projectSessionReminders.js';
import {sessionJoinUrl,toCalendarEvent} from '../src/calendar/toCalendarEvent.js';
import {ctx,now,routes,snapshot,fixture,accepted} from './reminder-fixture.js';
const project=(s=snapshot(),history:ReturnType<typeof accepted>[]=[])=>(projectSessionReminders(ctx,s,observeReminderSchedule(s,undefined,now),history,{routes,now}));
describe('S5 reminders and Calendar',()=>{
 it('18-to-19 invalidates old reminders and adds one change per destination plus new configured times',async()=>{
  const f=fixture(),source=f.source(),old=await source.read(ctx,now);expect(old).toHaveLength(3);
  const s=f.state.snapshots[0]!;s.occurrence.startUtc='2026-11-01T19:00:00.000Z';s.occurrence.endUtc='2026-11-01T20:00:00.000Z';s.occurrence.revision='r2';
  expect(await source.current(ctx,old[0]!)).toBeNull();
  const next=await source.read(ctx,now);expect(next).toHaveLength(6);
  expect(next.filter(i=>i.template.key==='session.reminder').every(i=>i.dueAt==='2026-11-01T18:30:00.000Z')).toBe(true);
  expect(next.filter(i=>i.template.key==='session.changed')).toHaveLength(3);
  expect(next.every(i=>!old.some(o=>deliveryKey(o)===deliveryKey(i)))).toBe(true);
  expect((await f.source().read(ctx,now)).map(deliveryKey)).toEqual(next.map(deliveryKey));
  f.state.snapshots[0]!.occurrence=snapshot().occurrence;
  const returned=await source.read(ctx,now);expect(returned.find(i=>i.template.key==='session.changed')!.eventId).not.toBe(next.find(i=>i.template.key==='session.changed')!.eventId);
 });
 it('new-person and per-device additions preserve existing accepted identity across template and preference changes',async()=>{
  const f=fixture(),source=f.source(),initial=await source.read(ctx,now);f.history.rows.push(...initial.map(accepted));
  const s=f.state.snapshots[0]!;s.policy!.revision='p2';s.policy!.reminderTemplate.version='2';s.destinations[0]!.locale='hi';s.occurrence.revision='projection-only';
  expect(await source.read(ctx,now)).toEqual([]);
  s.destinations=[...s.destinations,{...s.destinations[1]!,id:'new-device'}];expect((await source.read(ctx,now)).map(i=>i.destinationId)).toEqual(['new-device']);
  const b=snapshot();b.personId='person-b';b.registrations[0]!.personId='person-b';b.destinations=b.destinations.map(d=>({...d,id:d.id+'-b',personId:'person-b'}));b.occurrence.revision='projection-only';f.state.snapshots.push(b);
  const added=await source.read(ctx,now);expect(added).toHaveLength(4);expect(added.filter(i=>i.recipientId==='person-b')).toHaveLength(3);
 });
 it('approved stable coverage qualifies; cancelled, unrelated and uncertain registrations do not',()=>{
  const r=snapshot().registrations[0]!;
  for(const state of ['pending','cancelled','rejected','waitlisted'])expect(registrationReceivesReminder({...r,state},'occ-a')).toBe(false);
  for(const operationState of ['registering','replacement-registering','uncertain-register','uncertain-cancel','replacement-failed','binding-conflict'])expect(registrationReceivesReminder({...r,operationState},'occ-a')).toBe(false);
  expect(registrationReceivesReminder({...r,operationState:'cancel-rejected'},'occ-a')).toBe(true);
  expect(registrationReceivesReminder(r,'occ-b')).toBe(false);expect(registrationReceivesReminder({...r,coverageScope:'series'},'occ-b')).toBe(true);
  const s=snapshot();s.registrations[0]!.personId='other';expect(project(s)).toEqual([]);
 });
 it('denied, unverified, revoked, foreign and disabled destinations are excluded with eligible peers retained',()=>{
  for(const change of [{permission:'denied' as const},{verified:false},{revokedAt:now},{applicationId:'other'},{personId:'other'},{enabled:false}]){
   const s=snapshot();Object.assign(s.destinations[0]!,change);expect(project(s).map(i=>i.destinationId)).toEqual(['dest-ios','dest-android']);
  }
 });
 it('due-only read keeps observations, drops future work before history, and still returns work due at the instant',async()=>{
  const early=fixture(),earlySource=early.source();early.state.time='2026-11-01T17:00:00.000Z';
  const earlyHistory:string[]=[];early.history.read=async(_context,key)=>{earlyHistory.push(key);return [];};
  expect(await earlySource.read(ctx,early.state.time,'due-only')).toEqual([]);
  expect(earlyHistory).toEqual([]);expect(early.reader.saveObservation).toHaveBeenCalled();
  expect((await earlySource.preview(ctx,'occ-a')).total).toBe(3);
  expect(earlyHistory).toHaveLength(3);
  earlyHistory.length=0;
  expect(await earlySource.read(ctx,early.state.time)).toHaveLength(3);expect(earlyHistory.length).toBe(3);
  const mixed=fixture(),source=mixed.source();mixed.state.snapshots[0]!.policy!.offsetsMinutes=[30,0];
  const keys:string[]=[];mixed.history.read=async(_context,key)=>{keys.push(key);return [];};
  const selected=await source.read(ctx,now,'due-only');
  expect(selected.every(item=>item.dueAt===now)).toBe(true);expect(selected).toHaveLength(3);
  expect(keys.every(key=>selected.some(item=>deliveryKey(item)===key))).toBe(true);expect(keys).toHaveLength(3);
  const visible=await source.read(ctx,now);
  expect(visible.some(item=>item.dueAt===now)).toBe(true);expect(visible.some(item=>item.dueAt==='2026-11-01T18:00:00.000Z')).toBe(true);
 });
 it('screens due history in one exact batch and still refuses an unrequested key',async()=>{
  const f=fixture(),due=await f.source().read(ctx,now,'due-only');
  const keys=due.map(deliveryKey),record=accepted(due[0]!);
  expect(keys).toHaveLength(3);
  const readMany=vi.fn(async()=>[record]);
  Object.assign(f.history,{readMany});
  const source=f.source();
  expect((await source.read(ctx,now,'due-only')).map(deliveryKey)).toEqual(keys.slice(1));
  expect(readMany).toHaveBeenCalledOnce();
  expect(readMany).toHaveBeenCalledWith(ctx,keys);
  readMany.mockResolvedValueOnce([{...record,key:'unrequested-history-key'}]);
  await expect(source.read(ctx,now,'due-only')).rejects.toThrow('unrequested key');
 });
 it('preview is read-only, matches worker rules and reports stale health',async()=>{
  const f=fixture(),source=f.source();f.state.snapshots[0]!.occurrence.syncState='retry-needed';
  const preview=await source.preview(ctx,'occ-a');expect(preview).toEqual({total:3,recipients:1,byChannel:{email:1,push:2},staleOccurrenceIds:['occ-a']});
  expect(f.reader.saveObservation).not.toHaveBeenCalled();expect(f.history.rows).toEqual([]);expect(f.send).not.toHaveBeenCalled();
  expect((await source.read(ctx,now)).length).toBe(preview.total);
  f.state.snapshots[0]!.policy!.staleData='suppress';expect((await source.preview(ctx,'occ-a')).total).toBe(0);
 });
 it('preview follows N3 terminal history and its actual process-local definite-no-send retry decision',async()=>{
  const terminal=fixture(),source=terminal.source(),work=await source.read(ctx,now);terminal.history.rows.push({...accepted(work[0]!),outcome:'failed'});
  const runtime=terminal.runtime(source);expect((await source.preview(ctx,'occ-a')).total).toBe(2);
  for(const input of await source.read(ctx,now))await runtime.dispatcher.dispatch(ctx,input);expect(terminal.send).toHaveBeenCalledTimes(2);
  const retry=fixture(),live=retry.source(),candidate=(await live.read(ctx,now))[0]!;let first=true;
  const active=retry.runtime(live,async()=>{if(first){first=false;retry.state.snapshots[0]!.policy!.reminderTemplate.version='2';}});
  expect(await active.dispatcher.dispatch(ctx,candidate)).toMatchObject({outcome:'failed'});expect(retry.send).not.toHaveBeenCalled();
  expect((await live.preview(ctx,'occ-a')).total).toBe(3);
  const refreshed=(await live.read(ctx,now)).find(input=>input.destinationId===candidate.destinationId)!;
  expect(await active.dispatcher.dispatch(ctx,refreshed)).toMatchObject({outcome:'accepted'});expect(retry.send).toHaveBeenCalledOnce();
  expect((await live.preview(ctx,'occ-a')).total).toBe(2);
 });
 it('preview and actual N3 dispatch exclude missing private destinations with valid peers preserved',async()=>{
  for(const reference of ['', '   ']){
   const f=fixture();f.state.snapshots[0]!.destinations[0]!.privateReference=reference;
   const source=f.source(),preview=await source.preview(ctx,'occ-a'),runtime=f.runtime(source);
   expect(preview).toMatchObject({total:2,byChannel:{push:2}});expect(f.reader.saveObservation).not.toHaveBeenCalled();
   for(const input of await source.read(ctx,now))await runtime.dispatcher.dispatch(ctx,input);
   expect(f.send).toHaveBeenCalledTimes(2);
  }
  const f=fixture(),source=f.source(),runtime=f.runtime(source);expect((await source.preview(ctx,'occ-a')).total).toBe(3);
  for(const input of await source.read(ctx,now))await runtime.dispatcher.dispatch(ctx,input);expect(f.send).toHaveBeenCalledTimes(3);
 });
 it('preview safely counts open channel identifiers without inherited property collisions',async()=>{
  const f=fixture(),s=f.state.snapshots[0]!;s.destinations=[{...s.destinations[0]!,channel:'constructor'}];s.policy!.channels=['constructor'];
  expect((await f.source().preview(ctx,'occ-a')).byChannel.constructor).toBe(1);
  s.destinations[0]!.channel='email';s.policy!.channels=['email'];expect((await f.source().preview(ctx,'occ-a')).byChannel.email).toBe(1);
 });
 it('explicit timing/stale policy is required; late consent cannot backfill expired catchup',()=>{
  const s=snapshot();s.policy!.offsetsMinutes=[30,30];expect(project(s)).toHaveLength(3);
  s.policy!.offsetsMinutes=[33];expect(project(s)).toEqual([]);s.policy!.offsetsMinutes=[32];expect(project(s)).toHaveLength(3);
  expect(()=>validateReminderPolicy({...s.policy!,lateGraceMinutes:-1})).toThrow();
  delete s.policy;expect(project(s)).toEqual([]);
  const absent=snapshot();delete (absent.policy as Partial<NonNullable<typeof absent.policy>>).staleData;expect(project(absent)).toEqual([]);
 });
 it('Calendar whitelist retains app join link only under explicit stale policy',()=>{
  const s=snapshot().occurrence,event=toCalendarEvent({...s,encryptedJoinUrl:'private-secret',email:'secret@example.test'} as typeof s,routes,k=>k);
  expect(event.virtualUrl).toBe('https://app.example.test/sessions/occ-a/join');expect(JSON.stringify(event)).not.toMatch(/private-secret|secret@example|provider-session|person-a/);
  const stale={...s,syncState:'retry-needed'};
  expect(toCalendarEvent(stale,routes,k=>k).virtualUrl).toBeUndefined();
  const retained=toCalendarEvent(stale,routes,k=>k,{staleData:'last-known'});expect(retained.virtualUrl).toBe(event.virtualUrl);expect(retained.alert?.tone).toBe('warn');expect(retained.start.toISOString()).toBe(s.startUtc);
  expect(toCalendarEvent({...stale,state:'cancelled'},routes,k=>k,{staleData:'last-known'}).virtualUrl).toBeUndefined();
 });
 it('DST preserves distinct UTC instants with the same IANA wall-clock time',()=>{
  const s=snapshot().occurrence,first=toCalendarEvent({...s,startUtc:'2026-11-01T05:30:00.000Z',endUtc:'2026-11-01T05:45:00.000Z'},routes,k=>k),second=toCalendarEvent({...s,startUtc:'2026-11-01T06:30:00.000Z',endUtc:'2026-11-01T06:45:00.000Z'},routes,k=>k);
  const display=(d:Date)=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'numeric'}).format(d);
  expect(display(first.start)).toBe(display(second.start));expect(+second.start-+first.start).toBe(3_600_000);expect(first.tz).toBe('America/New_York');
 });
 it('Calendar refuses external/token routes, invalid zones and reverse intervals with canonical route control',()=>{
  for(const path of ['https://zoom.us/private','//evil.test/a','/join?token=private','/\\evil.test/a'])expect(()=>sessionJoinUrl('a',{baseUrl:'https://app.test',pathForOccurrence:()=>path})).toThrow();
  expect(()=>sessionJoinUrl('a',{baseUrl:'http://public.test'})).toThrow();expect(sessionJoinUrl('a',routes)).toContain('/sessions/a/join');
  expect(()=>toCalendarEvent({...snapshot().occurrence,timezone:'Invalid/Zone'},routes,k=>k)).toThrow();expect(()=>toCalendarEvent({...snapshot().occurrence,endUtc:'2026-11-01T17:00:00.000Z'},routes,k=>k)).toThrow();
 });
});
