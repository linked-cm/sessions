import type {RuntimeContext} from '@linked.cm/notifications';
import {NotificationModelProvider} from '@linked.cm/notifications/backend/models';
import {NotificationDestination,NotificationPreference,scopeFields} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../index.js';
import {MainSessionStore,mainScope,sessionSchedulePath,type SessionProcessCoordinator,type MainSessionBinding} from '../main/context.js';
import {parseAcceptedPendingSnapshot} from '../main/pendingSnapshot.js';
import {SessionConnection,Session,SessionOccurrence,SessionRegistration,SessionSyncCheckpoint,SessionReminderPolicy,SessionReminderSource} from '../../shapes/models.js';
import type {ReminderDomainReader,ReminderBatch,ReminderSnapshot,ReminderScheduleObservation,ReminderPolicy,ReminderOccurrence} from './types.js';

interface OccurrenceRow {id:string;session:{id:string};providerOccurrenceId:string;startUtc:Date;endUtc:Date;timezone:string;revision:string;state:string}
interface SessionRow {id:string;connection:{id:string};providerSessionId:string;title:string;categoryId?:string}
interface RegistrationRow {id:string;session:{id:string};personId:string;revision:string;state:string;operationState:string;coverageScope:string;coveredOccurrenceIds?:string[]}
interface DestinationRow {id:string;personId:string;channel:string;privateDestinationReference:string;locale:string;enabled:boolean;verified:boolean;permission:string;revokedAt?:Date}
interface PreferenceRow {personId:string;channel:string;enabled:boolean;language:string}
interface PolicyRow {id:string;connection:{id:string};session?:{id:string};revision:string;enabled:boolean;offsetsMinutes:number[];channels:string[];
  reminderTemplateKey:string;reminderTemplateVersion:string;changeTemplateKey:string;changeTemplateVersion:string;
  notifyChanges:boolean;lateGraceMinutes:number;expiryMinutesAfterStart:number;staleData:ReminderPolicy['staleData']}
interface ObservationRow {id:string;occurrence:{id:string};revision:string;scheduleFingerprint:string;changeId?:string;changeAt?:Date;
  startUtc:Date;endUtc:Date;timezone:string;state:string;title:string;
  previousStartUtc?:Date;previousEndUtc?:Date;previousTimezone?:string;previousState?:string;previousTitle?:string}
export interface GraphSessionReminderReaderOptions {
  /** The exact S3 coordinator used by sync commits in the one supervised process. */
  coordinator:SessionProcessCoordinator;
  /** A missing project stale-data decision disables sends; no universal outage rule is invented. */
  staleData?(ctx:AuthorizedMainContext,occurrence:Readonly<ReminderOccurrence>):ReminderPolicy['staleData']|undefined;
}

