import {vi} from 'vitest';
import {deliveryKey,type DeliveryHistoryPort,type DeliveryRecord,type DeliveryAttemptStart,type DeliveryObservation,type RuntimeContext} from '@linked.cm/notifications';
import {SimpleNotificationDispatcher,SimpleNotificationWorker,type SimpleDeliveryRequest} from '@linked.cm/notifications/runtime';
import type {ReminderSnapshot,ReminderScheduleObservation,ReminderDomainReader} from '../src/backend/reminders/types.js';
import {SessionReminderWorkSource} from '../src/backend/reminders/SessionReminderWorkSource.js';
import {SessionProcessCoordinator} from '../src/backend/main/context.js';
export const ctx={organizationId:'org',applicationId:'app',environmentId:'test',branchId:'main' as const,actorId:'automation'};
export const now='2026-11-01T17:30:00.000Z',routes={baseUrl:'https://app.example.test'};
export function snapshot():ReminderSnapshot{return {
 occurrence:{id:'occ-a',sessionId:'series-a',connectionId:'connection',providerSessionId:'provider-session',title:'Community call',
 startUtc:'2026-11-01T18:00:00.000Z',endUtc:'2026-11-01T19:00:00.000Z',timezone:'America/New_York',revision:'r1',state:'scheduled',syncState:'synced'},
 personId:'person-a',registrations:[{id:'reg-a',personId:'person-a',revision:'reg-r1',state:'approved',operationState:'ready',coverageScope:'occurrence',coveredOccurrenceIds:['occ-a']}],
 destinations:['email','ios','android'].map((kind)=>({id:'dest-'+kind,applicationId:'app',personId:'person-a',channel:kind==='email'?'email':'push',locale:'en',enabled:true,verified:true,permission:'granted' as const,privateReference:'opaque:'+kind})),
 policy:{revision:'policy-r1',enabled:true,offsetsMinutes:[30],channels:['email','push'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'},
};}
export class History implements DeliveryHistoryPort {
 constructor(readonly rows:DeliveryRecord[]=[]){ }
 async read(_ctx:RuntimeContext,key:string){return structuredClone(this.rows.filter(row=>row.key===key));}
 async find(){return [];}
 async begin(_ctx:RuntimeContext,value:DeliveryAttemptStart){const row={...value,outcome:'attempting' as const};this.rows.push(row);return structuredClone(row);}
 async observe(_ctx:RuntimeContext,id:string,value:DeliveryObservation){Object.assign(this.rows.find(row=>row.attemptId===id)!,value);}
}
export function fixture(){
 const state={snapshots:[snapshot()],observations:[] as ReminderScheduleObservation[],time:now};
 const history=new History(),coordinator=new SessionProcessCoordinator();
 const reader:ReminderDomainReader={admit:vi.fn(async value=>{if(JSON.stringify(value)!==JSON.stringify(ctx))throw Error('denied');return {...ctx};}),
 read:vi.fn(async(_ctx,ids)=>structuredClone({snapshots:state.snapshots.filter(s=>!ids||ids.includes(s.occurrence.id)),observations:state.observations})),
 saveObservation:vi.fn(async(_ctx,value)=>{state.observations=state.observations.filter(o=>o.occurrenceId!==value.occurrenceId).concat(structuredClone(value));})};
 const clock=()=>new Date(state.time);
 let activeDispatcher:SimpleNotificationDispatcher|undefined;
 const source=():SessionReminderWorkSource=>{
  const work:SessionReminderWorkSource=new SessionReminderWorkSource({scope:ctx,reader,history,coordinator,routes,clock,
   previewHistoryEligibility:(context,input)=>(activeDispatcher??=runtime(work).dispatcher).checkHistoryEligibility(context,input)});
  return work;
 };
 const send=vi.fn(async()=>({state:'accepted' as const,acceptedAt:state.time}));let operation=0;
 const runtime=(work=source(),prepare?:()=>Promise<void>,enabled=true)=>{
 const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled,history,authorize:async c=>{await reader.admit(c);},
 current:work.current.bind(work),resolveDestination:work.resolveDestination.bind(work),provider:()=>({kind:'fixture',accountId:'account'}),
 attemptId:(_ctx,op)=>'attempt-'+op,operationId:()=>String(++operation),clock,
 deliver:async(_ctx,request:SimpleDeliveryRequest)=>{await prepare?.();await request.beforeSend();return send();}});
 activeDispatcher=dispatcher;
 const worker=new SimpleNotificationWorker({context:ctx,enabled,pollMs:1000,source:work,dispatcher,clock,onError:vi.fn()});
 return {dispatcher,worker};};
 return {state,reader,history,source,send,runtime};
}
export function accepted(input:Parameters<typeof deliveryKey>[0]):DeliveryRecord{return {key:deliveryKey(input),attemptId:'accepted-'+deliveryKey(input),operationId:'op',destinationId:input.destinationId!,sourceRevision:'old',providerKind:'fixture',providerAccountId:'account',attemptedAt:now,outcome:'accepted'};}
