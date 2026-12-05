import {deliveryKey,type DeliveryInput,type DeliveryRecord,type Destination,type NotificationWorkSource,type RuntimeContext} from '@linked.cm/notifications';
import {assertRuntimeScope,parseInstant} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext,SessionDeliveryPreview} from '../../index.js';
import type {ReminderBatch,ReminderScheduleObservation,SessionReminderWorkSourceOptions} from './types.js';
import {observeReminderSchedule,projectSessionReminders} from './projectSessionReminders.js';

const blocksWork=(record:DeliveryRecord):boolean=>['attempting','accepted','delivered','uncertain'].includes(record.outcome);

/** N3 consumes this source; constructing it creates no timer, queue, or external effect. */
export class SessionReminderWorkSource implements NotificationWorkSource {
  private readonly options:SessionReminderWorkSourceOptions;
  constructor(options:SessionReminderWorkSourceOptions){
    if(options.scope.branchId!=='main')throw new TypeError('Main reminder scope required');
    if(typeof options.previewHistoryEligibility!=='function')throw new TypeError('Actual dispatcher preview history eligibility is required');
    const {organizationId,applicationId,environmentId}=options.scope;
    this.options={...options,scope:Object.freeze({organizationId,applicationId,environmentId,branchId:'main'}),routes:Object.freeze({...options.routes})};
  }
  private now():string{return (this.options.clock?.()??new Date()).toISOString();}
  private async admit(value:RuntimeContext):Promise<AuthorizedMainContext>{
    const ctx={...value};assertRuntimeScope(ctx,this.options.scope);
    if(ctx.branchId!=='main')throw new TypeError('Main reminder context required');
    const admitted=await this.options.reader.admit(ctx);
    assertRuntimeScope(admitted,this.options.scope);
    if(admitted.branchId!=='main'||admitted.actorId!==ctx.actorId)throw new TypeError('Reminder admission changed the trusted context');
    return admitted;
  }
  private observations(batch:ReminderBatch,now:string):Map<string,ReminderScheduleObservation>{
    const previous=new Map<string,ReminderScheduleObservation>();
    for(const value of batch.observations){if(previous.has(value.occurrenceId))throw new Error('Ambiguous reminder schedule observation');previous.set(value.occurrenceId,value);}
    const result=new Map<string,ReminderScheduleObservation>();
    for(const snapshot of batch.snapshots){
      if(snapshot.scheduleComplete===false){
        const known=previous.get(snapshot.occurrence.id);if(known)result.set(snapshot.occurrence.id,known);
        continue;
      }
      const next=observeReminderSchedule(snapshot,previous.get(snapshot.occurrence.id),now),existing=result.get(next.occurrenceId);
      if(existing&&JSON.stringify(existing)!==JSON.stringify(next))throw new Error('Inconsistent reminder occurrence snapshots');
      result.set(next.occurrenceId,next);
    }
    return result;
  }
  private project(ctx:AuthorizedMainContext,batch:ReminderBatch,observations:Map<string,ReminderScheduleObservation>,now:string):DeliveryInput[]{
    const work=new Map<string,DeliveryInput>();
    for(const snapshot of batch.snapshots){
      const observation=observations.get(snapshot.occurrence.id);if(!observation)continue;
      for(const input of projectSessionReminders(ctx,snapshot,observation,[],{routes:this.options.routes,now})){
      const key=deliveryKey(input),existing=work.get(key);
      if(existing&&JSON.stringify(existing)!==JSON.stringify(input))throw new Error('Ambiguous reminder delivery');
      work.set(key,input);
      }
    }
    return [...work.values()];
  }
  private async unrecorded(ctx:AuthorizedMainContext,inputs:readonly DeliveryInput[]):Promise<DeliveryInput[]>{
    const history=this.options.history;
    if(inputs.length>1&&history.readMany){
      const keys=inputs.map(deliveryKey),requested=new Set(keys),blocked=new Set<string>();
      for(const record of await history.readMany(ctx,keys)){
        if(!requested.has(record.key))throw new Error('Reminder history returned an unrequested key');
        if(blocksWork(record))blocked.add(record.key);
      }
      return inputs.filter((_,index)=>!blocked.has(keys[index]!));
    }
    const result:DeliveryInput[]=[];
    for(const input of inputs){
      const rows=await history.read(ctx,deliveryKey(input));
      if(!rows.some(blocksWork))result.push(input);
    }
    return result;
  }
  async read(value:RuntimeContext,now:string,worker?:'due-only'):Promise<readonly DeliveryInput[]>{
    const ctx=await this.admit(value);const instant=parseInstant(now);
    return this.options.coordinator.run(JSON.stringify(['session-reminder-observation',this.options.scope]),async()=>{
      const reader=this.options.reader;
      const batch=worker==='due-only'&&reader.readForPlanning?await reader.readForPlanning(ctx):await reader.read(ctx);
      const observations=this.observations(batch,now);
      const projected=this.project(ctx,batch,observations,now);
      const inputs=worker==='due-only'?projected.filter(input=>parseInstant(input.dueAt)<=instant):projected;
      const deferred=new Set<string>();
      for(const observation of observations.values()){
        const previous=batch.observations.find(value=>value.occurrenceId===observation.occurrenceId);
        if(previous===observation)continue;
        if(worker==='due-only'&&reader.trySaveObservation){
          if(!await reader.trySaveObservation(ctx,observation))deferred.add(observation.occurrenceId);
        }else await reader.saveObservation(ctx,observation);
      }
      return this.unrecorded(ctx,inputs.filter(input=>!deferred.has(input.source.id)));
    });
  }
  /** N3 re-runs this after asynchronous preparation and at its beforeSend boundary. Never filters the active attempt. */
  async current(value:RuntimeContext,previous:DeliveryInput):Promise<DeliveryInput|null>{
    const ctx=await this.admit(value);assertRuntimeScope({...previous.scope,actorId:ctx.actorId},this.options.scope);
    const now=this.now(),batch=await this.options.reader.read(ctx,[previous.source.id]);
    return this.project(ctx,batch,this.observations(batch,now),now).find(input=>deliveryKey(input)===deliveryKey(previous))??null;
  }
  async resolveDestination(value:RuntimeContext,input:DeliveryInput):Promise<Destination|null>{
    const ctx=await this.admit(value);assertRuntimeScope({...input.scope,actorId:ctx.actorId},this.options.scope);
    const now=this.now(),batch=await this.options.reader.read(ctx,[input.source.id]);
    const current=this.project(ctx,batch,this.observations(batch,now),now).find(candidate=>deliveryKey(candidate)===deliveryKey(input));
    if(!current)return null;
    return this.destination(ctx,input,batch);
  }
  /** Shared pure destination binding used by dispatch resolution and preview. */
  private destination(ctx:AuthorizedMainContext,input:DeliveryInput,batch:ReminderBatch):Destination|null{
    const found=batch.snapshots.flatMap(snapshot=>snapshot.personId===input.recipientId?snapshot.destinations:[])
      .filter(destination=>destination.id===input.destinationId&&destination.personId===input.recipientId&&destination.channel===input.channel&&destination.applicationId===ctx.applicationId);
    if(found.length!==1)throw new Error('Ambiguous or missing reminder destination');
    const destination=found[0]!;
    if(typeof destination.privateReference!=='string'||!destination.privateReference.trim())return null;
    const {id,applicationId,personId,channel,privateReference,enabled,locale,permission}=destination;
    return {id,applicationId,personId,channel,privateReference,enabled,locale,permission};
  }
  /** Same projection/history rules, with zero writes, transport, or provider calls. */
  async preview(value:RuntimeContext,occurrenceId:string):Promise<SessionDeliveryPreview>{
    const ctx=await this.admit(value),now=this.now(),batch=await this.options.reader.read(ctx,[occurrenceId]);
    const projected=this.project(ctx,batch,this.observations(batch,now),now),inputs:DeliveryInput[]=[];
    for(const input of projected){
      if(this.destination(ctx,input,batch)!==null&&await this.options.previewHistoryEligibility(ctx,input)===null)inputs.push(input);
    }
    const byChannel:Record<string,number>=Object.create(null);for(const input of inputs)byChannel[input.channel]=(byChannel[input.channel]??0)+1;
    return {total:inputs.length,recipients:new Set(inputs.map(input=>input.recipientId)).size,byChannel,
      staleOccurrenceIds:[...new Set([...(batch.staleOccurrenceIds??[]),...batch.snapshots.filter(snapshot=>snapshot.occurrence.syncState!=='synced').map(snapshot=>snapshot.occurrence.id)])]};
  }
}
