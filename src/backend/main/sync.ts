import {snapshotZoomInput} from '../providers/zoom/snapshotZoomInput.js';
import {parseAcceptedPendingSnapshot} from './pendingSnapshot.js';
import {scopeFields,parseInstant} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext,SessionChangePublisher} from '../../index.js';
import type {ProviderSessionRef,ProviderSnapshot,SessionProvider} from '../../contracts/provider.js';
import {Session,SessionOccurrence,SessionReminderAudience,SessionSyncCheckpoint} from '../../shapes/models.js';
import {unpreparedReminderGeneration} from './occurrenceReminders.js';
import {deriveProviderRegistrationMode} from './registryCoverage.js';
import {MainSessionStore,SessionProcessCoordinator,mainScope,sessionSchedulePath,identifier,type MainSessionBinding} from './context.js';
import {ZoomApiError,isMissingZoomMeeting} from '../providers/zoom/ZoomHttp.js';

export type MainSyncResult={state:'synced';sessionId:string;revision:string}|
  {state:'mapping-review';sessionId:string;missingProviderOccurrenceIds:string[]};
export interface MainSyncOptions {auditMs:number;publisher:SessionChangePublisher;now?:()=>Date}
interface Change {id:string;revision?:string}
interface ProjectionOptions {accepted?:boolean;providerMissing:boolean}

/** Capture plain caller data before admission/queue awaits; reject accessors without evaluating them. */
function submitted<T>(value:T):T {
  const copy=snapshotZoomInput(value);
  const freeze=(item:unknown):void=>{
    if(item&&typeof item==='object'){for(const child of Object.values(item))freeze(child);Object.freeze(item);}
  };
  freeze(copy);return copy;
}
function submittedRef(reference:ProviderSessionRef):ProviderSessionRef {
  const ref=submitted(reference);identifier(ref.connectionId);identifier(ref.providerSessionId);
  if(ref.providerOccurrenceId!==undefined)identifier(ref.providerOccurrenceId);return ref;
}
const modeUnconfirmed:()=>never=()=>{throw new Error('Session provider mode projection unconfirmed');};
function confirmProjectedMode(value:unknown,expected:{sessionId:string;organizationId:string;applicationId:string;environmentId:string;connectionId:string;providerSessionId:string;revision:string;mode:ReturnType<typeof deriveProviderRegistrationMode>}):void {
  if(value===null||value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))modeUnconfirmed();
  let id:unknown,organizationId:unknown,applicationId:unknown,environmentId:unknown,branchId:unknown,connectionId:unknown,providerSessionId:unknown,revision:unknown,mode:unknown;
  try{
    id=Reflect.get(value,'id');organizationId=Reflect.get(value,'organizationId');applicationId=Reflect.get(value,'applicationId');environmentId=Reflect.get(value,'environmentId');branchId=Reflect.get(value,'branchId');
    const connection=Reflect.get(value,'connection');
    if(typeof connection==='object'&&connection!==null&&!Array.isArray(connection))connectionId=Reflect.get(connection,'id');
    providerSessionId=Reflect.get(value,'providerSessionId');revision=Reflect.get(value,'revision');mode=Reflect.get(value,'providerRegistrationMode');
  }catch{modeUnconfirmed();}
  if(id!==expected.sessionId||organizationId!==expected.organizationId||applicationId!==expected.applicationId||environmentId!==expected.environmentId||branchId!=='main'||connectionId!==expected.connectionId||providerSessionId!==expected.providerSessionId||revision!==expected.revision||mode!==expected.mode)modeUnconfirmed();
}
function submittedSnapshot(value:ProviderSnapshot):ProviderSnapshot {
  const snapshot=submitted(value),ref=submittedRef(snapshot.ref);
  // Validate shared snapshot fields on private plain data. The public operation
  // separately binds its actual optional occurrence and cancellation scope.
  const series={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId};
  parseAcceptedPendingSnapshot(JSON.stringify({...snapshot,ref:series}),series);
  return snapshot;
}

