import {AsyncLocalStorage} from 'node:async_hooks';
import {deliveryKey,type DeliveryInput,type Destination,type RuntimeContext} from '@linked.cm/notifications';
import {NotificationNotSentError,type ChannelRepositoryOptions,type SimpleChannelRouter} from '@linked.cm/notifications/channels';
import type {SimpleNotificationDispatcher} from '@linked.cm/notifications/runtime';
import type {SessionDeliveryPreview} from '../../contracts/management.js';
import type {SessionJoinRoutes} from '../../calendar/toCalendarEvent.js';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {ReminderPolicy} from '../../contracts/management.js';
import {NotificationDestination,NotificationPreference} from '@linked.cm/notifications/models';
import {observeReminderSchedule,projectSessionReminders,validateReminderPolicy} from '../reminders/projectSessionReminders.js';
import {Session,SessionConnection,SessionOccurrence,SessionProviderRegistrant,SessionReminderAudience,SessionReminderPolicy,SessionReminderSource,SessionSyncCheckpoint} from '../../shapes/models.js';
import {MainSessionStore,digest,mainScope,sessionSchedulePath,type SessionSchedulePath,type MainSessionBinding,type SessionProcessCoordinator} from './context.js';
import {openRegistryRefreshEvidence,sameProviderRosterWitness} from './registryRefreshEvidence.js';
import {OccurrenceReminderStore} from './occurrenceReminders.js';
import type {ProviderRegistryConfiguration} from '../configuration.js';
import {providerRegistryCoverageRevision,readProviderRegistrationMode,readRegistryCoverageRevision,type ProviderRegistrationMode} from './registryCoverage.js';
import {providerRegistryCompletedObservationRevision,providerRegistryPrivateAad} from './registryIdentity.js';
import {parseAcceptedPendingSnapshot} from './pendingSnapshot.js';
import {authorizedJoinUrl} from '../registration/values.js';
import {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import type {GraphSessionReminderReaderOptions} from '../reminders/GraphSessionReminderReader.js';
import type {ReminderBatch,ReminderDestination,ReminderDomainReader,ReminderOccurrence,ReminderScheduleObservation,ReminderSnapshot} from '../reminders/types.js';
import type {SessionReminderWorkSource} from '../reminders/SessionReminderWorkSource.js';

const unavailable:()=>never=()=>{throw new Error('Registry reminder execution unavailable');};
type ScopedRow={id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main'};
type CtxCopy={organizationId:string;applicationId:string;environmentId:string;actorId:string;branchId:'main'};
type SessionRow=ScopedRow&{connectionId:string;providerSessionId:string;title:string;providerRegistrationMode?:ProviderRegistrationMode};
type OccurrenceRow=ScopedRow&{sessionId:string;providerOccurrenceId:string;startTime:number;endTime:number;timezone:string;revision:string;state:string};
type ConnectionRow=ScopedRow&{providerKind:string;providerAccountId:string;health:string;grants:readonly string[]};
type AudienceRow=ScopedRow&{sessionId:string;audienceSource:'provider-registry';enabled:boolean;revision:string;health?:string;coverageRevision?:string;lastCompleteTime?:number;registryRefreshEvidence?:string;registryRefreshEpoch?:string};
type RegistrantRow=ScopedRow&{connectionId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;providerAccountId:string;personId:string;aliasId:string;revision:string;dataRevision:string;state:string;encryptedRegistrant:string;recordedTime:number;present?:boolean;completedObservationRevision?:string};
type PolicyRow=ScopedRow&{connectionId:string;sessionId:string;policy:ReminderPolicy};
type DestinationRow=ScopedRow&{personId:string;channel:string;privateReference:string;locale:string;enabled:boolean;verified:boolean;permission:'granted'|'denied'|'unknown';revokedTime?:number};
type PreferenceRow=ScopedRow&{personId:string;channel:string;enabled:boolean;language:string};
type CheckpointRow=ScopedRow&{sessionId:string;connectionId:string;providerSessionId:string;state:string;pendingSnapshot?:string};
type ScheduleChange={id:string;time:number;previousStartTime:number;previousEndTime:number;previousTimezone:string;previousState:string;previousTitle:string};
type ScheduleObservationRow=ScopedRow&{occurrenceId:string;revision:string;scheduleFingerprint:string;startTime:number;endTime:number;timezone:string;state:string;title:string;change?:ScheduleChange};

function copyCtx(ctx:RuntimeContext):CtxCopy{
  const organizationId=ctx.organizationId,applicationId=ctx.applicationId,environmentId=ctx.environmentId,actorId=ctx.actorId,branchId=ctx.branchId;
  if(branchId!=='main')unavailable();
  return {organizationId:text(organizationId),applicationId:text(applicationId),environmentId:text(environmentId),actorId:text(actorId),branchId:'main'};
}
function row(value:unknown):object{
  if(typeof value!=='object'||value===null||Array.isArray(value))unavailable();
  return value;
}
function read(value:object,key:string):unknown{
  return Reflect.get(value,key);
}
function text(value:unknown):string{
  if(typeof value!=='string'||value.trim().length===0)unavailable();
  return value;
}
function words(value:unknown):string{
  if(typeof value!=='string')unavailable();
  return value;
}
function flag(value:unknown):boolean{
  if(typeof value!=='boolean')unavailable();
  return value;
}
function epoch(value:unknown):number{
  if(!(value instanceof Date))unavailable();
  const time=value.getTime();
  if(!Number.isFinite(time))unavailable();
  return time;
}
function refId(value:unknown):string{
  if(typeof value!=='object'||value===null||Array.isArray(value))unavailable();
  return text(Reflect.get(value,'id'));
}
function owned(value:unknown):unknown[]{
  if(!Array.isArray(value))unavailable();
  const length=value.length;
  if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
  const copy:unknown[]=[];
  for(let index=0;index<length;index+=1){if(!(index in value))unavailable();copy.push(value[index]);}
  return copy;
}
function hex64(value:unknown):string{
  const revision=text(value);
  if(!/^[a-f0-9]{64}$/.test(revision))unavailable();
  return revision;
}
function scope(ctx:CtxCopy,value:object):ScopedRow{
  const id=text(read(value,'id')),organizationId=text(read(value,'organizationId')),applicationId=text(read(value,'applicationId')),environmentId=text(read(value,'environmentId')),branchId=read(value,'branchId');
  if(branchId!=='main'||organizationId!==ctx.organizationId||applicationId!==ctx.applicationId||environmentId!==ctx.environmentId)unavailable();
  return {id,organizationId,applicationId,environmentId,branchId};
}
function optionalText(value:unknown):string|undefined{
  if(value===undefined)return undefined;
  return text(value);
}
function optionalEpoch(value:unknown):number|undefined{
  if(value===undefined)return undefined;
  return epoch(value);
}
function sortedNumbers(value:unknown):number[]{
  const copy=owned(value),seen=new Set<number>(),items:number[]=[];
  for(let index=0;index<copy.length;index+=1){
    const item=copy[index];
    if(typeof item!=='number'||!Number.isSafeInteger(item)||seen.has(item)){if(typeof item!=='number'||!Number.isSafeInteger(item))unavailable();continue;}
    seen.add(item);items.push(item);
  }
  items.sort((left,right)=>left-right);
  return items;
}
function sortedStrings(value:unknown):string[]{
  const copy=owned(value),seen=new Set<string>(),items:string[]=[];
  for(let index=0;index<copy.length;index+=1){
    const item=copy[index];
    if(typeof item!=='string')unavailable();
    if(seen.has(item))continue;
    seen.add(item);items.push(item);
  }
  items.sort();
  return items;
}
function readSession(ctx:AuthorizedMainContext,value:unknown):SessionRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const connectionId=refId(read(source,'connection')),providerSessionId=text(read(source,'providerSessionId')),title=words(read(source,'title')),mode=readProviderRegistrationMode(read(source,'providerRegistrationMode')??undefined);
    const session:SessionRow={...placed,connectionId,providerSessionId,title};
    if(mode!==undefined)session.providerRegistrationMode=mode;
    return session;
  }catch{unavailable();}
}
function readOccurrence(ctx:AuthorizedMainContext,value:unknown):OccurrenceRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const sessionId=refId(read(source,'session')),providerOccurrenceId=text(read(source,'providerOccurrenceId'));
    const startTime=epoch(read(source,'startUtc')),endTime=epoch(read(source,'endUtc'));
    if(endTime<=startTime)unavailable();
    return {...placed,sessionId,providerOccurrenceId,startTime,endTime,timezone:text(read(source,'timezone')),revision:text(read(source,'revision')),state:text(read(source,'state'))};
  }catch{unavailable();}
}
function readConnection(ctx:AuthorizedMainContext,value:unknown):ConnectionRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const listed=owned(read(source,'grantedApplicationIds')),grants:string[]=[];
    for(let index=0;index<listed.length;index+=1)grants.push(text(listed[index]));
    return {...placed,providerKind:text(read(source,'providerKind')),providerAccountId:text(read(source,'providerAccountId')),health:text(read(source,'health')),grants};
  }catch{unavailable();}
}
function readAudience(ctx:AuthorizedMainContext,value:unknown):AudienceRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const audienceSource=read(source,'audienceSource'),enabled=flag(read(source,'enabled')),health=read(source,'health')??undefined,
      coverageRevision=readRegistryCoverageRevision(read(source,'coverageRevision')),lastComplete=read(source,'lastCompleteAt')??undefined;
    if(audienceSource!=='provider-registry')unavailable();
    const audience:AudienceRow={...placed,sessionId:refId(read(source,'session')),audienceSource,enabled,revision:text(read(source,'revision'))};
    if(health!==undefined)audience.health=text(health);
    if(coverageRevision!==undefined)audience.coverageRevision=coverageRevision;
    if(lastComplete!==undefined)audience.lastCompleteTime=epoch(lastComplete);
    const evidence=read(source,'registryRefreshEvidence');
    if(evidence!=null&&typeof evidence!=='string')unavailable();
    if(evidence)audience.registryRefreshEvidence=evidence;
    const refreshEpoch=read(source,'registryRefreshEpoch');
    if(refreshEpoch!=null&&typeof refreshEpoch!=='string')unavailable();
    if(refreshEpoch)audience.registryRefreshEpoch=refreshEpoch;
    return audience;
  }catch{unavailable();}
}
function readRegistrant(ctx:AuthorizedMainContext,value:unknown):RegistrantRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const present=read(source,'present')??undefined,completed=read(source,'completedObservationRevision')??undefined;
    if(present!==undefined&&typeof present!=='boolean')unavailable();
    const registrant:RegistrantRow={...placed,connectionId:refId(read(source,'connection')),sessionId:refId(read(source,'session')),occurrenceId:refId(read(source,'occurrence')),
      providerRegistrantId:text(read(source,'providerRegistrantId')),providerAccountId:text(read(source,'providerAccountId')),personId:text(read(source,'personId')),aliasId:text(read(source,'aliasId')),
      revision:text(read(source,'revision')),dataRevision:text(read(source,'dataRevision')),state:text(read(source,'state')),encryptedRegistrant:text(read(source,'encryptedRegistrant')),recordedTime:epoch(read(source,'recordedAt'))};
    if(typeof present==='boolean')registrant.present=present;
    if(completed!==undefined)registrant.completedObservationRevision=hex64(completed);
    return registrant;
  }catch{unavailable();}
}
function readPolicy(ctx:AuthorizedMainContext,value:unknown):PolicyRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const connectionId=refId(read(source,'connection')),sessionId=refId(read(source,'session')),revision=text(read(source,'revision')),enabled=flag(read(source,'enabled')),notifyChanges=flag(read(source,'notifyChanges'));
    const offsetsMinutes=sortedNumbers(read(source,'offsetsMinutes')),channels=sortedStrings(read(source,'channels'));
    const reminderTemplate={key:words(read(source,'reminderTemplateKey')),version:words(read(source,'reminderTemplateVersion'))},changeTemplate={key:words(read(source,'changeTemplateKey')),version:words(read(source,'changeTemplateVersion'))};
    const lateGraceMinutes=read(source,'lateGraceMinutes'),expiryMinutesAfterStart=read(source,'expiryMinutesAfterStart'),staleData=read(source,'staleData');
    if(typeof lateGraceMinutes!=='number'||typeof expiryMinutesAfterStart!=='number'||(staleData!=='suppress'&&staleData!=='last-known'))unavailable();
    const policy:ReminderPolicy={revision,enabled,offsetsMinutes,channels,reminderTemplate,changeTemplate,notifyChanges,lateGraceMinutes,expiryMinutesAfterStart,staleData};
    validateReminderPolicy(policy);
    return {...placed,connectionId,sessionId,policy};
  }catch{unavailable();}
}
function readDestination(ctx:AuthorizedMainContext,value:unknown):DestinationRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const permission=read(source,'permission'),revoked=read(source,'revokedAt')??undefined;
    if(permission!=='granted'&&permission!=='denied'&&permission!=='unknown')unavailable();
    const destination:DestinationRow={...placed,personId:text(read(source,'personId')),channel:text(read(source,'channel')),privateReference:text(read(source,'privateDestinationReference')),locale:text(read(source,'locale')),enabled:flag(read(source,'enabled')),verified:flag(read(source,'verified')),permission};
    if(revoked!==undefined)destination.revokedTime=epoch(revoked);
    return destination;
  }catch{unavailable();}
}
function readPreference(ctx:AuthorizedMainContext,value:unknown):PreferenceRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    return {...placed,personId:text(read(source,'personId')),channel:text(read(source,'channel')),enabled:flag(read(source,'enabled')),language:text(read(source,'language'))};
  }catch{unavailable();}
}
function readCheckpoint(ctx:AuthorizedMainContext,value:unknown):CheckpointRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const pendingSnapshot=read(source,'pendingSnapshot')??undefined;
    const checkpoint:CheckpointRow={...placed,sessionId:refId(read(source,'session')),connectionId:refId(read(source,'connection')),providerSessionId:text(read(source,'providerSessionId')),state:text(read(source,'state'))};
    if(pendingSnapshot!==undefined)checkpoint.pendingSnapshot=words(pendingSnapshot);
    return checkpoint;
  }catch{unavailable();}
}
function readScheduleObservation(ctx:AuthorizedMainContext,value:unknown):ScheduleObservationRow{
  try{
    const copied=copyCtx(ctx),source=row(value),placed=scope(copied,source);
    const startTime=epoch(read(source,'startUtc')),endTime=epoch(read(source,'endUtc'));
    if(endTime<=startTime)unavailable();
    const changeId=read(source,'changeId')??undefined,changeTime=read(source,'changeAt')??undefined,previousStart=read(source,'previousStartUtc')??undefined,previousEnd=read(source,'previousEndUtc')??undefined,previousTimezone=read(source,'previousTimezone')??undefined,previousState=read(source,'previousState')??undefined,previousTitle=read(source,'previousTitle')??undefined;
    const observation:ScheduleObservationRow={...placed,occurrenceId:refId(read(source,'occurrence')),revision:text(read(source,'revision')),scheduleFingerprint:text(read(source,'scheduleFingerprint')),startTime,endTime,timezone:text(read(source,'timezone')),state:text(read(source,'state')),title:words(read(source,'title'))};
    const mentioned=changeId!==undefined||changeTime!==undefined||previousStart!==undefined||previousEnd!==undefined||previousTimezone!==undefined||previousState!==undefined||previousTitle!==undefined;
    if(mentioned){
      if(changeId===undefined)unavailable();
      observation.change={id:text(changeId),time:epoch(changeTime),previousStartTime:epoch(previousStart),previousEndTime:epoch(previousEnd),previousTimezone:text(previousTimezone),previousState:text(previousState),previousTitle:words(previousTitle)};
    }
    return observation;
  }catch{unavailable();}
}

