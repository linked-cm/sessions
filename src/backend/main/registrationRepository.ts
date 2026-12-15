import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {IdentityChangePreview} from '../../contracts/identity.js';
import type {SessionRef} from '../../contracts/sessions.js';
import type {EditScope} from '../../contracts/provider.js';
import {scopeFields} from '@linked.cm/notifications/models';
import {Session,SessionRegistration,SessionSyncCheckpoint,RegistrationRevision,RegistrationIdentityPreview,RegistrationProviderBinding} from '../../shapes/models.js';
import {readRegistrationTarget,readRegistrationPolicy} from '../registration/reads.js';
import type {RegistrationPrivateCodec,RegistrationPreviewRecord,RegistrationTarget} from '../registration/types.js';
import {conflict,denied,canonicalMeeting} from '../registration/values.js';
import type {WorkflowRegistrationRecord,WorkflowRegistrationRepository} from './registrationTypes.js';
import {MainSessionStore,SessionProcessCoordinator,mainScope,type MainSessionBinding} from './context.js';

const record=(value:unknown):Record<string,unknown>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw conflict('invalidStoredRecord');return value as Record<string,unknown>;};
const text=(value:unknown):string=>{if(typeof value!=='string')throw conflict('invalidStoredRecord');return value;};
const texts=(value:unknown):string[]=>{if(!Array.isArray(value)||!value.every(item=>typeof item==='string'))throw conflict('invalidStoredRecord');return [...value] as string[];};
const reference=(value:unknown)=>text(record(value).id);
function registration(value:unknown):WorkflowRegistrationRecord{
  const row=record(value),coverage=row.coverageScope;if(coverage!=='series'&&coverage!=='occurrence')throw conflict('invalidStoredRecord');
  return {id:text(row.id),sessionId:reference(row.session),occurrenceId:reference(row.occurrence),accountId:text(row.accountId),personId:text(row.personId),
    identityRoute:text(row.identityRoute),privateIdentityReference:text(row.privateIdentityReference),providerRegistrantId:text(row.providerRegistrantId),
    privateJoinReference:text(row.privateJoinReference),state:text(row.state),revision:text(row.revision),coverageScope:coverage,
    coveredOccurrenceIds:texts(row.coveredOccurrenceIds),operationId:text(row.operationId),operationState:text(row.operationState),
    encryptedOperation:text(row.encryptedOperation),replacedRegistrationId:typeof row.replacedRegistrationId==='string'?row.replacedRegistrationId:''};
}
function values(row:WorkflowRegistrationRecord){return {session:{id:row.sessionId},occurrence:{id:row.occurrenceId},accountId:row.accountId,personId:row.personId,
  identityRoute:row.identityRoute,privateIdentityReference:row.privateIdentityReference,providerRegistrantId:row.providerRegistrantId,
  privateJoinReference:row.privateJoinReference,state:row.state,revision:row.revision,coverageScope:row.coverageScope,
  coveredOccurrenceIds:[...row.coveredOccurrenceIds],operationId:row.operationId,operationState:row.operationState,
  encryptedOperation:row.encryptedOperation,replacedRegistrationId:row.replacedRegistrationId};}

