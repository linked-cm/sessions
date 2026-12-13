import {snapshotZoomInput} from '../providers/zoom/snapshotZoomInput.js';
import {scopeFields} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext,SessionOperationStatus,SessionChangePublisher} from '../../index.js';
import type {ProviderSessionRef,ProviderSnapshot,SessionDraft,SessionEdit,EditScope,SessionProvider} from '../../contracts/provider.js';
import type {ZoomSettingsV1} from '../../contracts/zoom.js';
import {SessionCommandResult} from '../../shapes/models.js';
import {ZoomApiError,isMissingZoomMeeting} from '../providers/zoom/ZoomHttp.js';
import {validateZoomSettings} from '../providers/zoom/validateZoomSettings.js';
import {ZoomObservedConflict} from '../providers/zoom/ZoomConnector.js';
import type {RegistrationPrivateCodec} from '../registration/types.js';
import {MainSessionStore,SessionProcessCoordinator,digest,identifier,mainScope,sessionSchedulePath,type MainSessionBinding} from './context.js';
import type {MainSessionSyncService} from './sync.js';

export type MainZoomCommand={kind:'create';draft:SessionDraft<ZoomSettingsV1>}|
  {kind:'update';ref:ProviderSessionRef;edit:SessionEdit<ZoomSettingsV1>}|
  {kind:'cancel';ref:ProviderSessionRef;scope:EditScope};