const reservedPrefix='urn:linked:sessions:provider-registry:';
type ExecutionPurpose='planning'|'delivery';
type RegistryFrameMember={occurrenceId:string;personId:string;destinationId:string;id:string;aliasId:string;revision:string;dataRevision:string;completedObservationRevision:string;payload?:{email:string;name?:string;joinUrl:string}};
type ExecutionFrame={schedulePath?:SessionSchedulePath;owner:object;active:boolean;purpose:ExecutionPurpose;context:AuthorizedMainContext;occurrenceId?:string;recipientId?:string;destinationId?:string;key?:string;sourceRevision?:string;input?:DeliveryInput;members?:Map<string,RegistryFrameMember>;deliverySource?:DeliverySource;verified?:{input:DeliveryInput;destination:Destination}};
type RegistryGroup={audience:AudienceRow;session:SessionRow|null;occurrences:readonly OccurrenceRow[];policy:PolicyRow|null;checkpoint:CheckpointRow|null;registrants:readonly RegistrantRow[];destinations:readonly DestinationRow[];preferences:readonly PreferenceRow[];observations:readonly ScheduleObservationRow[];connection:ConnectionRow|null};
type RegistrySourceGroup=Omit<RegistryGroup,'destinations'|'preferences'>;
type DeliverySource={
  audience?:AudienceRow|null;
  group?:RegistrySourceGroup;
  roster?:Awaited<ReturnType<OccurrenceReminderStore['readActive']>>;
};
const executionFrames=new AsyncLocalStorage<ExecutionFrame>();

