import {randomUUID} from 'node:crypto';
import {scopeFields} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../index.js';
import {Session,SessionConnection,SessionReminderAudience,SessionReminderPolicy} from '../../shapes/models.js';
import {validateReminderPolicy} from '../reminders/projectSessionReminders.js';
import type {ReminderPolicy} from '../reminders/types.js';
import {MainSessionStore,SessionProcessCoordinator,identifier,mainScope,sessionSchedulePath,type MainSessionBinding} from './context.js';

export type ReminderPolicyWrite=Omit<ReminderPolicy,'revision'>;
export type ReminderSettingsOperation='setConnectionReminderPolicy'|'setProviderAudience'|'getConnectionReminderPolicy'|'getProviderAudience'|'setSeriesReminderPolicy'|'getSeriesReminderPolicy';
export type ProviderAudienceSelection={source:'provider-registry';enabled:boolean;revision:string};
const policyFields=['enabled','offsetsMinutes','channels','reminderTemplate','changeTemplate','notifyChanges','lateGraceMinutes','expiryMinutesAfterStart','staleData'] as const;

/** Closed revision mismatch. The message carries no caller values. */
export class ReminderSettingsConflictError extends Error {
  readonly code='conflict';
  readonly messageKey='sessions.reminder.conflict';
  constructor(){super('sessions.reminder.conflict');this.name='ReminderSettingsConflictError';}
}
/** Closed settings read failure. The message carries no caller or stored values. */
export class ReminderSettingsUnavailableError extends Error {
  readonly code='unavailable';
  readonly message='Reminder settings unavailable';
  constructor(){super('Reminder settings unavailable');this.name='ReminderSettingsUnavailableError';}
}
const refused=()=>{throw new Error('Reminder settings refused');};
const unconfirmed=()=>{throw new Error('Reminder settings persistence unconfirmed');};
function copyContext(value:AuthorizedMainContext):AuthorizedMainContext {
  if(value.branchId!=='main')throw new TypeError('Main schedule context required');
  return Object.freeze({organizationId:identifier(value.organizationId),applicationId:identifier(value.applicationId),environmentId:identifier(value.environmentId),actorId:identifier(value.actorId),branchId:'main'});
}
function template(value:unknown):{key:string;version:string} {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError('Reminder policy refused');
  const record=value as Record<string,unknown>;
  if(Object.keys(record).length!==2||typeof record.key!=='string'||typeof record.version!=='string')throw new TypeError('Reminder policy refused');
  return {key:record.key,version:record.version};
}
function copyPolicy(value:unknown):ReminderPolicyWrite {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError('Reminder policy refused');
  const record=value as unknown as Record<string,unknown>;
  if(Object.keys(record).some(key=>!(policyFields as readonly string[]).includes(key))||policyFields.some(key=>!Object.hasOwn(record,key)))throw new TypeError('Reminder policy refused');
  if(typeof record.enabled!=='boolean'||typeof record.notifyChanges!=='boolean')throw new TypeError('Reminder policy refused');
  if(!Array.isArray(record.offsetsMinutes)||record.offsetsMinutes.some(item=>typeof item!=='number')||!Array.isArray(record.channels)||record.channels.some(item=>typeof item!=='string'))throw new TypeError('Reminder policy refused');
  if(typeof record.lateGraceMinutes!=='number'||typeof record.expiryMinutesAfterStart!=='number'||typeof record.staleData!=='string')throw new TypeError('Reminder policy refused');
  const policy:ReminderPolicyWrite={enabled:record.enabled,offsetsMinutes:[...record.offsetsMinutes],channels:[...record.channels],reminderTemplate:template(record.reminderTemplate),changeTemplate:template(record.changeTemplate),notifyChanges:record.notifyChanges,lateGraceMinutes:record.lateGraceMinutes,expiryMinutesAfterStart:record.expiryMinutesAfterStart,staleData:record.staleData as ReminderPolicyWrite['staleData']};
  validateReminderPolicy({...policy,revision:'pending'});
  return {...policy,offsetsMinutes:[...new Set(policy.offsetsMinutes)],channels:[...new Set(policy.channels)]};
}
function revisionOf(value:string|null):string|null {
  if(value===null)return null;
  return identifier(value);
}
function sameInstant(left:Date|undefined,right:Date|undefined):boolean {
  return (left?.getTime()??null)===(right?.getTime()??null);
}
function ownedIndexed(value:unknown):unknown[] {
  if(!Array.isArray(value))throw new Error('Reminder settings unavailable');
  const length=value.length,owned:unknown[]=[];
  for(let index=0;index<length;index+=1)owned.push(value[index]);
  return owned;
}
function storedObject(value:unknown):object {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Reminder settings unavailable');
  return value;
}
function referenceId(value:unknown):string|undefined {
  if(value==null)return undefined;
  const id=Reflect.get(storedObject(value),'id');
  if(typeof id!=='string')throw new Error('Reminder settings unavailable');
  return id;
}
function projectStoredPolicy(connectionId:string,row:unknown,sessionId?:string):ReminderPolicy {
  try{
    const stored=storedObject(row);
    const link=referenceId(Reflect.get(stored,'connection')),revision=Reflect.get(stored,'revision'),enabled=Reflect.get(stored,'enabled'),notifyChanges=Reflect.get(stored,'notifyChanges'),lateGraceMinutes=Reflect.get(stored,'lateGraceMinutes'),expiryMinutesAfterStart=Reflect.get(stored,'expiryMinutesAfterStart'),staleData=Reflect.get(stored,'staleData');
    const offsetsMinutes=ownedIndexed(Reflect.get(stored,'offsetsMinutes')),channels=ownedIndexed(Reflect.get(stored,'channels')),reminderTemplateKey=Reflect.get(stored,'reminderTemplateKey'),reminderTemplateVersion=Reflect.get(stored,'reminderTemplateVersion'),changeTemplateKey=Reflect.get(stored,'changeTemplateKey'),changeTemplateVersion=Reflect.get(stored,'changeTemplateVersion');
    if(link!==connectionId||referenceId(Reflect.get(stored,'session'))!==sessionId)throw new Error('Reminder settings unavailable');
    const policy=copyPolicy({enabled,offsetsMinutes,channels,reminderTemplate:{key:reminderTemplateKey,version:reminderTemplateVersion},changeTemplate:{key:changeTemplateKey,version:changeTemplateVersion},notifyChanges,lateGraceMinutes,expiryMinutesAfterStart,staleData});
    if(typeof revision!=='string'||!revision.trim())throw new Error('Reminder settings unavailable');
    const projected:ReminderPolicy={...policy,revision,offsetsMinutes:[...policy.offsetsMinutes],channels:[...policy.channels],reminderTemplate:{...policy.reminderTemplate},changeTemplate:{...policy.changeTemplate}};
    validateReminderPolicy(projected);
    return projected;
  }catch{throw new ReminderSettingsUnavailableError();}
}
function projectStoredAudience(sessionId:string,row:unknown):ProviderAudienceSelection {
  try{
    const stored=storedObject(row);
    const link=referenceId(Reflect.get(stored,'session')),source=Reflect.get(stored,'audienceSource'),enabled=Reflect.get(stored,'enabled'),revision=Reflect.get(stored,'revision');
    if(link!==sessionId||source!=='provider-registry'||typeof enabled!=='boolean'||typeof revision!=='string'||!revision.trim())throw new Error('Reminder settings unavailable');
    return {source:'provider-registry',enabled,revision};
  }catch{throw new ReminderSettingsUnavailableError();}
}
function sameMembers(actual:readonly unknown[]|undefined,expected:readonly unknown[]):boolean {
  if(!Array.isArray(actual))return false;
  const left=new Set(actual),right=new Set(expected);
  if(left.size!==right.size)return false;
  for(const item of left)if(!right.has(item))return false;
  return true;
}