interface CommandEnvelope {version:1;command:MainZoomCommand;commandHash:string;status:SessionOperationStatus;snapshot?:ProviderSnapshot}
function commandConnection(command:MainZoomCommand):string{
  return identifier(command.kind==='create'?command.draft.connectionId:command.ref.connectionId);
}
function readCommandEnvelope(codec:RegistrationPrivateCodec,id:string,actor:string,operationId:string,encrypted:string):CommandEnvelope {
  const value=codec.open<CommandEnvelope>(encrypted,id+'|'+actor);
  if(value.version!==1||value.status.actorId!==actor||value.status.operationId!==operationId)throw new Error('Command attribution mismatch');
  return value;
}
/** Read the existing protected ownership on old command rows, then verify exact scoped deletion. */
export async function eraseZoomCommandRecords(store:MainSessionStore,ctx:AuthorizedMainContext,connectionId:string,
  codec:RegistrationPrivateCodec):Promise<void>{
  const dataset=store.binding.dataset;
  const rows=await SessionCommandResult.selectAll().where(p=>mainScope(p,ctx)).exec(dataset);
  const targetIds:string[]=[];
  for(const row of rows){
    if(!row.encryptedResult)continue; // A failed first write only contains local operation metadata.
    const actor=identifier(row.actorId),operation=identifier(row.operationId);
    if(row.id!==store.id(ctx,'session-command-result',JSON.stringify([actor,operation])))throw new Error('Command attribution mismatch');
    const envelope=readCommandEnvelope(codec,row.id,actor,operation,row.encryptedResult);
    if(commandConnection(envelope.command)===connectionId)targetIds.push(row.id);
  }
  for(let index=0;index<targetIds.length;index+=100){
    const ids=targetIds.slice(index,index+100).map(id=>({id}));
    await SessionCommandResult.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(ids))).exec(dataset);
    const remaining=await SessionCommandResult.selectAll().where(p=>mainScope(p,ctx).and(p.oneOf(ids))).exec(dataset);
    if(!Array.isArray(remaining)||remaining.length)throw new Error('Command erasure unconfirmed');
  }
}
export interface MainCommandOptions {publisher:SessionChangePublisher;now?:()=>Date}
const canonical=(value:unknown):string=>{
  const sort=(item:unknown):unknown=>Array.isArray(item)?item.map(sort):item&&typeof item==='object'?
    Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,sort(value)])):item;
  return JSON.stringify(sort(value));
};
/** Domain evidence, not a command queue. An unresolved mutation is never automatically replayed. */
export class MainZoomCommandService extends MainSessionStore {
  private readonly observed=new Map<string,CommandEnvelope>();
  readonly now:()=>Date;
  constructor(binding:MainSessionBinding,readonly provider:SessionProvider<ZoomSettingsV1>,readonly sync:Pick<MainSessionSyncService,'reconcile'|'applyCancellation'>&Partial<Pick<MainSessionSyncService,'recordMissingMeeting'>>,
    readonly codec:RegistrationPrivateCodec,readonly coordinator:SessionProcessCoordinator,readonly options:MainCommandOptions){super(binding);this.now=options.now??(()=>new Date());}
  private async read(ctx:AuthorizedMainContext,operationId:string,requestedActor=ctx.actorId):Promise<CommandEnvelope|null>{
    if(requestedActor!==ctx.actorId&&ctx.actorId!==this.binding.automationActorId)throw new Error('Command recovery access denied');
    const id=this.id(ctx,'session-command-result',JSON.stringify([requestedActor,operationId]));
    const row=await SessionCommandResult.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.actorId.equals(requestedActor))).one().exec(this.binding.dataset);
    if(!row)return null;
    return readCommandEnvelope(this.codec,id,requestedActor,operationId,row.encryptedResult);
  }
  private async save(ctx:AuthorizedMainContext,envelope:CommandEnvelope):Promise<void>{
    await this.admit(ctx,'write');const actor=envelope.status.actorId;
    if(actor!==ctx.actorId&&ctx.actorId!==this.binding.automationActorId)throw new Error('Command recovery access denied');
    const id=this.id(ctx,'session-command-result',JSON.stringify([actor,envelope.status.operationId]));
    const connectionId=commandConnection(envelope.command);
    await this.coordinator.runSchedule([sessionSchedulePath(ctx,connectionId)],async()=>{
      await this.admit(ctx,'write');
      const connection=await this.connection(ctx,connectionId);
      if(!connection||connection.health==='disconnected')throw new ZoomApiError(409,'grant-disconnected');
      await SessionCommandResult.create({...scopeFields(ctx),actorId:actor,operationId:envelope.status.operationId}).withId(id).exec(this.binding.dataset);
      await SessionCommandResult.update({outcomeState:envelope.status.state,encryptedResult:this.codec.seal(envelope,id+'|'+actor)})
        .where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.actorId.equals(actor))).exec(this.binding.dataset);
      const saved=await this.read(ctx,envelope.status.operationId,actor);
      if(!saved||saved.commandHash!==envelope.commandHash||JSON.stringify(saved.status)!==JSON.stringify(envelope.status))throw new Error('Command evidence persistence unconfirmed');
    });
    await this.changed(ctx,this.options.publisher,id);
  }
  async status(context:AuthorizedMainContext,operationId:string):Promise<SessionOperationStatus>{
    const ctx=await this.admit(context,'read');identifier(operationId);
    const envelope=await this.read(ctx,operationId);if(!envelope)throw new Error('Command unavailable');
    const connection=await this.connection(ctx,commandConnection(envelope.command));
    if(!connection||connection.health==='disconnected')throw new ZoomApiError(409,'grant-disconnected');
    return envelope.status.state==='processing'?{...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'}:structuredClone(envelope.status);
  }
  async execute(context:AuthorizedMainContext,operationId:string,input:MainZoomCommand,projectedRevisionScope?:'series'):Promise<SessionOperationStatus>{
    const command=snapshotZoomInput(input),ctx=await this.admit(context,'write');identifier(operationId);
    if(command.kind==='create')validateZoomSettings(command.draft.providerSettings,true,true);
    else if(command.kind==='update'&&command.edit.providerSettings!==undefined)validateZoomSettings(command.edit.providerSettings,true);
    const key=this.key(ctx,'command',JSON.stringify([ctx.actorId,operationId])),commandHash=digest(canonical(command));
    const connectionId=commandConnection(command);
    return this.coordinator.run(key,()=>this.coordinator.run(this.key(ctx,'command-connection',connectionId),async()=>{
      const connection=await this.connection(ctx,connectionId);
      if(!connection||connection.health==='disconnected')throw new ZoomApiError(409,'grant-disconnected');
      let envelope=await this.read(ctx,operationId);
      if(envelope&&(envelope.commandHash!==commandHash||envelope.status.actorId!==ctx.actorId))throw new Error('Operation ID already used');
      if(envelope){
        if(envelope.status.state==='confirmed'||envelope.status.state==='mapping-review'||envelope.status.state==='failed')return structuredClone(envelope.status);
        const known=this.observed.get(key);if(known)envelope=structuredClone(known);
        if(envelope.snapshot)return this.project(ctx,envelope,key);
        if(command.kind!=='create'){try{await this.sync.reconcile(ctx,{connectionId:command.ref.connectionId,providerSessionId:command.ref.providerSessionId});}catch{/* unknown outcomes remain uncertain; no mutation is repeated */}}
        return envelope.status.state==='processing'?{...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'}:structuredClone(envelope.status);
      }
      envelope={version:1,command,commandHash,status:{operationId,actorId:ctx.actorId,requestedAt:this.now().toISOString(),state:'processing'}};
      await this.save(ctx,envelope); // no durable evidence -> zero external writes
      let result;
      try{
        await this.admit(ctx,'write');
        result=command.kind==='create'?await this.provider.create(ctx,command.draft):command.kind==='update'?
          await this.dispatchEdit(ctx,command,projectedRevisionScope):await this.provider.cancel(ctx,command.ref,command.scope);
      }catch(error){
        if(command.kind!=='create'&&isMissingZoomMeeting(error)){
          await this.sync.recordMissingMeeting?.(ctx,{connectionId:command.ref.connectionId,providerSessionId:command.ref.providerSessionId},error);
        }
        envelope.status=error instanceof ZoomObservedConflict?{...envelope.status,state:'failed',code:'conflict'}:
          error instanceof ZoomApiError&&error.status>=400&&error.status<500?{...envelope.status,state:'failed',code:error.status===401?'provider-disconnected':error.status===403?'access-denied':error.status===429?'uncertain-operation':'invalid-input'}:
          {...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'};
        await this.save(ctx,envelope);return structuredClone(envelope.status);
      }
      if(result.state==='uncertain'){
        envelope.status={...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'};
        await this.save(ctx,envelope);return structuredClone(envelope.status);
      }
      envelope.snapshot=structuredClone(result.value);
      envelope.status={...envelope.status,state:'uncertain',reason:'persistence-unconfirmed'};
      this.observed.set(key,structuredClone(envelope));
      return this.project(ctx,envelope,key);
    }));
  }
  private dispatchEdit(ctx:AuthorizedMainContext,{ref,edit}:Extract<MainZoomCommand,{kind:'update'}>,projectedRevisionScope?:'series'){
    if(edit.scope!=='occurrence'||projectedRevisionScope!=='series')return this.provider.update(ctx,ref,edit);
    // Normalize only the provider dispatch, so retrying a stored command keeps its original identity.
    return this.provider.update(ctx,ref,{...edit,expectedRevisionScope:'series'});
  }
  private async project(ctx:AuthorizedMainContext,envelope:CommandEnvelope,key:string):Promise<SessionOperationStatus>{
    const snapshot=envelope.snapshot;
    if(!snapshot)throw new Error('Confirmed provider snapshot missing');
    const command=envelope.command;
    if(snapshot.ref.connectionId!==commandConnection(command)||
      (command.kind!=='create'&&snapshot.ref.providerSessionId!==command.ref.providerSessionId)){
      delete envelope.snapshot;
      envelope.status={...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'};
      this.observed.delete(key);
      await this.save(ctx,envelope);
      return structuredClone(envelope.status);
    }
    // Persist the confirmed provider outcome before projecting local schedule records.
    try{await this.save(ctx,envelope);}
    catch(error){
      if(error instanceof ZoomApiError&&error.code==='grant-disconnected')this.observed.delete(key);
      throw error;
    }
    this.observed.delete(key);
    let result;
    try{result=envelope.command.kind==='cancel'?await this.sync.applyCancellation(ctx,envelope.command.scope==='series'?
      {connectionId:envelope.command.ref.connectionId,providerSessionId:envelope.command.ref.providerSessionId}:envelope.command.ref,envelope.command.scope,snapshot):
      await this.sync.reconcile(ctx,{connectionId:snapshot.ref.connectionId,providerSessionId:snapshot.ref.providerSessionId});}
    catch{return structuredClone(envelope.status);}
    envelope.status=result.state==='mapping-review'?{...envelope.status,state:'mapping-review',sessionId:result.sessionId,
      missingProviderOccurrenceIds:[...result.missingProviderOccurrenceIds]}:
      {...envelope.status,state:'confirmed',sessionId:result.sessionId,revision:result.revision};
    await this.save(ctx,envelope);this.observed.delete(key);
    return structuredClone(envelope.status);
  }
  /** Rebuild local projections from already-confirmed domain evidence after process restart. */
  async repair(context:AuthorizedMainContext):Promise<number>{
    const ctx=await this.admit(context,'write');
    if(ctx.actorId!==this.binding.automationActorId)throw new Error('Only the admitted background processor can recover command projections');
    const rows=await SessionCommandResult.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset);
    let repaired=0;
    for(const row of rows){
      const requestedActor=identifier(row.actorId),key=this.key(ctx,'command',JSON.stringify([requestedActor,row.operationId]));
      await this.coordinator.run(key,async()=>{
        const persisted=await this.read(ctx,row.operationId,requestedActor);if(!persisted||persisted.status.state==='confirmed'||persisted.status.state==='mapping-review'||persisted.status.state==='failed')return;
        const connection=await this.connection(ctx,commandConnection(persisted.command));
        if(!connection||connection.health==='disconnected'){this.observed.delete(key);return;}
        const envelope=this.observed.get(key)??persisted;
        if(envelope.snapshot){await this.project(ctx,envelope,key);repaired++;}
        else if(envelope.status.state==='processing'){envelope.status={...envelope.status,state:'uncertain',reason:'provider-outcome-unknown'};await this.save(ctx,envelope);}
      });
    }return repaired;
  }
}