function sameCtx(left:AuthorizedMainContext,right:AuthorizedMainContext):boolean{
  const organizationId=left.organizationId,applicationId=left.applicationId,environmentId=left.environmentId,actorId=left.actorId,branchId=left.branchId;
  const otherOrganizationId=right.organizationId,otherApplicationId=right.applicationId,otherEnvironmentId=right.environmentId,otherActorId=right.actorId,otherBranchId=right.branchId;
  return branchId==='main'&&otherBranchId==='main'&&organizationId===otherOrganizationId&&applicationId===otherApplicationId&&environmentId===otherEnvironmentId&&actorId===otherActorId;
}
function requireFrame(owner:object,ctx:AuthorizedMainContext):ExecutionFrame{
  const frame=executionFrames.getStore();
  if(!frame||frame.active!==true||frame.owner!==owner||!sameCtx(frame.context,ctx))unavailable();
  return frame;
}
async function dense(query:Promise<unknown>):Promise<unknown[]>{
  const value=await query;
  if(!Array.isArray(value))unavailable();
  const length=value.length;
  if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
  const copy:unknown[]=[];
  for(let index=0;index<length;index+=1){if(!(index in value))unavailable();copy.push(value[index]);}
  return copy;
}
async function canonical(query:Promise<unknown>):Promise<object|null>{
  const value=await query;
  if(value===null)return null;
  if(typeof value!=='object'||Array.isArray(value))unavailable();
  return value;
}
function knownRegistrant(ctx:CtxCopy,value:unknown,personId:string):boolean{
  const source=row(value),placed=scope(ctx,source);
  if(text(read(source,'personId'))!==personId||!placed.id)unavailable();
  return true;
}
function knownDestination(ctx:CtxCopy,value:unknown):{id:string;personId:string;privateReference:string}{
  const source=row(value),placed=scope(ctx,source);
  return {id:placed.id,personId:text(read(source,'personId')),privateReference:text(read(source,'privateDestinationReference'))};
}