/** Scoped reminder settings share the in-process delivery boundary. Construction performs no reads or writes. */
export class MainReminderPolicyStore extends MainSessionStore {
  constructor(binding:MainSessionBinding,readonly coordinator:SessionProcessCoordinator,
    readonly authorizeOrganizer:(ctx:AuthorizedMainContext,operation:ReminderSettingsOperation)=>Promise<void>,
    readonly managementEnabled:()=>boolean){
    super(binding);
    if(typeof managementEnabled!=='function')throw new TypeError('Reminder policy refused');
  }
  private assertManagementEnabled():void {
    if(this.managementEnabled()!==true)throw new Error('Session management is disabled');
  }
  private async authorizeSettings(ctx:AuthorizedMainContext,operation:ReminderSettingsOperation):Promise<void>{
    this.assertManagementEnabled();
    await this.authorizeOrganizer(ctx,operation);
    if(ctx.actorId===this.binding.automationActorId)refused();
    this.assertManagementEnabled();
  }
  private async audienceConnection(ctx:AuthorizedMainContext,sessionId:string):Promise<string>{
    const session=await Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(session?.id!==sessionId||session.organizationId!==ctx.organizationId||session.applicationId!==ctx.applicationId||
      session.environmentId!==ctx.environmentId||session.branchId!==ctx.branchId||!session.connection?.id)refused();
    return identifier(session.connection.id);
  }
  async setConnection(context:AuthorizedMainContext,input:{connectionId:string;expectedRevision:string|null;policy:ReminderPolicyWrite}):Promise<{revision:string}> {
    const copied=copyContext(context),connectionId=identifier(input.connectionId),expectedRevision=revisionOf(input.expectedRevision),policy=copyPolicy(input.policy);
    return this.writePolicy(copied,connectionId,undefined,expectedRevision,policy);
  }
  async setSeries(context:AuthorizedMainContext,input:{sessionId:string;expectedRevision:string|null;policy:ReminderPolicyWrite}):Promise<{revision:string}> {
    const copied=copyContext(context),sessionId=identifier(input.sessionId),expectedRevision=revisionOf(input.expectedRevision),policy=copyPolicy(input.policy);
    const admitted=await this.admit(copied,'write');
    await this.authorizeSettings(admitted,'setSeriesReminderPolicy');
    return this.writePolicy(admitted,await this.audienceConnection(admitted,sessionId),sessionId,expectedRevision,policy);
  }
  private async writePolicy(copied:AuthorizedMainContext,connectionId:string,sessionId:string|undefined,expectedRevision:string|null,policy:ReminderPolicyWrite):Promise<{revision:string}> {
    const operation=sessionId===undefined?'setConnectionReminderPolicy':'setSeriesReminderPolicy';
    return this.coordinator.runSchedule([sessionSchedulePath(copied,connectionId,sessionId)],async()=>{
      const ctx=await this.admit(copied,'write');
      this.assertManagementEnabled();
      await this.authorizeOrganizer(ctx,operation);
      if(ctx.actorId===this.binding.automationActorId)refused();
      this.assertManagementEnabled();
      if(sessionId!==undefined&&await this.audienceConnection(ctx,sessionId)!==connectionId)refused();
      const id=sessionId===undefined?this.id(ctx,'reminder-policy',connectionId):this.seriesReminderPolicyId(ctx,sessionId);
      const existing=await SessionReminderPolicy.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(expectedRevision===null?Boolean(existing):existing?.revision!==expectedRevision)throw new ReminderSettingsConflictError();
      if(existing&&(existing.connection?.id!==connectionId||existing.session?.id!==sessionId))refused();
      await this.authorizeOrganizer(ctx,operation);
      if(ctx.actorId===this.binding.automationActorId)refused();
      const connection=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!connection||connection.providerKind!=='zoom'||connection.health!=='connected'||typeof connection.providerAccountId!=='string'||!connection.providerAccountId.trim())refused();
      const grants=connection.grantedApplicationIds;if(!Array.isArray(grants)||!grants.includes(ctx.applicationId))refused();
      const revision=randomUUID();
      const stored:ReminderPolicy={...policy,revision};
      validateReminderPolicy(stored);
      const written={connection:{id:connectionId},...(sessionId===undefined?{}:{session:{id:sessionId}}),revision,enabled:stored.enabled,offsetsMinutes:[...stored.offsetsMinutes],channels:[...stored.channels],
        reminderTemplateKey:stored.reminderTemplate.key,reminderTemplateVersion:stored.reminderTemplate.version,changeTemplateKey:stored.changeTemplate.key,changeTemplateVersion:stored.changeTemplate.version,
        notifyChanges:stored.notifyChanges,lateGraceMinutes:stored.lateGraceMinutes,expiryMinutesAfterStart:stored.expiryMinutesAfterStart,staleData:stored.staleData};
      await this.check(ctx,'write');
      if(!existing){this.assertManagementEnabled();await SessionReminderPolicy.create({...scopeFields(ctx),...written}).withId(id).exec(this.binding.dataset);}
      else{this.assertManagementEnabled();await SessionReminderPolicy.update(written).where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);}
      const saved=await SessionReminderPolicy.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!saved||saved.revision!==revision||saved.connection?.id!==connectionId||saved.session?.id!==sessionId||saved.enabled!==stored.enabled||saved.notifyChanges!==stored.notifyChanges||saved.staleData!==stored.staleData||
        saved.lateGraceMinutes!==stored.lateGraceMinutes||saved.expiryMinutesAfterStart!==stored.expiryMinutesAfterStart||saved.reminderTemplateKey!==stored.reminderTemplate.key||
        saved.reminderTemplateVersion!==stored.reminderTemplate.version||saved.changeTemplateKey!==stored.changeTemplate.key||saved.changeTemplateVersion!==stored.changeTemplate.version||
        !sameMembers(saved.offsetsMinutes,stored.offsetsMinutes)||!sameMembers(saved.channels,stored.channels))unconfirmed();
      return {revision};
    });
  }
  async setProviderAudience(context:AuthorizedMainContext,input:{sessionId:string;expectedRevision:string|null;enabled:boolean}):Promise<{revision:string}> {
    const copied=copyContext(context),sessionId=identifier(input.sessionId),expectedRevision=revisionOf(input.expectedRevision);
    if(typeof input.enabled!=='boolean')throw new TypeError('Reminder audience refused');
    const enabled=input.enabled,admitted=await this.admit(copied,'write');
    await this.authorizeSettings(admitted,'setProviderAudience');
    const connectionId=await this.audienceConnection(admitted,sessionId);
    return this.coordinator.runSchedule([sessionSchedulePath(admitted,connectionId,sessionId)],async()=>{
      const ctx=await this.admit(admitted,'write');
      await this.authorizeSettings(ctx,'setProviderAudience');
      if(await this.audienceConnection(ctx,sessionId)!==connectionId)refused();
      const id=this.id(ctx,'reminder-audience',sessionId);
      const existing=await SessionReminderAudience.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(expectedRevision===null?Boolean(existing):existing?.revision!==expectedRevision)throw new ReminderSettingsConflictError();
      if(existing&&(existing.session?.id!==sessionId||existing.audienceSource!=='provider-registry'))refused();
      const priorHealth=existing?.health??undefined,priorComplete=existing?.lastCompleteAt;
      await this.authorizeOrganizer(ctx,'setProviderAudience');
      if(ctx.actorId===this.binding.automationActorId)refused();
      const connection=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!connection||connection.providerKind!=='zoom'||connection.health!=='connected'||typeof connection.providerAccountId!=='string'||!connection.providerAccountId.trim())refused();
      const grants=connection.grantedApplicationIds;if(!Array.isArray(grants)||!grants.includes(ctx.applicationId))refused();
      const revision=randomUUID();
      const audienceFields={session:{id:sessionId},audienceSource:'provider-registry' as const,enabled,revision};
      await this.check(ctx,'write');
      if(!existing){this.assertManagementEnabled();await SessionReminderAudience.create({...scopeFields(ctx),...audienceFields}).withId(id).exec(this.binding.dataset);}
      else{this.assertManagementEnabled();await SessionReminderAudience.update(audienceFields).where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);}
      const saved=await SessionReminderAudience.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!saved||saved.revision!==revision||saved.enabled!==enabled||saved.audienceSource!=='provider-registry'||saved.session?.id!==sessionId||
        (saved.health??undefined)!==priorHealth||!sameInstant(saved.lastCompleteAt,priorComplete))unconfirmed();
      return {revision};
    });
  }
  async getConnection(context:AuthorizedMainContext,input:{connectionId:string}):Promise<{policy:ReminderPolicy|null}> {
    const copied=copyContext(context),connectionId=identifier(input.connectionId);
    return this.readPolicy(copied,connectionId);
  }
  async getSeries(context:AuthorizedMainContext,input:{sessionId:string}):Promise<{policy:ReminderPolicy|null}> {
    const copied=copyContext(context),sessionId=identifier(input.sessionId),admitted=await this.admit(copied,'read');
    await this.authorizeSettings(admitted,'getSeriesReminderPolicy');
    return this.readPolicy(admitted,await this.audienceConnection(admitted,sessionId),sessionId);
  }
  private async readPolicy(copied:AuthorizedMainContext,connectionId:string,sessionId?:string):Promise<{policy:ReminderPolicy|null}> {
    const operation=sessionId===undefined?'getConnectionReminderPolicy':'getSeriesReminderPolicy';
    return this.coordinator.runSchedule([sessionSchedulePath(copied,connectionId,sessionId)],async()=>{
      const ctx=await this.admit(copied,'read');
      this.assertManagementEnabled();
      await this.authorizeOrganizer(ctx,operation);
      if(ctx.actorId===this.binding.automationActorId)refused();
      this.assertManagementEnabled();
      if(sessionId!==undefined&&await this.audienceConnection(ctx,sessionId)!==connectionId)refused();
      const id=sessionId===undefined?this.id(ctx,'reminder-policy',connectionId):this.seriesReminderPolicyId(ctx,sessionId);
      const existing=await SessionReminderPolicy.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      await this.authorizeOrganizer(ctx,operation);
      if(ctx.actorId===this.binding.automationActorId)refused();
      const connection=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!connection||connection.providerKind!=='zoom'||connection.health!=='connected'||typeof connection.providerAccountId!=='string'||!connection.providerAccountId.trim())refused();
      const grants=connection.grantedApplicationIds;if(!Array.isArray(grants)||!grants.includes(ctx.applicationId))refused();
      this.assertManagementEnabled();
      if(existing===null)return {policy:null};
      return {policy:projectStoredPolicy(connectionId,existing,sessionId)};
    });
  }
  async getProviderAudience(context:AuthorizedMainContext,input:{sessionId:string}):Promise<{audience:ProviderAudienceSelection|null}> {
    const copied=copyContext(context),sessionId=identifier(input.sessionId),admitted=await this.admit(copied,'read');
    await this.authorizeSettings(admitted,'getProviderAudience');
    const connectionId=await this.audienceConnection(admitted,sessionId);
    return this.coordinator.runSchedule([sessionSchedulePath(admitted,connectionId,sessionId)],async()=>{
      const ctx=await this.admit(admitted,'read');
      await this.authorizeSettings(ctx,'getProviderAudience');
      if(await this.audienceConnection(ctx,sessionId)!==connectionId)refused();
      const id=this.id(ctx,'reminder-audience',sessionId);
      const existing=await SessionReminderAudience.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      await this.authorizeOrganizer(ctx,'getProviderAudience');
      if(ctx.actorId===this.binding.automationActorId)refused();
      const connection=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!connection||connection.providerKind!=='zoom'||connection.health!=='connected'||typeof connection.providerAccountId!=='string'||!connection.providerAccountId.trim())refused();
      const grants=connection.grantedApplicationIds;if(!Array.isArray(grants)||!grants.includes(ctx.applicationId))refused();
      this.assertManagementEnabled();
      if(existing===null)return {audience:null};
      return {audience:projectStoredAudience(sessionId,existing)};
    });
  }
}