/** Marker-free domain records. The consuming MainRegistrationService serializes each person/meeting. */
export class MainGraphRegistrationRepository extends MainSessionStore implements WorkflowRegistrationRepository<AuthorizedMainContext>{
  constructor(binding:MainSessionBinding,readonly codec:RegistrationPrivateCodec,readonly coordinator:SessionProcessCoordinator,readonly now:()=>Date=()=>new Date()){super(binding);}
  async target(context:AuthorizedMainContext,ref:SessionRef,scope:EditScope){const ctx=await this.admit(context,'read');return readRegistrationTarget(this,ctx,ref,scope);}
  async joinScheduleHeld(context:AuthorizedMainContext,target:RegistrationTarget):Promise<boolean>{
    const ctx=await this.admit(context,'read');
    const held=await SessionSyncCheckpoint.select(row=>[row.state]).where(row=>mainScope(row,ctx)
      .and(row.session.equals({id:target.sessionId}))
      .and(row.connection.equals({id:target.ref.connectionId}))
      .and(row.providerSessionId.equals(target.ref.providerSessionId))
      .and(row.state.equals('mapping-review').or(row.state.equals('provider-missing')))).one().exec(this.binding.dataset);
    return held!==undefined&&held!==null;
  }
  async policy(context:AuthorizedMainContext,target:RegistrationTarget){const ctx=await this.admit(context,'read');return readRegistrationPolicy(this,ctx,target);}
  async read(context:AuthorizedMainContext,id:string):Promise<WorkflowRegistrationRecord|null>{
    const ctx=await this.admit(context,'read');const row=await SessionRegistration.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    return row?registration(row):null;
  }
  async list(context:AuthorizedMainContext,target:RegistrationTarget,personId:string):Promise<WorkflowRegistrationRecord[]>{
    const ctx=await this.admit(context,'read');
    const sessions=await Session.selectAll().where(p=>mainScope(p,ctx).and(p.connection.equals({id:target.ref.connectionId}))
      .and(p.providerSessionId.equals(target.ref.providerSessionId))).exec(this.binding.dataset);
    const ids=new Set(sessions.map(value=>value.id));
    const rows=await SessionRegistration.selectAll().where(p=>mainScope(p,ctx).and(p.personId.equals(personId))).exec(this.binding.dataset);
    return rows.filter(value=>ids.has(value.session.id)).map(registration);
  }
  async create(context:AuthorizedMainContext,row:WorkflowRegistrationRecord):Promise<WorkflowRegistrationRecord>{
    const ctx=await this.admit(context,'write');
    const existing=await this.read(ctx,row.id);if(existing){if(existing.accountId!==row.accountId||existing.personId!==row.personId)throw denied();return existing;}
    if(!this.generatedId(ctx,'registration',row.id)&&!this.generatedId(ctx,'registration-import',row.id))throw denied();
    const scope=scopeFields(ctx);
    await SessionRegistration.create({...scope,...values(row)}).withId(row.id).exec(this.binding.dataset);
    const saved=await this.read(ctx,row.id);if(!saved||saved.revision!==row.revision)throw conflict('persistenceUnconfirmed');return saved;
  }
  async save(context:AuthorizedMainContext,before:WorkflowRegistrationRecord,next:WorkflowRegistrationRecord):Promise<WorkflowRegistrationRecord>{
    const ctx=await this.admit(context,'write');
    if(before.id!==next.id||before.accountId!==next.accountId||before.personId!==next.personId)throw denied();
    const current=await this.read(ctx,before.id);if(!current||current.revision!==before.revision)throw conflict('staleRegistration');
    const historyId=this.id(ctx,'registration-revision',before.id+'|'+before.revision);
    await RegistrationRevision.create({...scopeFields(ctx),registration:{id:before.id},revision:before.revision,operationId:before.operationId,
      providerRegistrantId:before.providerRegistrantId,state:before.state,actorId:ctx.actorId,recordedAt:this.now(),
      encryptedSnapshot:this.codec.seal(before,historyId+'|registration-revision')}).withId(historyId).exec(this.binding.dataset);
    await SessionRegistration.update(values(next)).where(p=>p.equals({id:before.id}).and(mainScope(p,ctx)).and(p.revision.equals(before.revision))).exec(this.binding.dataset);
    const saved=await this.read(ctx,before.id);if(!saved||saved.revision!==next.revision)throw conflict('persistenceUnconfirmed');return saved;
  }
  async preview(context:AuthorizedMainContext,value:RegistrationPreviewRecord):Promise<void>{
    const ctx=await this.admit(context,'write');
    if(!this.generatedId(ctx,'registration-preview',value.id))throw denied();
    await RegistrationIdentityPreview.create({...scopeFields(ctx),registration:{id:value.registrationId},actorId:ctx.actorId,personId:value.personId,
      registrationRevision:value.registrationRevision,policyRevision:value.policyRevision,coveredOccurrenceIds:[...value.coveredOccurrenceIds],
      encryptedPreview:value.encryptedPreview,expiresAt:new Date(value.expiresAt),used:false,operationId:''}).withId(value.id).exec(this.binding.dataset);
  }
  async readPreview(context:AuthorizedMainContext,id:string):Promise<RegistrationPreviewRecord|null>{
    const ctx=await this.admit(context,'read');
    const row=await RegistrationIdentityPreview.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.actorId.equals(ctx.actorId))).one().exec(this.binding.dataset);
    if(!row)return null;
    const data=this.codec.open<{display:IdentityChangePreview}>(row.encryptedPreview,id+'|preview');
    if(data.display.id!==id||data.display.personId!==row.personId||data.display.registrationId!==row.registration.id||
      data.display.registrationRevision!==row.registrationRevision||data.display.policyRevision!==row.policyRevision)throw conflict('invalidStoredPreview');
    return {...data.display,actorId:row.actorId,encryptedPreview:row.encryptedPreview,used:row.used,operationId:row.operationId,
      coveredOccurrenceIds:texts(record(row).coveredOccurrenceIds),expiresAt:row.expiresAt.toISOString()};
  }
  async consumePreview(context:AuthorizedMainContext,value:RegistrationPreviewRecord,operationId:string):Promise<boolean>{
    const ctx=await this.admit(context,'write');const preview=await this.readPreview(ctx,value.id),registration=await this.read(ctx,value.registrationId);
    if(!preview||preview.used||Date.parse(preview.expiresAt)<=this.now().getTime()||registration?.revision!==preview.registrationRevision)return false;
    await RegistrationIdentityPreview.update({used:true,operationId}).where(p=>p.equals({id:value.id}).and(mainScope(p,ctx)).and(p.actorId.equals(ctx.actorId))
      .and(p.used.equals(false)).and(p.registrationRevision.equals(value.registrationRevision)).and(p.policyRevision.equals(value.policyRevision)))
      .exec(this.binding.dataset);
    const saved=await this.readPreview(ctx,value.id);return !!saved?.used&&saved.operationId===operationId;
  }
  async bindProvider(context:AuthorizedMainContext,target:RegistrationTarget,row:WorkflowRegistrationRecord,providerId:string):Promise<boolean>{
    const ctx=await this.admit(context,'write');const key=canonicalMeeting(target)+'|'+providerId,id=this.id(ctx,'registration-provider-binding',key);
    return this.coordinator.run(this.key(ctx,'provider-registration-binding',key),async()=>{
    const previous=await RegistrationProviderBinding.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(previous)return previous.personId===row.personId&&previous.accountId===row.accountId&&previous.connectionId===target.ref.connectionId&&
      previous.providerSessionId===target.ref.providerSessionId&&previous.providerRegistrantId===providerId;
    await RegistrationProviderBinding.create({...scopeFields(ctx),connectionId:target.ref.connectionId,providerSessionId:target.ref.providerSessionId,
      providerRegistrantId:providerId,personId:row.personId,accountId:row.accountId,registrationId:row.id}).withId(id).exec(this.binding.dataset);
    const saved=await RegistrationProviderBinding.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    return !!saved&&saved.personId===row.personId&&saved.accountId===row.accountId&&saved.connectionId===target.ref.connectionId&&
      saved.providerSessionId===target.ref.providerSessionId&&saved.providerRegistrantId===providerId;
    });
  }
}