class RegistryExecutionData{
  private readonly gate:MainSessionStore;
  constructor(private readonly binding:MainSessionBinding,private readonly owner:object){this.gate=new MainSessionStore(binding);}
  async known(context:AuthorizedMainContext,input:{recipientId:string;destinationId?:string}):Promise<boolean>{
    try{
      const copied=copyCtx(context),recipientId=text(input.recipientId),destinationId=input.destinationId===undefined?undefined:text(input.destinationId);
      const admitted=await this.gate.admit(context,'read');
      if(!sameCtx(admitted,copied))unavailable();
      const registrants=await dense(SessionProviderRegistrant.selectAll().where(p=>mainScope(p,admitted).and(p.personId.equals(recipientId))).exec(this.binding.dataset));
      let matched=false;
      for(let index=0;index<registrants.length;index+=1)if(knownRegistrant(copied,registrants[index],recipientId))matched=true;
      const byPerson=await dense(NotificationDestination.selectAll().where(p=>mainScope(p,admitted).and(p.personId.equals(recipientId))).exec(this.binding.dataset));
      const byId=destinationId===undefined?[]:await dense(NotificationDestination.selectAll().where(p=>mainScope(p,admitted).and(p.equals({id:destinationId}))).exec(this.binding.dataset));
      const seen=new Map<string,{personId:string;privateReference:string}>();
      for(const listed of [byId,byPerson]){
        for(let index=0;index<listed.length;index+=1){
          const destination=knownDestination(copied,listed[index]),prior=seen.get(destination.id);
          if(prior&&(prior.personId!==destination.personId||prior.privateReference!==destination.privateReference))unavailable();
          seen.set(destination.id,{personId:destination.personId,privateReference:destination.privateReference});
        }
      }
      for(const destination of seen.values()){
        if(destination.privateReference.startsWith(reservedPrefix))matched=true;
        if(destination.personId===recipientId)continue;
        const related=await dense(SessionProviderRegistrant.selectAll().where(p=>mainScope(p,admitted).and(p.personId.equals(destination.personId))).exec(this.binding.dataset));
        for(let index=0;index<related.length;index+=1)if(knownRegistrant(copied,related[index],destination.personId))matched=true;
      }
      return matched;
    }catch{unavailable();}
  }
  async selections(context:AuthorizedMainContext):Promise<readonly AudienceRow[]>{
    try{
      requireFrame(this.owner,context);
      const admitted=await this.gate.admit(context,'read');
      if(!sameCtx(admitted,context))unavailable();
      const frame=requireFrame(this.owner,admitted);
      const occurrenceId=frame.purpose==='delivery'?frame.occurrenceId:frame.schedulePath?.[6];
      if(occurrenceId!==undefined){
        const delivery=frame.deliverySource;
        if(delivery?.audience!==undefined)return delivery.audience?[delivery.audience]:[];
        const source=await this.occurrenceAudience(admitted,text(occurrenceId));
        requireFrame(this.owner,admitted);
        const audience=source===null?null:readAudience(admitted,source);
        if(delivery)delivery.audience=audience;
        return audience?[audience]:[];
      }
      const listed=await dense(SessionReminderAudience.selectAll().where(p=>mainScope(p,admitted)).exec(this.binding.dataset));
      const audiences:AudienceRow[]=[],sessions=new Set<string>();
      for(let index=0;index<listed.length;index+=1){
        const audience=readAudience(admitted,listed[index]);
        if(audience.id!==this.gate.id(admitted,'reminder-audience',audience.sessionId)||sessions.has(audience.sessionId))unavailable();
        sessions.add(audience.sessionId);audiences.push(audience);
      }
      return audiences;
    }catch{unavailable();}
  }
  async group(context:AuthorizedMainContext,audience:AudienceRow):Promise<RegistryGroup>{
    try{
      const frame=requireFrame(this.owner,context);
      const target=frame.purpose==='delivery'?{occurrenceId:text(frame.occurrenceId),personId:text(frame.recipientId)}:undefined;
      const copied=copyCtx(context);
      const id=text(audience.id),sessionId=text(audience.sessionId),organizationId=text(audience.organizationId),applicationId=text(audience.applicationId),environmentId=text(audience.environmentId);
      if(audience.branchId!=='main'||audience.audienceSource!=='provider-registry'||typeof audience.enabled!=='boolean'||organizationId!==copied.organizationId||applicationId!==copied.applicationId||environmentId!==copied.environmentId)unavailable();
      text(audience.revision);
      const supplied:AudienceRow={...audience,id,sessionId,organizationId,applicationId,environmentId,branchId:'main'};
      const admitted=await this.gate.admit(context,'read');
      if(!sameCtx(admitted,context)||supplied.id!==this.gate.id(admitted,'reminder-audience',supplied.sessionId))unavailable();
      const current=():void=>{requireFrame(this.owner,admitted);};
      current();
      const delivery=frame.deliverySource;
      if(delivery?.group){
        if(delivery.group.audience.id!==supplied.id)unavailable();
        return this.withRecipientRoutes(admitted,delivery.group);
      }
      const sessionValue=await canonical(Session.selectAll().where(p=>p.equals({id:supplied.sessionId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset));
      current();
      if(sessionValue===null)return {audience:supplied,session:null,occurrences:[],policy:null,checkpoint:null,registrants:[],destinations:[],preferences:[],observations:[],connection:null};
      const session=readSession(admitted,sessionValue);
      if(session.id!==supplied.sessionId)unavailable();
      const occurrenceValues=await dense(SessionOccurrence.selectAll().where(p=>mainScope(p,admitted).and(p.session.equals({id:session.id}))).exec(this.binding.dataset));
      current();
      const occurrences:OccurrenceRow[]=[],seenOccurrences=new Set<string>();
      for(let index=0;index<occurrenceValues.length;index+=1){
        const occurrence=readOccurrence(admitted,occurrenceValues[index]);
        if(occurrence.sessionId!==session.id||seenOccurrences.has(occurrence.id))unavailable();
        seenOccurrences.add(occurrence.id);occurrences.push(occurrence);
      }
      if(target&&!seenOccurrences.has(target.occurrenceId))unavailable();
      const policyId=this.gate.seriesReminderPolicyId(admitted,session.id);
      const policyValue=await canonical(SessionReminderPolicy.selectAll().where(p=>p.equals({id:policyId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset));
      current();
      const checkpointId=this.gate.id(admitted,'session-sync',JSON.stringify([session.connectionId,session.providerSessionId]));
      const checkpointValue=await canonical(SessionSyncCheckpoint.selectAll().where(p=>p.equals({id:checkpointId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset));
      current();
      const registrantValues=await dense(SessionProviderRegistrant.selectAll().where(p=>{
        const series=mainScope(p,admitted).and(p.session.equals({id:session.id}));
        return target?series.and(p.occurrence.equals({id:target.occurrenceId})).and(p.personId.equals(target.personId)):series;
      }).exec(this.binding.dataset));
      current();
      const policy=policyValue===null?null:readPolicy(admitted,policyValue);
      if(policy&&(policy.id!==policyId||policy.connectionId!==session.connectionId||policy.sessionId!==session.id))unavailable();
      const checkpoint=checkpointValue===null?null:readCheckpoint(admitted,checkpointValue);
      if(checkpoint&&(checkpoint.id!==checkpointId||checkpoint.sessionId!==session.id||checkpoint.connectionId!==session.connectionId||checkpoint.providerSessionId!==session.providerSessionId))unavailable();
      const registrants:RegistrantRow[]=[],seenRegistrants=new Set<string>();
      for(let index=0;index<registrantValues.length;index+=1){
        const registrant=readRegistrant(admitted,registrantValues[index]);
        if(registrant.sessionId!==session.id||registrant.connectionId!==session.connectionId||seenRegistrants.has(registrant.id))unavailable();
        if(target&&(registrant.occurrenceId!==target.occurrenceId||registrant.personId!==target.personId))unavailable();
        seenRegistrants.add(registrant.id);registrants.push(registrant);
      }
      const observations:ScheduleObservationRow[]=[];
      // Keep series facts for coverage. A delivery projects only its own schedule history.
      const observedOccurrences=target?occurrences.filter(occurrence=>occurrence.id===target.occurrenceId):occurrences;
      for(let index=0;index<observedOccurrences.length;index+=1){
        const occurrence=observedOccurrences[index];
        if(occurrence===undefined)unavailable();
        const observationId=this.gate.id(admitted,'session-reminder-schedule',occurrence.id);
        const observationValue=await canonical(SessionReminderSource.selectAll().where(p=>p.equals({id:observationId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset));
        current();
        if(observationValue===null)continue;
        const observation=readScheduleObservation(admitted,observationValue);
        if(observation.id!==observationId||observation.occurrenceId!==occurrence.id)unavailable();
        observations.push(observation);
      }
      const connectionValue=await canonical(SessionConnection.selectAll().where(p=>p.equals({id:session.connectionId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset));
      current();
      const connection=connectionValue===null?null:readConnection(admitted,connectionValue);
      if(connection&&connection.id!==session.connectionId)unavailable();
      const group={audience:supplied,session,occurrences,policy,checkpoint,registrants,observations,connection};
      if(delivery)delivery.group=group;
      return this.withRecipientRoutes(admitted,group);
    }catch{unavailable();}
  }
  private async withRecipientRoutes(ctx:AuthorizedMainContext,group:RegistrySourceGroup):Promise<RegistryGroup>{
    const destinations:DestinationRow[]=[],preferences:PreferenceRow[]=[],seenDestinations=new Set<string>(),seenPreferences=new Set<string>();
    const people=new Set(group.registrants.map(registrant=>registrant.personId));
    const frame=requireFrame(this.owner,ctx);
    if(people.size===0)return {...group,destinations,preferences};
    if(frame.purpose==='delivery'&&people.size!==1)unavailable();
    const personIds=[...people],onlyPerson=personIds.length===1?personIds[0]:undefined;
    const destinationValues=await dense(NotificationDestination.selectAll().where(p=>
      mainScope(p,ctx).and(onlyPerson===undefined?p.personId.oneOf(personIds):p.personId.equals(onlyPerson))).exec(this.binding.dataset));
    requireFrame(this.owner,ctx);
    const preferenceValues=await dense(NotificationPreference.selectAll().where(p=>
      mainScope(p,ctx).and(onlyPerson===undefined?p.personId.oneOf(personIds):p.personId.equals(onlyPerson))).exec(this.binding.dataset));
    requireFrame(this.owner,ctx);
    for(const value of destinationValues){
      const destination=readDestination(ctx,value);
      if(!people.has(destination.personId)||seenDestinations.has(destination.id))unavailable();
      seenDestinations.add(destination.id);destinations.push(destination);
    }
    for(const value of preferenceValues){
      const preference=readPreference(ctx,value);
      if(!people.has(preference.personId)||seenPreferences.has(preference.id))unavailable();
      seenPreferences.add(preference.id);preferences.push(preference);
    }
    return {...group,destinations,preferences};
  }
  private async occurrenceAudience(context:AuthorizedMainContext,occurrenceId:string):Promise<object|null>{
    const occurrence=await canonical(SessionOccurrence.selectAll().where(p=>p.equals({id:occurrenceId}).and(mainScope(p,context))).one().exec(this.binding.dataset));
    if(occurrence===null)return null;
    const parsed=readOccurrence(context,occurrence);
    if(parsed.id!==occurrenceId)unavailable();
    const audienceId=this.gate.id(context,'reminder-audience',parsed.sessionId);
    const stored=await canonical(SessionReminderAudience.selectAll().where(p=>p.equals({id:audienceId}).and(mainScope(p,context))).one().exec(this.binding.dataset));
    if(stored===null)return null;
    const source=row(stored),placed=scope(context,source);
    if(placed.id!==audienceId||refId(read(source,'session'))!==parsed.sessionId)unavailable();
    return source;
  }
  async selectedOccurrence(context:AuthorizedMainContext,id:string):Promise<boolean>{
    try{
      const copied=copyCtx(context),occurrenceId=text(id);
      const admitted=await this.gate.admit(context,'read');
      if(!sameCtx(admitted,copied))unavailable();
      const source=await this.occurrenceAudience(admitted,occurrenceId);
      if(source===null)return false;
      const audienceSource=read(source,'audienceSource');
      if(audienceSource==='provider-registry')return true;
      if(typeof audienceSource==='string'&&audienceSource.trim().length>0)return false;
      unavailable();
    }catch{unavailable();}
  }
}

class RegistryReminderBatch{
  constructor(private readonly data:RegistryExecutionData,private readonly binding:MainSessionBinding,private readonly owner:object,private readonly codec:ZoomPrivateCodec,private readonly reminders:OccurrenceReminderStore,private readonly ownsCollection?:((sessionId:string,epoch:string)=>boolean),private readonly configuration?:ProviderRegistryConfiguration,private readonly staleData?:GraphSessionReminderReaderOptions['staleData']){}
  async read(context:AuthorizedMainContext,occurrenceIds?:readonly string[]):Promise<{selectedSessionIds:readonly string[];batch:ReminderBatch}>{
    try{
      const copied=copyCtx(context);
      let requested:readonly string[]|undefined;
      if(occurrenceIds!==undefined){
        if(!Array.isArray(occurrenceIds))unavailable();
        const length=occurrenceIds.length;
        if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
        const owned:string[]=[];
        for(let index=0;index<length;index+=1){if(!(index in occurrenceIds))unavailable();owned.push(text(occurrenceIds[index]));}
        requested=owned;
      }
      const frame=requireFrame(this.owner,context);
      frame.members=new Map();
      const selected=await this.data.selections(context);
      requireFrame(this.owner,context);
      const selectedSessionIds=selected.map(audience=>audience.sessionId);
      const snapshots:ReminderSnapshot[]=[],observations:ReminderScheduleObservation[]=[],staleOccurrenceIds:string[]=[];
      for(let index=0;index<selected.length;index+=1){
        const audience=selected[index];
        if(audience===undefined)unavailable();
        const refreshEpoch=audience.registryRefreshEpoch;
        const liveCollection=():boolean=>audience.health==='refreshing'&&refreshEpoch!==undefined&&
          !audience.registryRefreshEvidence&&this.ownsCollection?.(audience.sessionId,refreshEpoch)===true;
        const evidence=audience.health==='refreshing'&&refreshEpoch&&audience.registryRefreshEvidence&&audience.coverageRevision?
          openRegistryRefreshEvidence(this.codec,context,{
            sessionId:audience.sessionId,audienceRevision:audience.revision,coverageRevision:audience.coverageRevision,epoch:refreshEpoch,
          },audience.registryRefreshEvidence):null;
        const refreshing=evidence!==null||liveCollection();
        const ready=this.configuration!==undefined&&audience.enabled===true&&
          (audience.health==='synced'||audience.health==='stale'||refreshing)&&audience.coverageRevision!==undefined&&audience.lastCompleteTime!==undefined;
        if(!ready)continue;
        const health=refreshing?'synced':audience.health;
        const group=await this.data.group(context,audience);
        requireFrame(this.owner,context);
        if(!group.session||!group.connection||!group.policy||group.policy.policy.enabled!==true||group.connection.providerKind!=='zoom'||group.connection.health!=='connected'||!group.connection.grants.includes(copied.applicationId))continue;
        const session=group.session,connection=group.connection,policy=group.policy.policy,mode=session.providerRegistrationMode;
        if(mode===undefined)continue;
        if(connection.id!==session.connectionId)unavailable();
        if(frame.schedulePath&&(frame.schedulePath[4]!==connection.id||frame.schedulePath[5]!==session.id))unavailable();
        let coverage:string;
        try{coverage=providerRegistryCoverageRevision(context,{connectionId:session.connectionId,providerAccountId:connection.providerAccountId,sessionId:session.id,providerSessionId:session.providerSessionId,mode,allSeriesRegistrants:this.configuration?.allSeriesRegistrants===true,occurrences:group.occurrences.map(occurrence=>({occurrenceId:occurrence.id,providerOccurrenceId:occurrence.providerOccurrenceId,cancelled:occurrence.state==='cancelled'}))});}
        catch{unavailable();}
        const checkpointState=group.checkpoint?.state??'unknown';
        const scheduleStale=checkpointState!=='synced';
        const healthStale=audience.health==='stale';
        for(let item=0;item<group.occurrences.length;item+=1){
          const occurrence=group.occurrences[item];
          if(occurrence===undefined||(requested&&!requested.includes(occurrence.id)))continue;
          const prior=group.observations.find(value=>value.occurrenceId===occurrence.id);
          const observation=prior?scheduleObservation(prior):undefined;
          if(observation)observations.push(observation);
          const incomplete=checkpointState==='syncing'||checkpointState==='retry-needed'||checkpointState==='provider-missing'&&!!group.checkpoint?.pendingSnapshot;
          if(incomplete&&group.checkpoint?.pendingSnapshot!==undefined&&group.checkpoint.pendingSnapshot.trim().length>0){
            let pending:ReturnType<typeof parseAcceptedPendingSnapshot>;
            try{pending=parseAcceptedPendingSnapshot(group.checkpoint.pendingSnapshot,{connectionId:session.connectionId,providerSessionId:session.providerSessionId});}catch{unavailable();}
            const target=occurrence.providerOccurrenceId;
            const cancelled=pending.cancelled&&(!pending.ref.providerOccurrenceId||pending.ref.providerOccurrenceId===target);
            const itemCancelled=pending.occurrences.some(row=>row.providerOccurrenceId===target&&row.cancelled===true);
            const removed=!pending.ref.providerOccurrenceId&&!(pending.occurrences.length?pending.occurrences.some(row=>row.providerOccurrenceId===target):target==='single');
            if(cancelled||itemCancelled||removed){staleOccurrenceIds.push(occurrence.id);continue;}
          }
          if(incomplete&&!observation){staleOccurrenceIds.push(occurrence.id);continue;}
          if(mode==='unsupported:v1'||healthStale||scheduleStale)staleOccurrenceIds.push(occurrence.id);
          const facts=incomplete&&observation?observation:currentFacts(session,occurrence);
          const reminderOccurrence:ReminderOccurrence={id:occurrence.id,title:facts.title,sessionId:session.id,connectionId:session.connectionId,providerSessionId:session.providerSessionId,startUtc:facts.startUtc,endUtc:facts.endUtc,timezone:facts.timezone,revision:facts.revision,state:facts.state,syncState:checkpointState};
          const effective=effectiveStale(policy,this.staleData,context,reminderOccurrence);
          const permitLastKnown=!refreshing&&effective==='last-known';
          const allowStale=!healthStale&&!scheduleStale||permitLastKnown;
          const coverageMatches=audience.coverageRevision===coverage;
          const produced:ReminderSnapshot[]=[];
          const delivery=frame.deliverySource;
          const active=delivery?.roster!==undefined?delivery.roster:await this.reminders.readActive(context,occurrence.id);
          requireFrame(this.owner,context);
          if(delivery)delivery.roster=active;
          const prepared=active?.revision?.manifest;
          if(refreshing&&(evidence?!sameProviderRosterWitness(prepared?.providerRosterWitness,evidence.get(occurrence.id)):!liveCollection()))continue;
          // Cancellation notices stay bound to the last completed roster for that occurrence.
          // The existing stale-data policy below still decides whether that notice may send.
          const eligibleRoster=(!refreshing&&active===null)||prepared!==undefined&&prepared.audienceRevision===audience.revision&&
            (facts.state==='cancelled'||prepared.coverageRevision===audience.coverageRevision&&prepared.occurrenceRevision===facts.revision);
          const members=prepared?new Map(prepared.members.map(member=>[member.registrantId,member.completionRevision])):undefined;
          if(eligibleRoster&&allowStale&&(coverageMatches||permitLastKnown)){
            for(let registrantIndex=0;registrantIndex<group.registrants.length;registrantIndex+=1){
              const registrant=group.registrants[registrantIndex];
              if(registrant===undefined)unavailable();
              if(members&&(!members.has(registrant.id)||members.get(registrant.id)!==registrant.completedObservationRevision))continue;
              const eligible=this.memberFor(context,frame,group,session,connection,occurrence,registrant,mode,coverageMatches,effective);
              if(!eligible)continue;
              const sidecar:NonNullable<ReminderSnapshot['registry']>={source:'provider-registry',member:eligible.member,currentEligible:eligible.currentEligible,cancellationEligible:eligible.cancellationEligible,selectionRevision:audience.revision,...(audience.coverageRevision?{coverageRevision:audience.coverageRevision}:{}),...(health?{health}:{})};
              produced.push({occurrence:reminderOccurrence,policy,registrations:[],destinations:eligible.destination?[eligible.destination]:[],personId:eligible.member.personId,scheduleComplete:!incomplete,registry:sidecar});
            }
          }
          if(produced.length===0)snapshots.push({occurrence:reminderOccurrence,policy,registrations:[],destinations:[],personId:'',scheduleComplete:!incomplete,registry:{source:'provider-registry',currentEligible:false,cancellationEligible:false,selectionRevision:audience.revision,...(audience.coverageRevision?{coverageRevision:audience.coverageRevision}:{}),...(health?{health}:{})}});
          else for(let producedIndex=0;producedIndex<produced.length;producedIndex+=1){const snapshot=produced[producedIndex];if(snapshot===undefined)unavailable();snapshots.push(snapshot);}
        }
      }
      return {selectedSessionIds,batch:{snapshots,observations,staleOccurrenceIds}};
    }catch{unavailable();}
  }
  private memberFor(context:AuthorizedMainContext,frame:ExecutionFrame,group:RegistryGroup,session:SessionRow,connection:ConnectionRow,occurrence:OccurrenceRow,registrant:RegistrantRow,mode:ProviderRegistrationMode,coverageMatches:boolean,effective:'suppress'|'last-known'):{member:NonNullable<NonNullable<ReminderSnapshot['registry']>['member']>;currentEligible:boolean;cancellationEligible:boolean;destination?:ReminderDestination}|undefined{
    if(registrant.occurrenceId!==occurrence.id||registrant.connectionId!==connection.id||registrant.sessionId!==session.id||registrant.providerAccountId!==connection.providerAccountId||registrant.present!==true||registrant.state!=='approved')return;
    const singles=group.occurrences.filter(row=>row.providerOccurrenceId==='single');
    const uniqueSingle=singles.length===1&&singles[0]?.id===occurrence.id;
    const cancelled=occurrence.state==='cancelled';
    let providerOccurrenceId:string|undefined;
    if(!cancelled){
      if(mode==='unsupported:v1')return;
      if(mode==='zoom:scheduled:v1'){if(!uniqueSingle)return;providerOccurrenceId=undefined;}
      else if(occurrence.providerOccurrenceId==='single'||!occurrence.providerOccurrenceId.trim())return;
      else providerOccurrenceId=occurrence.providerOccurrenceId;
    }else if(occurrence.providerOccurrenceId==='single'){if(!uniqueSingle)return;providerOccurrenceId=undefined;}
    else providerOccurrenceId=occurrence.providerOccurrenceId;
    const material=[context.organizationId,context.applicationId,context.environmentId,'main',registrant.connectionId,registrant.sessionId,registrant.occurrenceId,registrant.providerRegistrantId];
    const personId=digest(JSON.stringify(['person',...material])),aliasId=digest(JSON.stringify(['alias',...material]));
    const id=new MainSessionStore(this.binding).id(context,'provider-registrant',JSON.stringify(material));
    if(registrant.id!==id||registrant.personId!==personId||registrant.aliasId!==aliasId)return;
    let witness:string;
    try{witness=providerRegistryCompletedObservationRevision({organizationId:context.organizationId,applicationId:context.applicationId,environmentId:context.environmentId,branchId:'main'},{...registrant,present:true,providerSessionId:session.providerSessionId,...(providerOccurrenceId===undefined?{}:{providerOccurrenceId})});}
    catch{return;}
    if(registrant.completedObservationRevision!==witness)return;
    if(!coverageMatches&&effective!=='last-known')return;
    const reference=reservedPrefix+'email:v1:'+aliasId;
    const destinations=group.destinations.filter(row=>row.personId===personId&&row.channel==='email'&&row.privateReference===reference&&row.enabled&&row.verified&&row.permission==='granted'&&row.revokedTime===undefined);
    const preferences=group.preferences.filter(row=>row.personId===personId&&row.channel==='email');
    if(destinations.length!==1||preferences.length>1)return;
    const destination=destinations[0],preference=preferences[0];
    if(destination===undefined)unavailable();
    if(preference!==undefined&&preference.enabled!==true)return;
    const enabled=destination.enabled&&(preference?.enabled??true);
    let opened:unknown;
    try{opened=this.codec.open(registrant.encryptedRegistrant,providerRegistryPrivateAad(context,{connectionId:registrant.connectionId,providerAccountId:registrant.providerAccountId,sessionId:registrant.sessionId,occurrenceId:registrant.occurrenceId,providerRegistrantId:registrant.providerRegistrantId,personId,aliasId}));}
    catch{unavailable();}
    if(!opened||typeof opened!=='object'||Array.isArray(opened))unavailable();
    const email=Reflect.get(opened,'email'),name=Reflect.get(opened,'name'),joinUrl=Reflect.get(opened,'joinUrl');
    if(typeof email!=='string'||name!==undefined&&(typeof name!=='string'||!name.trim()))unavailable();
    let usableJoin:string|undefined;
    try{if(typeof joinUrl==='string')usableJoin=authorizedJoinUrl(joinUrl);}catch{usableJoin=undefined;}
    const usable=email.trim().length>0&&usableJoin!==undefined;
    const currentEligible=!cancelled&&usable&&coverageMatches;
    const cancellationEligible=cancelled&&usable&&(coverageMatches||effective==='last-known');
    if(!currentEligible&&!cancellationEligible)return;
    const member={id,personId,aliasId,revision:registrant.revision,dataRevision:registrant.dataRevision,completedObservationRevision:witness};
    if(frame.purpose!=='planning'){
      const payload={email,...(typeof name==='string'?{name}:{}),joinUrl:usableJoin!};
      frame.members?.set(JSON.stringify([occurrence.id,personId,destination.id]),{...member,occurrenceId:occurrence.id,destinationId:destination.id,payload});
    }
    return {member,currentEligible,cancellationEligible,destination:{id:destination.id,applicationId:context.applicationId,personId,channel:destination.channel,privateReference:destination.privateReference,locale:preference?.language||destination.locale,enabled,verified:destination.verified,permission:destination.permission}};
  }
}
function currentFacts(session:SessionRow,occurrence:OccurrenceRow):ReminderScheduleObservation{
  return {occurrenceId:occurrence.id,revision:occurrence.revision,scheduleFingerprint:'',startUtc:new Date(occurrence.startTime).toISOString(),endUtc:new Date(occurrence.endTime).toISOString(),timezone:occurrence.timezone,state:occurrence.state,title:session.title};
}
function scheduleObservation(row:ScheduleObservationRow):ReminderScheduleObservation{
  const observation:ReminderScheduleObservation={occurrenceId:row.occurrenceId,revision:row.revision,scheduleFingerprint:row.scheduleFingerprint,startUtc:new Date(row.startTime).toISOString(),endUtc:new Date(row.endTime).toISOString(),timezone:row.timezone,state:row.state,title:row.title};
  if(row.change)observation.change={id:row.change.id,at:new Date(row.change.time).toISOString(),previous:{startUtc:new Date(row.change.previousStartTime).toISOString(),endUtc:new Date(row.change.previousEndTime).toISOString(),timezone:row.change.previousTimezone,state:row.change.previousState,title:row.change.previousTitle}};
  return observation;
}
function effectiveStale(policy:ReminderPolicy,choose:GraphSessionReminderReaderOptions['staleData'],context:AuthorizedMainContext,occurrence:ReminderOccurrence):'suppress'|'last-known'{
  if(policy.staleData==='suppress'||!choose)return policy.staleData;
  const choice=choose(context,occurrence);
  if(choice==='suppress')return 'suppress';
  if(choice==='last-known')return 'last-known';
  if(choice===undefined)return 'last-known';
  return 'suppress';
}

function projectedWork(ctx:AuthorizedMainContext,batch:ReminderBatch,now:string,routes:SessionJoinRoutes):DeliveryInput[]{
  const previous=new Map<string,ReminderScheduleObservation>();
  for(let index=0;index<batch.observations.length;index+=1){
    const value=batch.observations[index];
    if(value===undefined||previous.has(value.occurrenceId))unavailable();
    previous.set(value.occurrenceId,value);
  }
  const observed=new Map<string,ReminderScheduleObservation>();
  for(let index=0;index<batch.snapshots.length;index+=1){
    const snapshot=batch.snapshots[index];
    if(snapshot===undefined)unavailable();
    if(snapshot.scheduleComplete===false){const known=previous.get(snapshot.occurrence.id);if(known)observed.set(snapshot.occurrence.id,known);continue;}
    const next=observeReminderSchedule(snapshot,previous.get(snapshot.occurrence.id),now),existing=observed.get(next.occurrenceId);
    if(existing&&JSON.stringify(existing)!==JSON.stringify(next))unavailable();
    observed.set(next.occurrenceId,next);
  }
  const work=new Map<string,DeliveryInput>();
  for(const observation of observed.values()){
    for(let index=0;index<batch.snapshots.length;index+=1){
      const snapshot=batch.snapshots[index];
      if(snapshot===undefined||snapshot.occurrence.id!==observation.occurrenceId)continue;
      const inputs=projectSessionReminders(ctx,snapshot,observation,[],{routes,now});
      for(let item=0;item<inputs.length;item+=1){
        const input=inputs[item];
        if(input===undefined)unavailable();
        const key=deliveryKey(input),existing=work.get(key);
        if(existing&&JSON.stringify(existing)!==JSON.stringify(input))unavailable();
        work.set(key,input);
      }
    }
  }
  return [...work.values()];
}
function boundDestination(ctx:AuthorizedMainContext,input:DeliveryInput,batch:ReminderBatch):Destination|null{
  const found:ReminderSnapshot['destinations'][number][]=[];
  for(let index=0;index<batch.snapshots.length;index+=1){
    const snapshot=batch.snapshots[index];
    if(snapshot===undefined||snapshot.personId!==input.recipientId)continue;
    for(let item=0;item<snapshot.destinations.length;item+=1){
      const destination=snapshot.destinations[item];
      if(destination!==undefined&&destination.id===input.destinationId&&destination.personId===input.recipientId&&destination.channel===input.channel&&destination.applicationId===ctx.applicationId)found.push(destination);
    }
  }
  if(found.length!==1)unavailable();
  const destination=found[0];
  if(destination===undefined||typeof destination.privateReference!=='string'||!destination.privateReference.trim())return null;
  return {id:destination.id,applicationId:destination.applicationId,personId:destination.personId,channel:destination.channel,privateReference:destination.privateReference,enabled:destination.enabled,locale:destination.locale,permission:destination.permission};
}
function explicitLocale(value:unknown):string{
  if(typeof value!=='string')unavailable();
  let locales:readonly string[];
  try{locales=Intl.getCanonicalLocales(value);}catch{unavailable();}
  if(locales.length!==1||locales[0]!==value)unavailable();
  return value;
}
function snapshotInput(value:DeliveryInput):DeliveryInput{
  try{
    const copy=structuredClone(value);
    text(copy.source.id);text(copy.source.kind);text(copy.recipientId);text(copy.channel);text(copy.sourceRevision);
    if(copy.destinationId!==undefined)text(copy.destinationId);
    deliveryKey(copy);
    return copy;
  }catch{unavailable();}
}
function copiedIds(value:readonly string[]|undefined):readonly string[]|undefined{
  if(value===undefined)return undefined;
  if(!Array.isArray(value))unavailable();
  const length=value.length;
  if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
  const owned:string[]=[];
  for(let index=0;index<length;index+=1){if(!(index in value))unavailable();owned.push(text(value[index]));}
  return owned;
}

export function createProviderRegistryExecution(options:{
  binding:MainSessionBinding;coordinator:SessionProcessCoordinator;codec:ZoomPrivateCodec;
  ordinaryReader:ReminderDomainReader;ordinarySource:Pick<SessionReminderWorkSource,'current'|'resolveDestination'|'preview'>;
  dispatcher:Pick<SimpleNotificationDispatcher,'dispatch'|'checkHistoryEligibility'>;router:Pick<SimpleChannelRouter,'deliver'>;
  routes:SessionJoinRoutes;clock:()=>Date;parallelHandoffs?:boolean;ownsCollection?:(sessionId:string,epoch:string)=>boolean;configuration?:ProviderRegistryConfiguration;staleData?:GraphSessionReminderReaderOptions['staleData'];
}){
  if(typeof options.coordinator?.run!=='function'||typeof options.clock!=='function'||typeof options.ordinaryReader?.admit!=='function'||typeof options.ordinaryReader.read!=='function'||typeof options.ordinaryReader.saveObservation!=='function'||typeof options.ordinarySource?.current!=='function'||typeof options.ordinarySource.resolveDestination!=='function'||typeof options.ordinarySource.preview!=='function'||typeof options.dispatcher?.dispatch!=='function'||typeof options.dispatcher.checkHistoryEligibility!=='function'||typeof options.router?.deliver!=='function'||typeof options.routes?.baseUrl!=='string')unavailable();
  const binding=options.binding,coordinator=options.coordinator,codec=options.codec,parallelHandoffs=options.parallelHandoffs===true;
  const ordinaryAdmit=options.ordinaryReader.admit.bind(options.ordinaryReader),ordinaryRead=options.ordinaryReader.read.bind(options.ordinaryReader),ordinarySave=options.ordinaryReader.saveObservation.bind(options.ordinaryReader);
  const ordinaryPlan=options.ordinaryReader.readForPlanning?.bind(options.ordinaryReader);
  const ordinaryTrySave=options.ordinaryReader.trySaveObservation?.bind(options.ordinaryReader);
  const ordinaryCurrent=options.ordinarySource.current.bind(options.ordinarySource),ordinaryResolve=options.ordinarySource.resolveDestination.bind(options.ordinarySource),ordinaryPreview=options.ordinarySource.preview.bind(options.ordinarySource);
  const dispatch=options.dispatcher.dispatch.bind(options.dispatcher),historyCheck=options.dispatcher.checkHistoryEligibility.bind(options.dispatcher),deliver=options.router.deliver.bind(options.router);
  const path=options.routes.pathForOccurrence?.bind(options.routes);
  const routes:SessionJoinRoutes=Object.freeze({baseUrl:options.routes.baseUrl,...(path?{pathForOccurrence:path}:{})});
  const clock=options.clock.bind(options);
  const configuration=options.configuration===undefined?undefined:{locale:explicitLocale(options.configuration.locale),allSeriesRegistrants:options.configuration.allSeriesRegistrants===true};
  const owner={};
  const gate=new MainSessionStore(binding),data=new RegistryExecutionData(binding,owner),batch=new RegistryReminderBatch(data,binding,owner,codec,new OccurrenceReminderStore(binding,coordinator,configuration?.allSeriesRegistrants===true),options.ownsCollection,configuration,options.staleData);
  const active=():ExecutionFrame|undefined=>{const frame=executionFrames.getStore();return frame&&frame.owner===owner&&frame.active?frame:undefined;};
  const owned=async<T>(ctx:AuthorizedMainContext,purpose:ExecutionPurpose,work:()=>Promise<T>,schedulePath?:SessionSchedulePath):Promise<T>=>{
    const admitted=await gate.admit(ctx,'read');
    if(!sameCtx(admitted,ctx))unavailable();
    const frame:ExecutionFrame={owner,active:true,purpose,context:admitted,members:new Map(),...(schedulePath?{schedulePath}:{}),
      ...(purpose==='delivery'&&schedulePath?{deliverySource:{}}:{})};
    return executionFrames.run(frame,async()=>{
      try{return await work();}
      finally{frame.active=false;frame.members?.clear();delete frame.deliverySource;delete frame.verified;}
    });
  };
  const projectNow=async(ctx:AuthorizedMainContext,occurrenceId:string):Promise<{batch:ReminderBatch;work:DeliveryInput[]}>=>{
    const read=await batch.read(ctx,[occurrenceId]);
    requireFrame(owner,ctx);
    const now=new Date(epoch(clock())).toISOString();
    return {batch:read.batch,work:projectedWork(ctx,read.batch,now,routes)};
  };
  const freshMember=async(ctx:AuthorizedMainContext,occurrenceId:string,personId:string,destinationId:string):Promise<RegistryFrameMember>=>{
    const frame=requireFrame(owner,ctx);
    if(frame.purpose!=='delivery'||configuration===undefined)unavailable();
    const key=JSON.stringify([occurrenceId,personId,destinationId]);
    if(destinationId===undefined||!frame.input||frame.occurrenceId!==occurrenceId||frame.recipientId!==personId||frame.destinationId!==destinationId||frame.key!==deliveryKey(frame.input)||frame.sourceRevision!==frame.input.sourceRevision)unavailable();
    const projected=await projectNow(ctx,occurrenceId);
    const match=projected.work.find(item=>deliveryKey(item)===frame.key&&item.sourceRevision===frame.sourceRevision&&item.destinationId===destinationId&&item.recipientId===personId);
    if(!match||boundDestination(ctx,match,projected.batch)===null)unavailable();
    const member=frame.members?.get(key);
    if(!member?.payload)unavailable();
    return member;
  };
  const readReminders=async(ctx:AuthorizedMainContext,occurrenceIds?:readonly string[],advisory=false):Promise<ReminderBatch>=>{
    try{
      if(active())unavailable();
      const copied=copyCtx(ctx),ids=copiedIds(occurrenceIds);
      const ordinary=advisory&&ordinaryPlan?await ordinaryPlan(copied):await ordinaryRead(copied,ids);
      const plan=()=>owned(copied,'planning',()=>batch.read(copied,ids));
      const paths=ids?await Promise.all(ids.map(id=>gate.occurrenceSchedulePath(copied,id))):[];
      const planned=advisory?await plan():await coordinator.readSchedule(
        paths.length&&paths.every(path=>path!==undefined)?paths:[sessionSchedulePath(copied)],plan);
      const selected=new Set(planned.selectedSessionIds);
      const dropped=new Set(ordinary.snapshots.filter(snapshot=>selected.has(snapshot.occurrence.sessionId)).map(snapshot=>snapshot.occurrence.id));
      const snapshots=ordinary.snapshots.filter(snapshot=>!selected.has(snapshot.occurrence.sessionId));
      const observations=[...ordinary.observations.filter(observation=>!dropped.has(observation.occurrenceId))];
      for(let index=0;index<planned.batch.observations.length;index+=1){const observation=planned.batch.observations[index];if(observation!==undefined&&!observations.some(existing=>existing.occurrenceId===observation.occurrenceId))observations.push(observation);}
      const stale=new Set([...(ordinary.staleOccurrenceIds??[]),...(planned.batch.staleOccurrenceIds??[])]);
      return {snapshots:[...snapshots,...planned.batch.snapshots],observations,staleOccurrenceIds:[...stale]};
    }catch{unavailable();}
  };
  const reader:ReminderDomainReader={
    admit:ordinaryAdmit,
    read:(ctx,ids)=>readReminders(ctx,ids),
    ...(ordinaryPlan?{readForPlanning:(ctx:AuthorizedMainContext)=>readReminders(ctx,undefined,true)}:{}),
    async saveObservation(ctx,observation){if(active())unavailable();return ordinarySave(ctx,observation);},
    ...(ordinaryTrySave?{async trySaveObservation(ctx:AuthorizedMainContext,observation:ReminderScheduleObservation){
      if(active())unavailable();
      return ordinaryTrySave(ctx,observation);
    }}:{}),
  };
  const sameScope=(ctx:AuthorizedMainContext,input:DeliveryInput):void=>{
    const organizationId=input.scope.organizationId,applicationId=input.scope.applicationId,environmentId=input.scope.environmentId,branchId=input.scope.branchId;
    if(branchId!=='main'||organizationId!==binding.scope.organizationId||applicationId!==binding.scope.applicationId||environmentId!==binding.scope.environmentId||ctx.branchId!=='main')unavailable();
  };
  const currentAndDestination=async(ctx:RuntimeContext,input:DeliveryInput):Promise<{input:DeliveryInput;destination:Destination}|null|undefined>=>{
    try{
      const frame=active();
      if(!frame)return undefined;
      const copied=copyCtx(ctx),ownedInput=snapshotInput(input);
      sameScope(copied,ownedInput);
      const {recipientId,destinationId,sourceRevision}=ownedInput;
      const sourceId=ownedInput.source.id,key=deliveryKey(ownedInput);
      if(destinationId===undefined||frame.purpose!=='delivery'||frame.occurrenceId!==sourceId||frame.recipientId!==recipientId||frame.destinationId!==destinationId||frame.key!==key||frame.sourceRevision!==sourceRevision||!frame.input||deliveryKey(frame.input)!==key||frame.input.sourceRevision!==sourceRevision)return null;
      delete frame.verified;
      const projected=await projectNow(copied,sourceId);
      const match=projected.work.find(item=>deliveryKey(item)===key&&item.sourceRevision===sourceRevision);
      const destination=match?boundDestination(copied,match,projected.batch):null;
      if(!match||!destination)return null;
      const verification={input:match,destination};
      frame.verified=verification;
      return verification;
    }catch{unavailable();}
  };
  const current=async(ctx:RuntimeContext,input:DeliveryInput):Promise<DeliveryInput|null>=>{
    try{
      if(active())return (await currentAndDestination(ctx,input))?.input??null;
      const copied=copyCtx(ctx),ownedInput=snapshotInput(input);
      sameScope(copied,ownedInput);
      const sourceId=ownedInput.source.id,recipientId=ownedInput.recipientId,destinationId=ownedInput.destinationId;
      const admitted=await gate.admit(copied,'read');
      if(!sameCtx(admitted,copied))unavailable();
      if(await data.known(admitted,{recipientId,...(destinationId===undefined?{}:{destinationId})})||await data.selectedOccurrence(admitted,sourceId))unavailable();
      return ordinaryCurrent(admitted,ownedInput);
    }catch{unavailable();}
  };
  const resolveDestination=async(ctx:RuntimeContext,input:DeliveryInput):Promise<Destination|null>=>{
    try{
      const copied=copyCtx(ctx),ownedInput=snapshotInput(input);
      sameScope(copied,ownedInput);
      const sourceId=ownedInput.source.id,recipientId=ownedInput.recipientId,destinationId=ownedInput.destinationId,sourceRevision=ownedInput.sourceRevision,key=deliveryKey(ownedInput);
      const frame=active();
      if(frame){
        if(destinationId===undefined||frame.purpose!=='delivery'||frame.occurrenceId!==sourceId||frame.recipientId!==recipientId||frame.destinationId!==destinationId||frame.key!==key||frame.sourceRevision!==sourceRevision||!frame.input||deliveryKey(frame.input)!==key||frame.input.sourceRevision!==sourceRevision)return null;
        const projected=await projectNow(copied,sourceId);
        const match=projected.work.find(item=>deliveryKey(item)===key&&item.sourceRevision===sourceRevision);
        return match?boundDestination(copied,match,projected.batch):null;
      }
      const admitted=await gate.admit(copied,'read');
      if(!sameCtx(admitted,copied))unavailable();
      if(await data.known(admitted,{recipientId,...(destinationId===undefined?{}:{destinationId})})||await data.selectedOccurrence(admitted,sourceId))unavailable();
      return ordinaryResolve(admitted,ownedInput);
    }catch{unavailable();}
  };
  const preview=async(ctx:AuthorizedMainContext,input:{occurrenceId:string}):Promise<SessionDeliveryPreview>=>{
    try{
      const copied=copyCtx(ctx),occurrenceId=text(input.occurrenceId);
      const admitted=await gate.admit(copied,'read');
      if(!sameCtx(admitted,copied))unavailable();
      if(!await data.selectedOccurrence(admitted,occurrenceId))return ordinaryPreview(admitted,occurrenceId);
      const path=await gate.occurrenceSchedulePath(admitted,occurrenceId);
      if(!path)unavailable();
      // Capture the eligible schedule and recipient routes together. Delivery history
      // is advisory here and must not hold the occurrence reservation while queried.
      const snapshot=await coordinator.readSchedule([path],()=>owned(admitted,'planning',async()=>{
        const projected=await projectNow(admitted,occurrenceId);
        const candidates=projected.work.filter(item=>boundDestination(admitted,item,projected.batch)!==null);
        const stale=new Set(projected.batch.staleOccurrenceIds??[]);
        for(const item of projected.batch.snapshots){
          if(item.occurrence.syncState!=='synced')stale.add(item.occurrence.id);
        }
        return {candidates,staleOccurrenceIds:[...stale]};
      },path));
      const byChannel:Record<string,number>={},recipients=new Set<string>();
      let total=0;
      for(const item of snapshot.candidates){
        if(await historyCheck(admitted,item)!==null)continue;
        byChannel[item.channel]=(byChannel[item.channel]??0)+1;
        recipients.add(item.recipientId);
        total++;
      }
      if(!sameCtx(await gate.admit(copied,'read'),admitted))unavailable();
      return {total,recipients:recipients.size,byChannel,staleOccurrenceIds:snapshot.staleOccurrenceIds};
    }catch{unavailable();}
  };
  const fixedDispatch=async(ctx:RuntimeContext,input:DeliveryInput,signal?:AbortSignal)=>{
    try{
      const ownedInput=snapshotInput(input);
      const admitted=await gate.admit(ctx,'read');
      sameScope(admitted,ownedInput);
      const registry=await data.known(admitted,{recipientId:ownedInput.recipientId,...(ownedInput.destinationId===undefined?{}:{destinationId:ownedInput.destinationId})})||await data.selectedOccurrence(admitted,ownedInput.source.id);
      const path=await gate.occurrenceSchedulePath(admitted,ownedInput.source.id);
      const destinationId=ownedInput.destinationId;
      const key=deliveryKey(ownedInput);
      // The timer visits other due occurrences while this resource is changing.
      // A declined reservation creates no attempt and is eligible on a later poll.
      const handoff=async()=>{
        if(!registry)return dispatch(admitted,ownedInput,signal);
        if(!path||configuration===undefined||destinationId===undefined)unavailable();
        return owned(admitted,'delivery',async()=>{
          const frame=requireFrame(owner,admitted);
          frame.occurrenceId=ownedInput.source.id;frame.recipientId=ownedInput.recipientId;frame.destinationId=destinationId;frame.key=key;frame.sourceRevision=ownedInput.sourceRevision;frame.input=ownedInput;
          const projected=await projectNow(admitted,ownedInput.source.id);
          const currentWork=projected.work.find(item=>deliveryKey(item)===frame.key&&item.sourceRevision===frame.sourceRevision&&item.recipientId===frame.recipientId&&item.destinationId===frame.destinationId);
          if(!currentWork||boundDestination(admitted,currentWork,projected.batch)===null)return {state:'skipped' as const,key,reason:'ineligible' as const};
          return dispatch(admitted,currentWork,signal);
        },path);
      };
      const result=registry&&path?coordinator.tryDelivery(path,handoff,parallelHandoffs):
        coordinator.trySchedule([path??sessionSchedulePath(admitted)],handoff);
      return result.then(value=>value??{state:'skipped' as const,key,reason:'ineligible' as const});
    }catch{unavailable();}
  };
  const authorizePerson:ChannelRepositoryOptions['authorizePerson']=async(ctx,personId,operation)=>{
    try{
      if(operation!=='read'||configuration===undefined)unavailable();
      const admitted=await gate.admit(ctx,'read');
      const frame=requireFrame(owner,admitted);
      if(frame.purpose!=='delivery')unavailable();
      const person=text(personId);
      const occurrenceId=frame.occurrenceId,destinationId=frame.destinationId;
      if(occurrenceId===undefined||destinationId===undefined||person!==frame.recipientId)unavailable();
      await freshMember(admitted,occurrenceId,person,destinationId);
    }catch{unavailable();}
  };
  const privateValue:ChannelRepositoryOptions['privateValue']=async(ctx,reference)=>{
    try{
      if(configuration===undefined)unavailable();
      const admitted=await gate.admit(ctx,'read');
      const frame=requireFrame(owner,admitted);
      if(frame.purpose!=='delivery')unavailable();
      const value=text(reference);
      if(!value.startsWith(reservedPrefix+'email:v1:'))unavailable();
      const alias=value.slice((reservedPrefix+'email:v1:').length);
      if(!/^[a-f0-9]{64}$/.test(alias))unavailable();
      const occurrenceId=frame.occurrenceId,personId=frame.recipientId,destinationId=frame.destinationId;
      if(occurrenceId===undefined||personId===undefined||destinationId===undefined)unavailable();
      const member=await freshMember(admitted,occurrenceId,personId,destinationId);
      if(value!==reservedPrefix+'email:v1:'+member.aliasId||!member.payload)unavailable();
      return {kind:'email' as const,address:member.payload.email,...(member.payload.name===undefined?{}:{name:member.payload.name})};
    }catch{unavailable();}
  };
  const fixedDeliver=async(ctx:RuntimeContext,request:Parameters<SimpleChannelRouter['deliver']>[1])=>{
    let admitted:AuthorizedMainContext|undefined,registry=false,prepared:Parameters<SimpleChannelRouter['deliver']>[1]|undefined;
    try{
      admitted=await gate.admit(ctx,'read');
      const ownedInput=snapshotInput(request.input);
      sameScope(admitted,ownedInput);
      // An owned registry attempt keeps that binding even if its rows disappear.
      registry=active()!==undefined||await data.known(admitted,{recipientId:ownedInput.recipientId,
        ...(ownedInput.destinationId===undefined?{}:{destinationId:ownedInput.destinationId})})||await data.selectedOccurrence(admitted,ownedInput.source.id);
      if(registry){
        if(configuration===undefined||ownedInput.destinationId===undefined)unavailable();
        const frame=requireFrame(owner,admitted);
        const key=deliveryKey(ownedInput);
        if(frame.purpose!=='delivery'||frame.occurrenceId!==ownedInput.source.id||frame.recipientId!==ownedInput.recipientId||frame.destinationId!==ownedInput.destinationId||frame.key!==key||frame.sourceRevision!==ownedInput.sourceRevision)unavailable();
        if(request.attempt.key!==key||request.attempt.sourceRevision!==ownedInput.sourceRevision||request.attempt.destinationId!==ownedInput.destinationId)unavailable();
        if(request.destination.id!==ownedInput.destinationId||request.destination.personId!==ownedInput.recipientId||request.destination.channel!==ownedInput.channel||request.destination.applicationId!==admitted.applicationId)unavailable();
        const member=await freshMember(admitted,ownedInput.source.id,ownedInput.recipientId,ownedInput.destinationId);
        const payload=member.payload,check=request.beforeSend;
        if(!payload||!frame.deliverySource||typeof check!=='function')unavailable();
        const generation=frame.deliverySource.roster?.head?.generation??null;
        const destination=structuredClone(request.destination),attempt=structuredClone(request.attempt);
        const memberKey=JSON.stringify([ownedInput.source.id,ownedInput.recipientId,ownedInput.destinationId]);
        const beforeSend=async()=>{
          requireFrame(owner,frame.context);
          // The adapter has prepared its body. Force the dispatcher's existing final
          // authorization and timing check to work from newly read source facts.
          frame.deliverySource={};
          frame.members?.clear();
          delete frame.verified;
          await check();
          const refreshed=requireFrame(owner,frame.context);
          const current=refreshed.members?.get(memberKey)?.payload,verified=refreshed.verified;
          if(!refreshed.deliverySource?.group||(refreshed.deliverySource.roster?.head?.generation??null)!==generation||
            !current||current.email!==payload.email||current.name!==payload.name||current.joinUrl!==payload.joinUrl||
            !verified||verified.destination.privateReference!==destination.privateReference||verified.destination.locale!==destination.locale||
            verified.input.dueAt!==ownedInput.dueAt||verified.input.expiresAt!==ownedInput.expiresAt||
            JSON.stringify(verified.input.template)!==JSON.stringify(ownedInput.template))
            throw new NotificationNotSentError('check-failed');
        };
        prepared={input:{...ownedInput,template:{...ownedInput.template,data:{...ownedInput.template.data,joinUrl:payload.joinUrl}}},destination,attempt,beforeSend,signal:request.signal};
      }
    }catch{throw new NotificationNotSentError('check-failed');}
    if(admitted===undefined)throw new NotificationNotSentError('check-failed');
    if(!registry)return deliver(admitted,request);
    if(prepared===undefined)throw new NotificationNotSentError('check-failed');
    return deliver(admitted,prepared);
  };
  return {reader,current,resolveDestination,currentAndDestination,preview,dispatch:fixedDispatch,deliver:fixedDeliver,authorizePerson,privateValue};
}