/** Current provider reads commit domain projections directly, serialized in this runtime. */
export class MainSessionSyncService extends MainSessionStore {
  readonly now:()=>Date;
  constructor(binding:MainSessionBinding,readonly provider:SessionProvider,readonly coordinator:SessionProcessCoordinator,readonly options:MainSyncOptions){
    super(binding);if(!Number.isFinite(options.auditMs)||options.auditMs<=0)throw new TypeError('Explicit positive audit interval required');
    this.now=options.now??(()=>new Date());
  }
  private ids(ctx:AuthorizedMainContext,ref:ProviderSessionRef){const key=JSON.stringify([ref.connectionId,ref.providerSessionId]);
    return {sessionId:this.id(ctx,'session',key),checkpointId:this.id(ctx,'session-sync',key)};}
  /** Graph only. Never call a provider, publisher or another schedule boundary inside. */
  private graph<T>(ctx:AuthorizedMainContext,ref:ProviderSessionRef,operation:()=>Promise<T>):Promise<T>{
    const path=sessionSchedulePath(ctx,ref.connectionId,this.ids(ctx,ref).sessionId);
    return this.coordinator.runSchedule([path],async()=>{
      await this.check(ctx,'write');
      const connection=await this.connection(ctx,ref.connectionId);
      if(!connection||connection.health==='disconnected')throw new Error('Connection not granted');
      return operation();
    });
  }
  /** Serialize provider reads per series, then reserve that series for graph projection. */
  private async serialized<T>(ctx:AuthorizedMainContext,ref:ProviderSessionRef,operation:(changes:Change[])=>Promise<T>):Promise<T>{
    const changes:Change[]=[];
    try{return await this.coordinator.run(this.key(ctx,'sync',JSON.stringify([ref.connectionId,ref.providerSessionId])),()=>operation(changes));}
    finally{
      const coalesced=new Map(changes.map(change=>[change.id,change]));
      for(const change of coalesced.values())await this.changed(ctx,this.options.publisher,change.id,change.revision);
    }
  }
  async reconcile(context:AuthorizedMainContext,reference:ProviderSessionRef):Promise<MainSyncResult>{
    const ref=submittedRef(reference);
    if(ref.providerOccurrenceId)throw new TypeError('Reconcile the series using returned occurrences');
    const ctx=await this.admit(context,'write');
    return this.serialized(ctx,ref,async changes=>{
      if(!await this.connection(ctx,ref.connectionId))throw new Error('Connection not granted');
      let snapshot:ProviderSnapshot;
      try{snapshot=await this.provider.read(ctx,ref);}
      catch(error){
        await this.recordFailedRead(ctx,ref,error,changes);
        throw error;
      }
      return this.graph(ctx,ref,()=>this.commitUnlocked(ctx,ref,snapshot,changes,'provider-read'));
    });
  }
  /** Persist a missing-meeting result from another admitted provider operation. */
  async recordMissingMeeting(context:AuthorizedMainContext,reference:ProviderSessionRef,error:ZoomApiError):Promise<void>{
    if(!isMissingZoomMeeting(error))throw new TypeError('Zoom missing-meeting response required');
    const ref=submittedRef(reference);
    if(ref.providerOccurrenceId)throw new TypeError('Expected a whole meeting lookup');
    const ctx=await this.admit(context,'write');
    await this.serialized(ctx,ref,changes=>this.recordFailedRead(ctx,ref,error,changes));
  }
  private async recordFailedRead(ctx:AuthorizedMainContext,ref:ProviderSessionRef,error:unknown,changes:Change[]):Promise<void>{
    let next=this.now().getTime()+this.options.auditMs;
    if(error instanceof ZoomApiError&&error.retryAfter){const numeric=Number(error.retryAfter),retry=Number.isFinite(numeric)&&numeric>=0?
      this.now().getTime()+numeric*1000:Date.parse(error.retryAfter);if(Number.isFinite(retry))next=Math.max(next,retry);}
    await this.graph(ctx,ref,async()=>{
      const {sessionId,checkpointId}=this.ids(ctx,ref),scope=scopeFields(ctx);
      await SessionSyncCheckpoint.create({...scope,connection:{id:ref.connectionId},session:{id:sessionId},providerSessionId:ref.providerSessionId}).withId(checkpointId).exec(this.binding.dataset);
      // Preserve pendingSnapshot: empty means a coherent last complete projection;
      // nonempty means a prior local projection may still be incomplete.
      const readCheckpoint=()=>SessionSyncCheckpoint.selectAll()
        .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      const current=await readCheckpoint();
      const providerMissing=isMissingZoomMeeting(error)||current?.state==='provider-missing';
      const state=providerMissing?'provider-missing':current?.state==='mapping-review'?'mapping-review':'retry-needed';
      // Invalidate roster reads that began before a missing-and-restored cycle.
      const generation=providerMissing&&current?.state!=='provider-missing'?(current?.generation??0)+1:undefined;
      if(generation!==undefined&&(!Number.isSafeInteger(generation)||generation<1))throw new Error('Invalid sync checkpoint generation');
      // Mapping proposals have not been accepted and cannot be used to recover a deleted meeting.
      const discardProposal=providerMissing&&current?.state==='mapping-review';
      const writeCheckpoint=()=>SessionSyncCheckpoint.update({state,nextAuditAt:new Date(next),
        ...(discardProposal?{pendingSnapshot:''}:{}),...(generation===undefined?{}:{generation})})
        .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const confirmedMissingHold=async()=>{
        const saved=await readCheckpoint();
        return saved?.state==='provider-missing'&&saved.connection?.id===ref.connectionId&&saved.session?.id===sessionId&&
          saved.providerSessionId===ref.providerSessionId&&(!discardProposal||!saved.pendingSnapshot)&&
          (generation===undefined||saved.generation===generation);
      };
      await writeCheckpoint();
      if(providerMissing&&!await confirmedMissingHold()){
        await writeCheckpoint();
        if(!await confirmedMissingHold())throw new Error('Zoom missing-meeting hold could not be confirmed');
      }
      changes.push({id:sessionId});
    });
  }
  /** Also repairs a locally failed projection of a provider mutation already confirmed. */
  async applyConfirmed(context:AuthorizedMainContext,snapshot:ProviderSnapshot):Promise<MainSyncResult>{
    const copy=submittedSnapshot(snapshot);
    const ctx=await this.admit(context,'write');
    return this.serialized(ctx,copy.ref,async changes=>{
      if(!await this.connection(ctx,copy.ref.connectionId))throw new Error('Connection not granted');
      return this.graph(ctx,copy.ref,()=>this.commitUnlocked(ctx,copy.ref,copy,changes,'confirmed-snapshot'));
    });
  }
  /** An acknowledged DELETE is positive cancellation evidence; a later 404 alone is not. */
  async applyCancellation(context:AuthorizedMainContext,reference:ProviderSessionRef,scope:'series'|'occurrence',value:ProviderSnapshot):Promise<MainSyncResult>{
    const ref=submittedRef(reference),snapshot=submittedSnapshot(value);
    // The durable evidence and requested delta must denote the same acknowledged DELETE.
    // Validate before even repairing/replacing any prior checkpoint evidence.
    if((scope!=='series'&&scope!=='occurrence')||snapshot.cancelled!==true||
      identifier(snapshot.ref.connectionId)!==identifier(ref.connectionId)||identifier(snapshot.ref.providerSessionId)!==identifier(ref.providerSessionId)||
      (scope==='series'&&(ref.providerOccurrenceId!==undefined||snapshot.ref.providerOccurrenceId!==undefined))||
      (scope==='occurrence'&&(identifier(ref.providerOccurrenceId)!==snapshot.ref.providerOccurrenceId)))throw new TypeError('Confirmed cancellation target and scope must match');
    const series={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId};
    const ctx=await this.admit(context,'write');
    return this.serialized(ctx,series,async changes=>{
      if(!await this.connection(ctx,ref.connectionId))throw new Error('Connection not granted');
      return this.graph(ctx,series,async()=>{
        if(scope==='series')return this.commitUnlocked(ctx,series,{...snapshot,ref:series},changes,'confirmed-cancellation');
        const local:Change[]=[];
        // A target-only delta cannot certify earlier partial peer/title writes as coherent.
        const providerMissing=await this.repairAcceptedProjectionUnlocked(ctx,series,local);
        const result=await this.cancelOccurrenceUnlocked(ctx,ref,snapshot,local,providerMissing);
        changes.push(...local);return result;
      });
    });
  }
  /** Caller owns the schedule boundary; acknowledged snapshot uses the existing ProviderSnapshot encoding. */
  private async cancelOccurrenceUnlocked(ctx:AuthorizedMainContext,ref:ProviderSessionRef,snapshot:ProviderSnapshot,changes:Change[],providerMissing:boolean):Promise<MainSyncResult>{
    const series={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId},{sessionId,checkpointId}=this.ids(ctx,series),s=scopeFields(ctx);
    await SessionSyncCheckpoint.create({...s,connection:{id:ref.connectionId},session:{id:sessionId},providerSessionId:ref.providerSessionId}).withId(checkpointId).exec(this.binding.dataset);
    await SessionSyncCheckpoint.update({state:providerMissing?'provider-missing':'syncing',pendingSnapshot:JSON.stringify(snapshot)})
      .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
    try{
      await Session.create({...s,connection:{id:ref.connectionId},providerSessionId:ref.providerSessionId,syncCheckpoint:{id:checkpointId}}).withId(sessionId).exec(this.binding.dataset);
      const existing=await SessionOccurrence.selectAll().where(p=>p.session.equals({id:sessionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const known=existing.find(item=>item.providerOccurrenceId===ref.providerOccurrenceId),id=known?.id??this.id(ctx,'occurrence',sessionId+'|'+ref.providerOccurrenceId);
      if(!known){
        const before=snapshot.occurrences.find(item=>item.providerOccurrenceId===ref.providerOccurrenceId);
        await SessionOccurrence.create({...s,session:{id:sessionId},providerOccurrenceId:ref.providerOccurrenceId!,reminderGeneration:unpreparedReminderGeneration,
          startUtc:parseInstant(before?.startUtc??snapshot.common.startUtc),endUtc:parseInstant(before?.endUtc??snapshot.common.endUtc),timezone:snapshot.common.timezone}).withId(id).exec(this.binding.dataset);
      }
      await SessionOccurrence.update({state:'cancelled',revision:snapshot.revision,lastSyncedAt:this.now()})
        .where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      await Session.update({revision:snapshot.revision}).where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      // Projection is coherent, but remaining series truth still needs its normal audit.
      await SessionSyncCheckpoint.update({state:providerMissing?'provider-missing':'retry-needed',pendingSnapshot:'',nextAuditAt:this.now()})
        .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      changes.push({id:sessionId,revision:snapshot.revision});
      return {state:'synced',sessionId,revision:snapshot.revision};
    }catch(error){await this.failedProjectionUnlocked(ctx,checkpointId,providerMissing);throw error;}
  }
  /** Every projection/delta repairs accepted incomplete work before replacing its evidence.
   * The caller buffers changes until its complete requested operation succeeds.
   */
  private async repairAcceptedProjectionUnlocked(ctx:AuthorizedMainContext,ref:ProviderSessionRef,changes:Change[],acceptMissingRecovery=true):Promise<boolean>{
    const {checkpointId}=this.ids(ctx,ref);
    let checkpoint=await SessionSyncCheckpoint.selectAll().where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(checkpoint?.state==='syncing'&&checkpoint.pendingSnapshot){
      // Both series and schedule boundaries are held: under the one-process contract
      // this is quiescent interrupted work, not another supported active writer.
      if(checkpoint.connection.id!==ref.connectionId||checkpoint.providerSessionId!==ref.providerSessionId)throw new Error('Pending projection checkpoint binding invalid');
      parseAcceptedPendingSnapshot(checkpoint.pendingSnapshot,ref);
      const original=checkpoint.pendingSnapshot;
      await SessionSyncCheckpoint.update({state:'retry-needed'}).where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      checkpoint=await SessionSyncCheckpoint.selectAll().where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(checkpoint?.state!=='retry-needed'||checkpoint.pendingSnapshot!==original)throw new Error('Interrupted projection transition unconfirmed');
    }
    const providerMissing=checkpoint?.state==='provider-missing';
    if(providerMissing&&!acceptMissingRecovery)throw new ZoomApiError(404,'meeting-not-found');
    if(checkpoint&&(checkpoint.state==='retry-needed'||providerMissing)&&checkpoint.pendingSnapshot){
      if(checkpoint.connection.id!==ref.connectionId||checkpoint.providerSessionId!==ref.providerSessionId)throw new Error('Pending projection checkpoint binding invalid');
      const pending=parseAcceptedPendingSnapshot(checkpoint.pendingSnapshot,ref);
      try{
        if(pending.cancelled&&pending.ref.providerOccurrenceId)await this.cancelOccurrenceUnlocked(ctx,pending.ref,pending,changes,providerMissing);
        else await this.projectUnlocked(ctx,{connectionId:ref.connectionId,providerSessionId:ref.providerSessionId},pending,changes,{accepted:true,providerMissing});
      }catch(error){
        try{await SessionSyncCheckpoint.update({state:providerMissing?'provider-missing':'retry-needed',pendingSnapshot:checkpoint.pendingSnapshot})
          .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);}catch{/* Preserve original repair failure. */}
        throw error;
      }
    }
    return providerMissing;
  }
  /** Complete accepted repair and current proposal together; readers cannot see intermediate state. */
  private async commitUnlocked(ctx:AuthorizedMainContext,ref:ProviderSessionRef,snapshot:ProviderSnapshot,changes:Change[],
    evidence:'provider-read'|'confirmed-snapshot'|'confirmed-cancellation'):Promise<MainSyncResult>{
    const local:Change[]=[];
    const providerMissing=await this.repairAcceptedProjectionUnlocked(ctx,ref,local,evidence!=='confirmed-snapshot');
    const result=await this.projectUnlocked(ctx,ref,snapshot,local,{providerMissing});
    changes.push(...local);return result;
  }
  /** Caller owns the schedule boundary. accepted=true applies only to a validated incomplete projection. */
  private async projectUnlocked(ctx:AuthorizedMainContext,ref:ProviderSessionRef,snapshot:ProviderSnapshot,changes:Change[],{accepted=false,providerMissing}:ProjectionOptions):Promise<MainSyncResult>{
    if(snapshot.ref.connectionId!==ref.connectionId||snapshot.ref.providerSessionId!==ref.providerSessionId)throw new Error('Provider snapshot scope mismatch');
    const {sessionId,checkpointId}=this.ids(ctx,ref),scope=scopeFields(ctx);
    const existing=await SessionOccurrence.selectAll().where(p=>p.session.equals({id:sessionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
    const incoming=snapshot.occurrences.length?snapshot.occurrences:[{providerOccurrenceId:'single',startUtc:snapshot.common.startUtc,
      endUtc:snapshot.common.endUtc,cancelled:snapshot.cancelled}];
    const incomingIds=new Set(incoming.map(value=>value.providerOccurrenceId));
    const missing=existing.filter(value=>value.state!=='cancelled'&&!incomingIds.has(value.providerOccurrenceId));
    const novel=incoming.filter(value=>!existing.some(old=>old.providerOccurrenceId===value.providerOccurrenceId));
    await SessionSyncCheckpoint.create({...scope,connection:{id:ref.connectionId},session:{id:sessionId},providerSessionId:ref.providerSessionId})
      .withId(checkpointId).exec(this.binding.dataset);
    if(!accepted&&missing.length&&novel.length&&!snapshot.cancelled){
      await SessionSyncCheckpoint.update({state:'mapping-review',pendingSnapshot:JSON.stringify(snapshot),
        nextAuditAt:new Date(this.now().getTime()+this.options.auditMs)})
        .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      changes.push({id:sessionId});
      return {state:'mapping-review',sessionId,missingProviderOccurrenceIds:missing.map(value=>value.providerOccurrenceId)};
    }
    await SessionSyncCheckpoint.update({state:providerMissing?'provider-missing':'syncing',pendingSnapshot:JSON.stringify(snapshot)})
      .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
    try{
      await Session.create({...scope,connection:{id:ref.connectionId},providerSessionId:ref.providerSessionId,syncCheckpoint:{id:checkpointId}})
        .withId(sessionId).exec(this.binding.dataset);
      for(const occurrence of incoming){
        const prior=existing.find(old=>old.providerOccurrenceId===occurrence.providerOccurrenceId);
        const id=prior?.id??this.id(ctx,'occurrence',sessionId+'|'+occurrence.providerOccurrenceId);
        await SessionOccurrence.create({...scope,session:{id:sessionId},providerOccurrenceId:occurrence.providerOccurrenceId,
          ...(prior?{}:{reminderGeneration:unpreparedReminderGeneration})}).withId(id).exec(this.binding.dataset);
        await SessionOccurrence.update({startUtc:parseInstant(occurrence.startUtc),endUtc:parseInstant(occurrence.endUtc),timezone:snapshot.common.timezone,
          revision:snapshot.revision,state:snapshot.cancelled||occurrence.cancelled?'cancelled':'scheduled',lastSyncedAt:this.now()})
          .where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      }
      for(const old of missing)await SessionOccurrence.update({state:'cancelled',revision:snapshot.revision,lastSyncedAt:this.now()})
        .where(p=>p.equals({id:old.id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const providerRegistrationMode=deriveProviderRegistrationMode(snapshot);
      await Session.update({title:snapshot.common.title,description:snapshot.common.description??'',kind:snapshot.common.kind,
        timezone:snapshot.common.timezone,revision:snapshot.revision,providerRegistrationMode})
        .where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const projected=await Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      confirmProjectedMode(projected,{sessionId,organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,connectionId:ref.connectionId,providerSessionId:ref.providerSessionId,revision:snapshot.revision,mode:providerRegistrationMode});
      if(providerMissing&&!accepted&&!snapshot.cancelled)await this.requireRegistryRefresh(ctx,sessionId);
      await SessionSyncCheckpoint.update({state:accepted&&providerMissing?'provider-missing':'synced',pendingSnapshot:'',nextAuditAt:new Date(this.now().getTime()+this.options.auditMs)})
        .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      changes.push({id:sessionId,revision:snapshot.revision});
      return {state:'synced',sessionId,revision:snapshot.revision};
    }catch(error){await this.failedProjectionUnlocked(ctx,checkpointId,providerMissing);throw error;}
  }
  private async requireRegistryRefresh(ctx:AuthorizedMainContext,sessionId:string):Promise<void>{
    // A restored meeting may have the same dates and revision but different personal links.
    const audienceId=this.id(ctx,'reminder-audience',sessionId);
    const readAudience=()=>SessionReminderAudience.selectAll()
      .where(p=>p.equals({id:audienceId}).and(mainScope(p,ctx)).and(p.session.equals({id:sessionId}))).one().exec(this.binding.dataset);
    const current=await readAudience();
    if(!current?.enabled||current.audienceSource!=='provider-registry')return;
    await SessionReminderAudience.update({health:'repair-required',registryRefreshEvidence:'',registryRefreshEpoch:''})
      .where(p=>p.equals({id:audienceId}).and(mainScope(p,ctx)).and(p.session.equals({id:sessionId}))).exec(this.binding.dataset);
    const held=await readAudience();
    if(held?.health!=='repair-required'||held.registryRefreshEvidence||held.registryRefreshEpoch)throw new Error('Restored meeting roster hold could not be confirmed');
  }
  private async failedProjectionUnlocked(ctx:AuthorizedMainContext,checkpointId:string,providerMissing:boolean):Promise<void>{
    try{await SessionSyncCheckpoint.update({state:providerMissing?'provider-missing':'retry-needed',nextAuditAt:new Date(this.now().getTime()+this.options.auditMs)})
      .where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).exec(this.binding.dataset);}
    catch{/* Keep the original failure and the nonempty pending snapshot visible. */}
  }
  async resolveOccurrenceMapping(context:AuthorizedMainContext,occurrenceId:string,newProviderOccurrenceId:string,expectedRevision:string):Promise<MainSyncResult>{
    identifier(occurrenceId);identifier(newProviderOccurrenceId);identifier(expectedRevision);
    const ctx=await this.admit(context,'write');
    const occurrence=await SessionOccurrence.selectAll().where(p=>p.equals({id:occurrenceId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    const sessionId=occurrence?.session?.id;
    if(!sessionId)throw new Error('Occurrence not found');
    const checkpoint=await SessionSyncCheckpoint.selectAll().where(p=>p.session.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!checkpoint?.connection?.id)throw new Error('No occurrence mapping review pending');
    const initial={connectionId:checkpoint.connection.id,providerSessionId:checkpoint.providerSessionId};
    if(this.ids(ctx,initial).sessionId!==sessionId)throw new Error('Occurrence mapping binding changed');
    await this.serialized(ctx,initial,changes=>this.graph(ctx,initial,async()=>{
      const old=await SessionOccurrence.selectAll().where(p=>p.equals({id:occurrenceId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(old?.session?.id!==sessionId)throw new Error('Occurrence not found');
      const current=await SessionSyncCheckpoint.selectAll().where(p=>p.session.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(current?.state!=='mapping-review'||current.connection.id!==initial.connectionId||current.providerSessionId!==initial.providerSessionId)throw new Error('No occurrence mapping review pending');
      const pending=JSON.parse(current.pendingSnapshot) as ProviderSnapshot;
      if(pending.revision!==expectedRevision||!pending.occurrences.some(value=>value.providerOccurrenceId===newProviderOccurrenceId)||
        pending.occurrences.some(value=>value.providerOccurrenceId===old.providerOccurrenceId))throw new Error('Mapping preview changed');
      const duplicate=await SessionOccurrence.selectAll().where(p=>p.session.equals({id:old.session.id}).and(mainScope(p,ctx))
        .and(p.providerOccurrenceId.equals(newProviderOccurrenceId))).one().exec(this.binding.dataset);
      if(duplicate&&duplicate.id!==old.id)throw new Error('Provider occurrence already mapped');
      await SessionOccurrence.update({providerOccurrenceId:newProviderOccurrenceId}).where(p=>p.equals({id:old.id}).and(mainScope(p,ctx))
        .and(p.providerOccurrenceId.equals(old.providerOccurrenceId))).exec(this.binding.dataset);
      changes.push({id:old.id});
    }));
    return this.reconcile(ctx,initial);
  }
  async audit(context:AuthorizedMainContext):Promise<number>{
    const ctx=await this.admit(context,'read'),now=this.now();
    const rows=await SessionSyncCheckpoint.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset);
    let count=0;for(const row of rows){if(row.nextAuditAt>now)continue;
      try{await this.reconcile(ctx,{connectionId:row.connection.id,providerSessionId:row.providerSessionId});count++;}
      catch{/* keep last-known data; the next audit retries this domain checkpoint */}
    }return count;
  }
}
