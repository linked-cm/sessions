import {createHash} from 'node:crypto';
import {deliveryKey,type DeliveryInput,type RuntimeContext} from '@linked.cm/notifications';
import {parseInstant,assertTimeZone} from '@linked.cm/notifications/models';
import {sessionJoinUrl} from '../../calendar/toCalendarEvent.js';
import type {ReminderSnapshot,ReminderPolicy,ReminderScheduleFacts,ReminderScheduleObservation,ReminderProjectionOptions,ReminderHistory} from './types.js';

export const reminderDigest=(value:unknown):string=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function registrationReceivesReminder(registration:ReminderSnapshot['registrations'][number],occurrenceId:string):boolean {
  return registration.state==='approved'&&['ready','cancel-rejected'].includes(registration.operationState)&&
    (registration.coverageScope==='series'||registration.coverageScope==='occurrence'&&registration.coveredOccurrenceIds.includes(occurrenceId));
}
export function validateReminderPolicy(policy:ReminderPolicy):void {
  if(!policy.revision?.trim()||!Number.isSafeInteger(policy.lateGraceMinutes)||policy.lateGraceMinutes<0||
    !Number.isSafeInteger(policy.expiryMinutesAfterStart)||policy.expiryMinutesAfterStart<0||
    !['suppress','last-known'].includes(policy.staleData)||!Array.isArray(policy.offsetsMinutes)||
    policy.offsetsMinutes.some(n=>!Number.isSafeInteger(n)||n<0)||!Array.isArray(policy.channels)||policy.channels.some(c=>!c.trim()))throw new TypeError('Explicit reminder timing and stale-data policy required');
  if(policy.enabled&&(!policy.reminderTemplate?.key||!policy.reminderTemplate.version||
    policy.notifyChanges&&(!policy.changeTemplate?.key||!policy.changeTemplate.version)))throw new TypeError('Explicit reminder templates required');
}
function scheduleFacts(snapshot:ReminderSnapshot):ReminderScheduleFacts {
  const o=snapshot.occurrence,start=parseInstant(o.startUtc),end=parseInstant(o.endUtc);
  if(end<=start)throw new TypeError('Reminder occurrence must end after start');
  return {startUtc:start.toISOString(),endUtc:end.toISOString(),timezone:assertTimeZone(o.timezone),state:o.state,title:o.title};
}
/** A pure preview and the worker derive the same meaningful schedule event. */
export function observeReminderSchedule(snapshot:ReminderSnapshot,previous:ReminderScheduleObservation|undefined,now:string):ReminderScheduleObservation {
  if(snapshot.scheduleComplete===false){
    if(!previous)throw new TypeError('No complete schedule observation available');
    return previous;
  }
  const facts=scheduleFacts(snapshot),scheduleFingerprint=reminderDigest(facts);
  const base={...facts,occurrenceId:snapshot.occurrence.id,revision:snapshot.occurrence.revision,scheduleFingerprint};
  if(!previous)return base;
  if(previous.occurrenceId!==base.occurrenceId)throw new TypeError('Schedule observation belongs to another occurrence');
  if(previous.scheduleFingerprint===scheduleFingerprint){
    if(previous.revision===base.revision&&previous.startUtc===facts.startUtc&&previous.endUtc===facts.endUtc&&
      previous.timezone===facts.timezone&&previous.state===facts.state&&previous.title===facts.title)return previous;
    return {...base,...(previous.change?{change:previous.change}:{})};
  }
  const {startUtc,endUtc,timezone,state,title}=previous;
  return {...base,change:{id:reminderDigest([previous.change?.id??previous.scheduleFingerprint,scheduleFingerprint]),
    at:parseInstant(now).toISOString(),previous:{startUtc,endUtc,timezone,state,title}}};
}
function displayLocale(locale:string):string {
  try {
    const [canonical]=Intl.getCanonicalLocales(locale);
    if(canonical&&Intl.DateTimeFormat.supportedLocalesOf(canonical).length)return canonical;
  }catch{/* invalid locale uses explicit en; never a guessed zone */}
  return 'en';
}
/** Validated instant in the supplied IANA zone. Callers pass the event zone or the previous event zone. */
function formatEventLocal(instant:string,timeZone:string,locale:string):string {
  return new Intl.DateTimeFormat(displayLocale(locale),{year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',timeZoneName:'short',timeZone:assertTimeZone(timeZone)}).format(parseInstant(instant));
}
/** Pure zero-write/send projection. Template/preference/projection revisions never enter delivery identity. */
export function projectSessionReminders(ctx:RuntimeContext,snapshot:ReminderSnapshot,observation:ReminderScheduleObservation,
  history:ReminderHistory,options:ReminderProjectionOptions):DeliveryInput[] {
  if(ctx.branchId!=='main')throw new TypeError('Trusted main reminder context required');
  const {occurrence:o,personId,policy}=snapshot;
  if(!policy||policy.lateGraceMinutes===undefined||policy.expiryMinutesAfterStart===undefined||policy.staleData===undefined)return [];
  // Missing policy is disabled; malformed explicitly supplied policy is a visible configuration error.
  validateReminderPolicy(policy);
  // A missing meeting or unresolved occurrence IDs can invalidate every saved join link.
  if(o.syncState==='mapping-review'||o.syncState==='provider-missing')return [];
  const now=parseInstant(options.now),facts=scheduleFacts(snapshot),start=parseInstant(facts.startUtc),end=parseInstant(facts.endUtc);
  if(observation.occurrenceId!==o.id||observation.scheduleFingerprint!==reminderDigest(facts))throw new TypeError('Current schedule observation required');
  const registry=snapshot.registry;
  if(registry===undefined){
  if(!policy.enabled||o.syncState!=='synced'&&policy.staleData!=='last-known'||
    !snapshot.registrations.some(r=>r.personId===personId&&registrationReceivesReminder(r,o.id))||end<=now)return [];
  }else{
    const member=registry.member;
    if(registry.source!=='provider-registry'||typeof registry.currentEligible!=='boolean'||typeof registry.cancellationEligible!=='boolean'||typeof registry.selectionRevision!=='string'||!registry.selectionRevision.trim()||registry.coverageRevision!==undefined&&(typeof registry.coverageRevision!=='string'||!registry.coverageRevision.trim())||registry.health!==undefined&&(typeof registry.health!=='string'||!registry.health.trim())||!member||member.personId!==personId||[member.id,member.aliasId,member.revision,member.dataRevision,member.completedObservationRevision].some(value=>typeof value!=='string'||!value.trim()))return [];
    if(!policy.enabled||o.syncState!=='synced'&&policy.staleData!=='last-known'||end<=now)return [];
  }
  const source={kind:'linked.session.occurrence',id:o.id};
  const scope={organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main'};
  const data={title:o.title,startUtc:facts.startUtc,endUtc:facts.endUtc,timeZone:facts.timezone,joinUrl:sessionJoinUrl(o.id,options.routes)};
  const result:DeliveryInput[]=[];
  for(const destination of snapshot.destinations){
    if(destination.personId!==personId||destination.applicationId!==ctx.applicationId||!destination.enabled||!destination.verified||destination.revokedAt||
      destination.permission!=='granted'||!policy.channels.includes(destination.channel))continue;
    const startLocal=formatEventLocal(facts.startUtc,facts.timezone,destination.locale),endLocal=formatEventLocal(facts.endUtc,facts.timezone,destination.locale);
    // Current payload and transport eligibility have a revision; stable business identity deliberately does not.
    const sourceRevision=registry===undefined?reminderDigest([o.revision,facts,o.syncState,policy,snapshot.registrations,destination]):reminderDigest([o.revision,facts,o.syncState,policy,snapshot.registrations,destination,registry]);
    const add=(eventId:string,dueAt:Date,expiresAt:Date,template:ReminderPolicy['reminderTemplate'],extra:Record<string,unknown>)=>{
      const expiry=new Date(Math.min(expiresAt.getTime(),end.getTime()));
      if(dueAt.getTime()<now.getTime()-policy.lateGraceMinutes*60_000||expiry<=now)return;
      const input:DeliveryInput={scope,source,eventId,sourceRevision,recipientId:personId,channel:destination.channel,destinationId:destination.id,
        template:{...template,data:{...data,startLocal,endLocal,...extra}},dueAt:dueAt.toISOString(),expiresAt:expiry.toISOString()};
      if(!history.some(row=>row.key===deliveryKey(input)&&['attempting','accepted','delivered','uncertain'].includes(row.outcome)))result.push(input);
    };
    if((registry===undefined||registry.currentEligible===true)&&o.state==='scheduled')for(const minutes of new Set(policy.offsetsMinutes)){
      const dueAt=new Date(start.getTime()-minutes*60_000);
      add(reminderDigest(['reminder',o.id,facts.startUtc,dueAt.toISOString()]),dueAt,new Date(start.getTime()+policy.expiryMinutesAfterStart*60_000),
        policy.reminderTemplate,{minutesBeforeStart:minutes});
    }
    const change=observation.change;
    const ordinaryChange=registry===undefined&&policy.notifyChanges&&change&&['scheduled','cancelled'].includes(o.state);
    const registryChange=registry!==undefined&&policy.notifyChanges&&change&&(registry.currentEligible===true&&o.state==='scheduled'||registry.cancellationEligible===true&&o.state==='cancelled');
    if((ordinaryChange||registryChange)&&change){
      add(reminderDigest(['schedule-change',o.id,change.id]),parseInstant(change.at),end,policy.changeTemplate,
        {previousStartUtc:change.previous.startUtc,previousEndUtc:change.previous.endUtc,previousTimeZone:change.previous.timezone,
          previousStartLocal:formatEventLocal(change.previous.startUtc,change.previous.timezone,destination.locale),
          previousEndLocal:formatEventLocal(change.previous.endUtc,change.previous.timezone,destination.locale),cancelled:o.state==='cancelled'});
    }
  }
  return result;
}