/** Fixed batch of scoped private-domain queries. No provider, queue, initialized marker, generation or CAS path. */
export class GraphSessionReminderReader extends MainSessionStore implements ReminderDomainReader {
  constructor(binding:MainSessionBinding,private readonly options:GraphSessionReminderReaderOptions){
    super(binding);
    if(!options.coordinator||typeof options.coordinator.run!=='function')throw new TypeError('Shared session schedule coordinator required');
    this.options=Object.freeze({...options});new NotificationModelProvider(binding);
  }
  override async admit(value:RuntimeContext,operation:'read'|'write'='read'):Promise<AuthorizedMainContext>{return super.admit(value,operation);}
  private observationId(ctx:AuthorizedMainContext,occurrenceId:string):string{return this.id(ctx,'session-reminder-schedule',occurrenceId);}
  async read(value:AuthorizedMainContext,occurrenceIds?:readonly string[]):Promise<ReminderBatch>{
    const ctx=await this.admit(value);
    if(occurrenceIds?.length===0)return {snapshots:[],observations:[]};
    const paths=occurrenceIds?await Promise.all(occurrenceIds.map(id=>this.occurrenceSchedulePath(ctx,id))):[];
    return this.options.coordinator.readSchedule(paths.length&&paths.every(path=>path!==undefined)?paths:[sessionSchedulePath(ctx)],
      ()=>this.readBatch(ctx,occurrenceIds));
  }
  async readForPlanning(ctx:AuthorizedMainContext):Promise<ReminderBatch>{
    return this.readBatch(await this.admit(ctx),undefined,true);
  }
  private async readBatch(ctx:AuthorizedMainContext,occurrenceIds?:readonly string[],advisory=false):Promise<ReminderBatch>{
    const [occurrences,sessions,registrations,policies,destinations,preferences,checkpoints,observed,disconnectedZoom]=await Promise.all([
      SessionOccurrence.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<OccurrenceRow[]>,
      Session.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<SessionRow[]>,
      SessionRegistration.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<RegistrationRow[]>,
      SessionReminderPolicy.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<PolicyRow[]>,
      NotificationDestination.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<DestinationRow[]>,
      NotificationPreference.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<PreferenceRow[]>,
      SessionSyncCheckpoint.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
      SessionReminderSource.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset) as unknown as Promise<ObservationRow[]>,
      SessionConnection.select(p=>[p.health]).where(p=>mainScope(p,ctx).and(p.providerKind.equals('zoom')).and(p.health.equals('disconnected'))).exec(this.binding.dataset),
    ]);
    const wanted=occurrenceIds?new Set(occurrenceIds):new Set(occurrences.map(o=>o.id));
    const bySession=new Map(sessions.map(s=>[s.id,s])),byOccurrence=new Map(occurrences.map(o=>[o.id,o]));
    const disconnectedZoomIds=new Set(disconnectedZoom.map(row=>row.id));
    const snapshots:ReminderSnapshot[]=[],observations:ReminderScheduleObservation[]=[],staleOccurrenceIds:string[]=[];
    for(const id of wanted){
      const o=byOccurrence.get(id);if(!o)continue; // A removed occurrence invalidates previously computed work.
      const session=bySession.get(o.session.id);
      if(!session){
        if(advisory)continue; // An advisory scan can straddle the first projection of an occurrence.
        throw new Error('Reminder session unavailable');
      }
      // A signed uninstall persists health=disconnected on the Zoom connection. Skip before snapshots or observations.
      if(disconnectedZoomIds.has(session.connection.id))continue;
      const checkpoint=checkpoints.filter(c=>c.session.id===session.id);
      if(checkpoint.length>1)throw new Error('Ambiguous session sync health');
      const rows=observed.filter(row=>row.id===this.observationId(ctx,id));
      if(rows.length>1)throw new Error('Ambiguous schedule observation');
      const row=rows[0];if(row){
        if(row.occurrence.id!==id)throw new Error('Schedule observation binding mismatch');
        const observation:ReminderScheduleObservation={occurrenceId:id,revision:row.revision,scheduleFingerprint:row.scheduleFingerprint,
          startUtc:row.startUtc.toISOString(),endUtc:row.endUtc.toISOString(),timezone:row.timezone,state:row.state,title:row.title};
        if(row.changeId){
          if(!row.changeAt||!row.previousStartUtc||!row.previousEndUtc||!row.previousTimezone||!row.previousState||row.previousTitle===undefined)throw new Error('Incomplete schedule change history');
          observation.change={id:row.changeId,at:row.changeAt.toISOString(),previous:{startUtc:row.previousStartUtc.toISOString(),
            endUtc:row.previousEndUtc.toISOString(),timezone:row.previousTimezone,state:row.previousState,title:row.previousTitle}};
        }
        observations.push(observation);
      }
      const syncState=checkpoint[0]?.state??'unknown';
      if(syncState!=='synced')staleOccurrenceIds.push(id);
      const incomplete=['syncing','retry-needed','provider-missing'].includes(syncState)&&!!checkpoint[0]?.pendingSnapshot;
      if(incomplete){
        const checkpointRow=checkpoint[0]!;
        if(checkpointRow.connection?.id!==session.connection.id||checkpointRow.providerSessionId!==session.providerSessionId)throw new Error('Pending schedule checkpoint binding mismatch');
        const pending=parseAcceptedPendingSnapshot(checkpointRow.pendingSnapshot,{connectionId:session.connection.id,providerSessionId:session.providerSessionId});
        if(!o.providerOccurrenceId?.trim())throw new Error('Canonical provider occurrence required for pending schedule evidence');
        const target=o.providerOccurrenceId;
        const cancelled=pending.cancelled&&(!pending.ref.providerOccurrenceId||pending.ref.providerOccurrenceId===target);
        const itemCancelled=pending.occurrences.some(item=>item.providerOccurrenceId===target&&item.cancelled);
        const removed=!pending.ref.providerOccurrenceId&&!(pending.occurrences.length?
          pending.occurrences.some(item=>item.providerOccurrenceId===target):target==='single');
        // Accepted cancellation/removal evidence must never revive a formerly active
        // reminder. Keep its stale warning; the completed projection owns change notices.
        if(cancelled||itemCancelled||removed)continue;
      }
      const complete=observations.find(value=>value.occurrenceId===id);
      // A first failed projection has no known complete schedule. Keep its warning,
      // but do not fabricate dates or turn incomplete fields into a baseline.
      if(incomplete&&!complete)continue;
      const known=incomplete?complete:undefined;
      const occurrence:ReminderOccurrence={id,title:known?.title??session.title,sessionId:session.id,connectionId:session.connection.id,providerSessionId:session.providerSessionId,
        startUtc:known?.startUtc??o.startUtc.toISOString(),endUtc:known?.endUtc??o.endUtc.toISOString(),timezone:known?.timezone??o.timezone,
        revision:known?.revision??o.revision,state:known?.state??o.state,syncState,...(session.categoryId?{categoryId:session.categoryId}:{})};
      const policyId=this.seriesReminderPolicyId(ctx,session.id);
      const policyRows=policies.filter(p=>p.id===policyId&&p.connection.id===session.connection.id&&p.session?.id===session.id);
      if(policyRows.length>1)throw new Error('Multiple reminder policies require organizer resolution');
      const p=policyRows[0],hostStaleData=this.options.staleData?.(ctx,occurrence);
      const staleData=p&&hostStaleData!==undefined?(p.staleData==='last-known'?hostStaleData:'suppress'):undefined;
      const policy:ReminderPolicy|undefined=p&&staleData!==undefined&&p.lateGraceMinutes!==undefined&&p.expiryMinutesAfterStart!==undefined?{
        revision:p.revision,enabled:p.enabled,offsetsMinutes:[...(p.offsetsMinutes??[])].sort((a,b)=>a-b),channels:[...(p.channels??[])].sort(),
        reminderTemplate:{key:p.reminderTemplateKey,version:p.reminderTemplateVersion},changeTemplate:{key:p.changeTemplateKey,version:p.changeTemplateVersion},
        notifyChanges:p.notifyChanges,lateGraceMinutes:p.lateGraceMinutes,expiryMinutesAfterStart:p.expiryMinutesAfterStart,staleData}:undefined;
      const regs=registrations.filter(r=>{const own=bySession.get(r.session.id);return own?.connection.id===session.connection.id&&own.providerSessionId===session.providerSessionId;});
      for(const personId of new Set(regs.map(r=>r.personId))){
        const ownRegs=regs.filter(r=>r.personId===personId).map(r=>{
          const covered=[...(r.coveredOccurrenceIds??[])];
          if(o.providerOccurrenceId&&covered.some(local=>{const alias=byOccurrence.get(local),aliasSession=alias&&bySession.get(alias.session.id);
            return alias?.providerOccurrenceId===o.providerOccurrenceId&&aliasSession?.connection.id===session.connection.id&&aliasSession.providerSessionId===session.providerSessionId;
          })&&!covered.includes(id))covered.push(id);
          return {id:r.id,personId,revision:r.revision,state:r.state,operationState:r.operationState,coverageScope:r.coverageScope,coveredOccurrenceIds:covered.sort()};
        }).sort((a,b)=>a.id.localeCompare(b.id));
        const ownDestinations=destinations.filter(d=>d.personId===personId).map(d=>{
          const choices=preferences.filter(p=>p.personId===personId&&p.channel===d.channel);
          if(choices.length>1)throw new Error('Ambiguous notification preference');
          const preference=choices[0];
          return {id:d.id,applicationId:ctx.applicationId,personId,channel:d.channel,privateReference:d.privateDestinationReference,
            locale:preference?.language||d.locale||'en',enabled:d.enabled&&(preference?.enabled??true),verified:d.verified,
            ...(d.revokedAt?{revokedAt:d.revokedAt.toISOString()}:{}),
            permission:(['granted','denied','unknown'].includes(d.permission)?d.permission:'unknown') as 'granted'|'denied'|'unknown'};
        }).sort((a,b)=>a.id.localeCompare(b.id));
        snapshots.push({personId,occurrence,scheduleComplete:!incomplete,...(policy?{policy}:{}),registrations:ownRegs,destinations:ownDestinations});
      }
      // Track schedule even before the first registrant, without inventing a recipient.
      if(!regs.length)snapshots.push({personId:'',occurrence,scheduleComplete:!incomplete,...(policy?{policy}:{}),registrations:[],destinations:[]});

    }
    return {snapshots,observations,staleOccurrenceIds};
  }
  async saveObservation(value:AuthorizedMainContext,observation:ReminderScheduleObservation):Promise<void>{
    const observationCopy=structuredClone(observation),ctx=await this.admit(value,'write');
    const path=await this.occurrenceSchedulePath(ctx,observationCopy.occurrenceId);
    return this.options.coordinator.runSchedule([path??sessionSchedulePath(ctx)],()=>this.saveCompleteObservation(ctx,observationCopy));
  }
  async trySaveObservation(value:AuthorizedMainContext,observation:ReminderScheduleObservation):Promise<boolean>{
    const copy=structuredClone(observation),ctx=await this.admit(value,'write');
    const path=await this.occurrenceSchedulePath(ctx,copy.occurrenceId);
    if(!path)return false;
    const saved=await this.options.coordinator.tryScheduleObservation(path,async()=>{
      await this.check(ctx,'write');
      const connectionId=path[4]!,sessionId=path[5]!;
      const occurrence=await SessionOccurrence.selectAll().where(p=>p.equals({id:copy.occurrenceId}).and(mainScope(p,ctx)).and(p.session.equals({id:sessionId}))).one().exec(this.binding.dataset);
      const session=await Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx)).and(p.connection.equals({id:connectionId}))).one().exec(this.binding.dataset);
      if(!occurrence||!session||occurrence.revision!==copy.revision||occurrence.state!==copy.state||occurrence.timezone!==copy.timezone||
        occurrence.startUtc.toISOString()!==copy.startUtc||occurrence.endUtc.toISOString()!==copy.endUtc||session.title!==copy.title)return false;
      const checkpoints=await SessionSyncCheckpoint.select(p=>[p.state,p.pendingSnapshot]).where(p=>mainScope(p,ctx).and(p.session.equals({id:sessionId}))).exec(this.binding.dataset);
      if(checkpoints.length>1||checkpoints.some(row=>['syncing','retry-needed','provider-missing'].includes(row.state)&&row.pendingSnapshot))return false;
      await this.saveCompleteObservation(ctx,copy);
      return true;
    });
    return saved===true;
  }
  private async saveCompleteObservation(ctx:AuthorizedMainContext,o:ReminderScheduleObservation):Promise<void>{
    const c=o.change;
    const fields={...scopeFields(ctx),occurrence:{id:o.occurrenceId},revision:o.revision,scheduleFingerprint:o.scheduleFingerprint,
      startUtc:new Date(o.startUtc),endUtc:new Date(o.endUtc),timezone:o.timezone,state:o.state,title:o.title,
      ...(c?{changeId:c.id,changeAt:new Date(c.at),previousStartUtc:new Date(c.previous.startUtc),previousEndUtc:new Date(c.previous.endUtc),
        previousTimezone:c.previous.timezone,previousState:c.previous.state,previousTitle:c.previous.title}:{})};
    const id=this.observationId(ctx,o.occurrenceId);
    await SessionReminderSource.create(fields).withId(id).exec(this.binding.dataset);
    await SessionReminderSource.update(fields).where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
    const saved=await SessionReminderSource.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!saved||saved.occurrence.id!==o.occurrenceId||saved.scheduleFingerprint!==o.scheduleFingerprint||saved.revision!==o.revision||
      saved.startUtc.toISOString()!==o.startUtc||saved.endUtc.toISOString()!==o.endUtc||saved.timezone!==o.timezone||saved.state!==o.state||saved.title!==o.title||
      (c&&(saved.changeId!==c.id||saved.changeAt.toISOString()!==c.at||saved.previousStartUtc.toISOString()!==c.previous.startUtc||
        saved.previousEndUtc.toISOString()!==c.previous.endUtc||saved.previousTimezone!==c.previous.timezone||saved.previousState!==c.previous.state||saved.previousTitle!==c.previous.title)))throw new Error('Schedule observation persistence unconfirmed');
  }
}
