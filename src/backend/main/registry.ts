import {createHmac,randomUUID} from 'node:crypto';
import {scopeFields} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext,SessionOrganizerOperation} from '../../index.js';
import type {ProviderRegistration,RegistrationState} from '../../contracts/provider.js';
import {Session,SessionConnection,SessionOccurrence,SessionProviderRegistrant} from '../../shapes/models.js';
import {authorizedJoinUrl} from '../registration/values.js';
import {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import {MainSessionStore,SessionProcessCoordinator,digest,identifier,mainScope,sessionSchedulePath,type MainSessionBinding} from './context.js';
import {providerRegistryCompletedObservationRevision,providerRegistryPrivateAad} from './registryIdentity.js';

export interface ProviderRegistrantInput {
  connectionId:string;providerAccountId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;
  email:string;name?:string;joinUrl:string;
}
export interface ProviderRegistrantRef {
  id:string;personId:string;aliasId:string;connectionId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;
}
export interface ProviderRegistrantSecrets {email:string;name?:string;joinUrl:string}
const refused:()=>never=()=>{throw new Error('Provider registrant binding refused');};
const unavailable:()=>never=()=>{throw new Error('Provider registrant unavailable');};
const existingStorageUnavailable:()=>never=()=>{throw new Error('Provider registrant existing storage unavailable');};
function copyContext(value:AuthorizedMainContext):AuthorizedMainContext {
  const organizationId=value.organizationId,applicationId=value.applicationId,environmentId=value.environmentId,actorId=value.actorId,branchId=value.branchId;
  if(branchId!=='main')throw new TypeError('Main schedule context required');
  return Object.freeze({organizationId:identifier(organizationId),applicationId:identifier(applicationId),environmentId:identifier(environmentId),actorId:identifier(actorId),branchId:'main'});
}
function copyInput(value:ProviderRegistrantInput):ProviderRegistrantInput {
  const connectionId=value.connectionId,providerAccountId=value.providerAccountId,sessionId=value.sessionId,occurrenceId=value.occurrenceId,
    providerRegistrantId=value.providerRegistrantId,email=value.email,name=value.name,joinUrl=value.joinUrl;
  const copiedName=name===undefined?undefined:identifier(name);
  return {connectionId:identifier(connectionId),providerAccountId:identifier(providerAccountId),sessionId:identifier(sessionId),occurrenceId:identifier(occurrenceId),
    providerRegistrantId:identifier(providerRegistrantId),email:identifier(email),joinUrl:authorizedJoinUrl(joinUrl),...(copiedName?{name:copiedName}:{})};
}
function copyRef(value:ProviderRegistrantRef):ProviderRegistrantRef {
  const id=value.id,personId=value.personId,aliasId=value.aliasId,connectionId=value.connectionId,sessionId=value.sessionId,occurrenceId=value.occurrenceId,providerRegistrantId=value.providerRegistrantId;
  return {id:identifier(id),personId:identifier(personId),aliasId:identifier(aliasId),connectionId:identifier(connectionId),sessionId:identifier(sessionId),
    occurrenceId:identifier(occurrenceId),providerRegistrantId:identifier(providerRegistrantId)};
}
function nonempty(value:unknown):string|undefined {
  return typeof value==='string'&&value.trim()?value:undefined;
}
type RegistrantIdentity={id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;connectionId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;providerAccountId:string;personId:string;aliasId:string};
type ReadRegistrant={identity:RegistrantIdentity;revision:string;dataRevision:string;state:string;encryptedRegistrant:string;recordedAtTime:number;present:boolean|undefined;completedObservationRevision?:string};
function relationId(value:unknown):string|undefined {
  if(typeof value!=='object'||value===null||Array.isArray(value))return undefined;
  return nonempty(Reflect.get(value,'id'));
}
function readRegistrant(value:unknown):ReadRegistrant|null|undefined {
  if(value===null)return null;
  try {
    if(typeof value!=='object'||Array.isArray(value))return undefined;
    const read=(key:string):unknown=>Reflect.get(value,key);
    const id=nonempty(read('id')),organizationId=nonempty(read('organizationId')),applicationId=nonempty(read('applicationId')),environmentId=nonempty(read('environmentId')),branchId=nonempty(read('branchId'));
    const connectionId=relationId(read('connection')),sessionId=relationId(read('session')),occurrenceId=relationId(read('occurrence'));
    const providerRegistrantId=nonempty(read('providerRegistrantId')),providerAccountId=nonempty(read('providerAccountId')),personId=nonempty(read('personId')),aliasId=nonempty(read('aliasId'));
    const revision=nonempty(read('revision')),dataRevision=nonempty(read('dataRevision')),state=nonempty(read('state')),encryptedRegistrant=nonempty(read('encryptedRegistrant'));
    const recordedAt=read('recordedAt'),present=read('present')??undefined,completedObservationRevision=read('completedObservationRevision')??undefined,recordedAtTime=recordedAt instanceof Date?recordedAt.getTime():Number.NaN;
    if(!id||!organizationId||!applicationId||!environmentId||!branchId||!connectionId||!sessionId||!occurrenceId||!providerRegistrantId||!providerAccountId||!personId||!aliasId||!revision||!dataRevision||!state||!encryptedRegistrant)return undefined;
    if(!Number.isFinite(recordedAtTime)||present!==undefined&&typeof present!=='boolean'||completedObservationRevision!==undefined&&(typeof completedObservationRevision!=='string'||!/^[0-9a-f]{64}$/.test(completedObservationRevision)))return undefined;
    const row:ReadRegistrant={identity:{id,organizationId,applicationId,environmentId,branchId,connectionId,sessionId,occurrenceId,providerRegistrantId,providerAccountId,personId,aliasId},revision,dataRevision,state,encryptedRegistrant,recordedAtTime,present:typeof present==='boolean'?present:undefined};
    if(typeof completedObservationRevision==='string')row.completedObservationRevision=completedObservationRevision;
    return row;
  }catch{return undefined;}
}
function tuple(ctx:AuthorizedMainContext,value:Pick<ProviderRegistrantInput,'connectionId'|'sessionId'|'occurrenceId'|'providerRegistrantId'>):string[] {
  return [ctx.organizationId,ctx.applicationId,ctx.environmentId,'main',value.connectionId,value.sessionId,value.occurrenceId,value.providerRegistrantId];
}
function aad(ctx:AuthorizedMainContext,value:ProviderRegistrantInput,personId:string,aliasId:string):string {
  return providerRegistryPrivateAad(ctx,{connectionId:value.connectionId,providerAccountId:value.providerAccountId,sessionId:value.sessionId,occurrenceId:value.occurrenceId,providerRegistrantId:value.providerRegistrantId,personId,aliasId});
}
type Placement={connectionId:string;sessionId:string;occurrenceId:string};
/** Ciphertext registrant rows. Callers must already hold a host main context; this type adds no transport. */
export class MainProviderRegistryStore extends MainSessionStore {
  constructor(binding:MainSessionBinding,readonly codec:ZoomPrivateCodec,readonly coordinator:SessionProcessCoordinator,
    readonly authorizeOrganizer:(ctx:AuthorizedMainContext,operation:SessionOrganizerOperation)=>Promise<void>,readonly now:()=>Date=()=>new Date()){super(binding);}
  /** Schedule admission, organizer authority, ownership reads, then the same organizer port and one fresh connection read immediately before the private primitive. */
  private guarded<T>(context:AuthorizedMainContext,operation:'read'|'write',placement:Placement,prepare:(ctx:AuthorizedMainContext)=>Promise<{providerAccountId:string;finish:()=>Promise<T>}>):Promise<T> {
    const copied=copyContext(context);
    return this.coordinator.runSchedule([sessionSchedulePath(copied,placement.connectionId,placement.sessionId,placement.occurrenceId)],async()=>{
      const ctx=await this.admit(copied,operation);
      await this.authorizeOrganizer(ctx,'updateSettings');
      if(ctx.actorId===this.binding.automationActorId)refused();
      const session=await Session.selectAll().where(p=>p.equals({id:placement.sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!session||!inScope(session,ctx)||session.id!==placement.sessionId||session.connection?.id!==placement.connectionId)refused();
      const occurrence=await SessionOccurrence.selectAll().where(p=>p.equals({id:placement.occurrenceId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!occurrence||!inScope(occurrence,ctx)||occurrence.id!==placement.occurrenceId||occurrence.session?.id!==placement.sessionId)refused();
      const ready=await prepare(ctx);
      await this.authorizeOrganizer(ctx,'updateSettings');
      if(ctx.actorId===this.binding.automationActorId)refused();
      const connection=await SessionConnection.selectAll().where(p=>p.equals({id:placement.connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!connection||!inScope(connection,ctx)||connection.id!==placement.connectionId||connection.providerKind!=='zoom'||connection.health!=='connected'||connection.providerAccountId!==ready.providerAccountId)refused();
      const grants=connection.grantedApplicationIds;if(!Array.isArray(grants)||!grants.includes(ctx.applicationId))refused();
      return ready.finish();
    });
  }
  async seal(context:AuthorizedMainContext,input:ProviderRegistrantInput):Promise<{id:string;personId:string;aliasId:string;revision:string;dataRevision:string}> {
    const copy=copyInput(input);
    return this.guarded(context,'write',copy,async ctx=>{
      const material=tuple(ctx,copy),personId=digest(JSON.stringify(['person',...material])),aliasId=digest(JSON.stringify(['alias',...material]));
      const id=this.id(ctx,'provider-registrant',JSON.stringify(material));
      const loaded=readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset));
      if(loaded===undefined)existingStorageUnavailable();
      if(loaded!==null){
        const row=loaded.identity;
        if(row.id!==id||row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||row.environmentId!==ctx.environmentId||row.branchId!=='main'||
          row.connectionId!==copy.connectionId||row.sessionId!==copy.sessionId||row.occurrenceId!==copy.occurrenceId||row.providerRegistrantId!==copy.providerRegistrantId||
          row.personId!==personId||row.aliasId!==aliasId||row.providerAccountId!==copy.providerAccountId)refused();
      }
      const creating=loaded===null;
      return {providerAccountId:copy.providerAccountId,finish:async()=>{
        const revision=randomUUID(),dataRevision=randomUUID();
        const recordedAtTime=(()=>{const clock=this.now();return clock instanceof Date?clock.getTime():Number.NaN;})();
        if(!Number.isFinite(recordedAtTime))throw new Error('Provider registrant persistence unconfirmed');
        const recordedAt=new Date(recordedAtTime);
        const encryptedRegistrant=this.codec.seal({email:copy.email,joinUrl:copy.joinUrl,...(copy.name?{name:copy.name}:{})},aad(ctx,copy,personId,aliasId));
        const written={connection:{id:copy.connectionId},session:{id:copy.sessionId},occurrence:{id:copy.occurrenceId},providerRegistrantId:copy.providerRegistrantId,
          providerAccountId:copy.providerAccountId,personId,aliasId,revision,dataRevision,state:'recorded' as const,recordedAt,encryptedRegistrant};
        if(creating)await SessionProviderRegistrant.create({...scopeFields(ctx),...written}).withId(id).exec(this.binding.dataset);
        else await SessionProviderRegistrant.update(written).where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
        const saved=readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset));
        const row=saved?.identity;
        if(!saved||!row||row.id!==id||row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||row.environmentId!==ctx.environmentId||row.branchId!=='main'||
          row.connectionId!==copy.connectionId||row.sessionId!==copy.sessionId||row.occurrenceId!==copy.occurrenceId||row.providerRegistrantId!==copy.providerRegistrantId||
          row.providerAccountId!==copy.providerAccountId||row.personId!==personId||row.aliasId!==aliasId||saved.revision!==revision||saved.dataRevision!==dataRevision||
          saved.state!=='recorded'||saved.encryptedRegistrant!==encryptedRegistrant||saved.recordedAtTime!==recordedAtTime)throw new Error('Provider registrant persistence unconfirmed');
        return {id,personId,aliasId,revision,dataRevision};
      }};
    });
  }
  async open(context:AuthorizedMainContext,ref:ProviderRegistrantRef):Promise<ProviderRegistrantSecrets> {
    const copy=copyRef(ref);
    return this.guarded(context,'read',copy,async ctx=>{
      const loaded=readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id:copy.id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset));
      if(loaded===null)unavailable();
      if(loaded===undefined)existingStorageUnavailable();
      const row=loaded.identity;
      if(row.personId!==copy.personId||row.aliasId!==copy.aliasId||row.providerRegistrantId!==copy.providerRegistrantId||row.connectionId!==copy.connectionId||
        row.sessionId!==copy.sessionId||row.occurrenceId!==copy.occurrenceId||row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||
        row.environmentId!==ctx.environmentId||row.branchId!=='main')refused();
      const material=tuple(ctx,copy),personId=digest(JSON.stringify(['person',...material])),aliasId=digest(JSON.stringify(['alias',...material]));
      if(personId!==row.personId||aliasId!==row.aliasId||this.id(ctx,'provider-registrant',JSON.stringify(material))!==row.id)refused();
      const providerAccountId=row.providerAccountId,encryptedRegistrant=loaded.encryptedRegistrant;
      return {providerAccountId,finish:()=>{
        const secrets=this.codec.open<ProviderRegistrantSecrets>(encryptedRegistrant,aad(ctx,{...copy,providerAccountId,email:'',joinUrl:''},personId,aliasId));
        if(!secrets||typeof secrets.email!=='string'||!secrets.email.trim()||secrets.name!==undefined&&(typeof secrets.name!=='string'||!secrets.name.trim()))throw new Error('Cannot decrypt session private record');
        const joinUrl=authorizedJoinUrl(secrets.joinUrl);
        const opened=secrets.name===undefined?{email:secrets.email,joinUrl}:{email:secrets.email,name:secrets.name,joinUrl};
        return Promise.resolve(opened);
      }};
    });
  }
}

const registrationStates:readonly RegistrationState[]=['pending','approved','rejected','cancelled','waitlisted'];
type ObservedPayload={email:string;name?:string;joinUrl?:string};
type ObservedRegistrant={connectionId:string;providerSessionId:string;providerRegistrantId:string;providerOccurrenceId?:string;email:string;state:RegistrationState;joinUrl?:string};
type SessionSnapshot={id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;connectionId:string;providerSessionId:string;providerRegistrationMode?:'zoom:scheduled:v1'|'zoom:recurring:1:v1'|'zoom:recurring:2:v1'|'zoom:recurring:3:v1'|'unsupported:v1'};
type OccurrenceSnapshot={id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;sessionId:string;providerOccurrenceId:string;state:string};
type ConnectionSnapshot={id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;providerKind:string;providerAccountId:string;health:string;grants:readonly string[]};
/** Metadata copy for the reconciler. Contact fields and ciphertext stay inside the owned callback. */
export interface ProviderRegistryObservation {
  readonly id:string;readonly personId:string;readonly aliasId:string;readonly connectionId:string;readonly sessionId:string;readonly occurrenceId:string;
  readonly providerRegistrantId:string;readonly providerAccountId:string;readonly providerSessionId:string;readonly providerOccurrenceId?:string;readonly revision:string;readonly dataRevision:string;readonly state:string;readonly present?:boolean;readonly completedObservationRevision?:string;readonly usable:boolean;
}
export interface ProviderRegistryObserveInput {readonly providerAccountId:string;readonly occurrenceId:string;readonly registrants:readonly Readonly<ProviderRegistration>[]}
export interface ProviderRegistryMissingInput {readonly providerAccountId:string;readonly occurrenceIds:readonly string[];readonly seenIds:readonly string[]}
export interface ProviderRegistrySessionPort {
  list():Promise<readonly ProviderRegistryObservation[]>;
  observe(input:ProviderRegistryObserveInput):Promise<readonly ProviderRegistryObservation[]>;
  compareOccurrences(inputs:readonly ProviderRegistryObserveInput[]):Promise<{changed:ReadonlySet<string>;unchanged:ReadonlyMap<string,readonly ProviderRegistryObservation[]>}>;
  markMissing(input:ProviderRegistryMissingInput):Promise<void>;
  complete(input:{providerAccountId:string;occurrenceIds:readonly string[];observations:readonly ProviderRegistryObservation[]}):Promise<void>;
}
export interface ProviderRegistrySessionPortOptions {
  binding:MainSessionBinding;codec:ZoomPrivateCodec;coordinator:SessionProcessCoordinator;context:AuthorizedMainContext;sessionId:string;
  reauthorize:()=>Promise<void>;now:()=>Date;
}
function ownIndexed(value:unknown,fault:()=>never):unknown[] {
  try {
    if(!Array.isArray(value))fault();
    const length=value.length;
    if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)fault();
    const copy:unknown[]=[];
    for(let index=0;index<length;index+=1){
      if(!(index in value))fault();
      const item=value[index];
      copy.push(item);
    }
    return copy;
  }catch{fault();}
}
function readScope(value:object,read:(key:string)=>unknown):{organizationId:string;applicationId:string;environmentId:string;branchId:string}|undefined {
  const organizationId=nonempty(read('organizationId')),applicationId=nonempty(read('applicationId')),environmentId=nonempty(read('environmentId')),branchId=nonempty(read('branchId'));
  if(!organizationId||!applicationId||!environmentId||!branchId)return undefined;
  return {organizationId,applicationId,environmentId,branchId};
}
function inScope(row:{organizationId:string;applicationId:string;environmentId:string;branchId:string},ctx:AuthorizedMainContext):boolean {
  return row.organizationId===ctx.organizationId&&row.applicationId===ctx.applicationId&&row.environmentId===ctx.environmentId&&row.branchId==='main';
}
function readSession(value:unknown):SessionSnapshot|null|undefined {
  if(value===null)return null;
  try {
    if(typeof value!=='object'||Array.isArray(value))return undefined;
    const read=(key:string):unknown=>Reflect.get(value,key);
    const scope=readScope(value,read),id=nonempty(read('id')),connectionId=relationId(read('connection')),providerSessionId=nonempty(read('providerSessionId')),providerRegistrationMode=read('providerRegistrationMode')??undefined;
    if(!scope||!id||!connectionId||!providerSessionId)return undefined;
    if(providerRegistrationMode!==undefined&&providerRegistrationMode!=='zoom:scheduled:v1'&&providerRegistrationMode!=='zoom:recurring:1:v1'&&providerRegistrationMode!=='zoom:recurring:2:v1'&&providerRegistrationMode!=='zoom:recurring:3:v1'&&providerRegistrationMode!=='unsupported:v1')return undefined;
    const session:SessionSnapshot={id,connectionId,providerSessionId,...scope};
    if(providerRegistrationMode!==undefined)session.providerRegistrationMode=providerRegistrationMode;
    return session;
  }catch{return undefined;}
}
function readOccurrence(value:unknown):OccurrenceSnapshot|null|undefined {
  if(value===null)return null;
  try {
    if(typeof value!=='object'||Array.isArray(value))return undefined;
    const read=(key:string):unknown=>Reflect.get(value,key);
    const scope=readScope(value,read),id=nonempty(read('id')),sessionId=relationId(read('session')),providerOccurrenceId=nonempty(read('providerOccurrenceId')),state=nonempty(read('state'));
    if(!scope||!id||!sessionId||!providerOccurrenceId||!state)return undefined;
    return {id,sessionId,providerOccurrenceId,state,...scope};
  }catch{return undefined;}
}
function readGrants(value:unknown):readonly string[]|undefined {
  if(!Array.isArray(value))return undefined;
  const length=value.length;
  if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)return undefined;
  const grants:string[]=[];
  for(let index=0;index<length;index+=1){
    if(!(index in value))return undefined;
    const grant=value[index];
    if(grant===undefined||typeof grant!=='string')return undefined;
    grants.push(grant);
  }
  return grants;
}
function readConnection(value:unknown):ConnectionSnapshot|null|undefined {
  if(value===null)return null;
  try {
    if(typeof value!=='object'||Array.isArray(value))return undefined;
    const read=(key:string):unknown=>Reflect.get(value,key);
    const scope=readScope(value,read),id=nonempty(read('id')),providerKind=nonempty(read('providerKind')),providerAccountId=nonempty(read('providerAccountId')),health=nonempty(read('health')),grants=readGrants(read('grantedApplicationIds'));
    if(!scope||!id||!providerKind||!providerAccountId||!health||!grants)return undefined;
    return {id,providerKind,providerAccountId,health,grants,...scope};
  }catch{return undefined;}
}
function knownState(state:string):boolean {
  return state==='recorded'||state==='pending'||state==='approved'||state==='rejected'||state==='cancelled'||state==='waitlisted';
}
function registrationState(value:unknown):RegistrationState|undefined {
  return typeof value==='string'?registrationStates.find(state=>state===value):undefined;
}
function readPayload(value:unknown):ObservedPayload {
  if(typeof value!=='object'||value===null||Array.isArray(value))refused();
  let email:unknown,name:unknown,joinUrl:unknown;
  try{email=Reflect.get(value,'email');name=Reflect.get(value,'name');joinUrl=Reflect.get(value,'joinUrl');}catch{refused();}
  if(typeof email!=='string'||name!==undefined&&(typeof name!=='string'||!name.trim())||joinUrl!==undefined&&typeof joinUrl!=='string')refused();
  return {email,...(typeof name==='string'?{name}:{}),...(typeof joinUrl==='string'?{joinUrl}:{})};
}
function samePayload(left:ObservedPayload,right:ObservedPayload):boolean {
  return left.email===right.email&&left.name===right.name&&left.joinUrl===right.joinUrl;
}
function routeUsable(present:boolean|undefined,state:string,email:string,joinUrl:string|undefined):boolean {
  if(present!==true||state!=='approved'||!email.trim())return false;
  try{authorizedJoinUrl(joinUrl);return true;}catch{return false;}
}
function publish(row:ReadRegistrant,email:string,joinUrl:string|undefined,providerSessionId:string,providerOccurrenceId?:string):ProviderRegistryObservation {
  const identity=row.identity;
  const observation:ProviderRegistryObservation={id:identity.id,personId:identity.personId,aliasId:identity.aliasId,connectionId:identity.connectionId,sessionId:identity.sessionId,occurrenceId:identity.occurrenceId,
    providerRegistrantId:identity.providerRegistrantId,providerAccountId:identity.providerAccountId,providerSessionId,revision:row.revision,dataRevision:row.dataRevision,state:row.state,usable:routeUsable(row.present,row.state,email,joinUrl)};
  return Object.freeze({...observation,...(providerOccurrenceId===undefined?{}:{providerOccurrenceId}),...(row.present===undefined?{}:{present:row.present}),...(row.completedObservationRevision===undefined?{}:{completedObservationRevision:row.completedObservationRevision})});
}
function completionOf(row:ReadRegistrant,providerSessionId:string,providerOccurrenceId?:string):string {
  if(row.present!==true)refused();
  const identity=row.identity;
  if(identity.branchId!=='main')refused();
  return providerRegistryCompletedObservationRevision({organizationId:identity.organizationId,applicationId:identity.applicationId,environmentId:identity.environmentId,branchId:identity.branchId},{id:identity.id,connectionId:identity.connectionId,providerAccountId:identity.providerAccountId,sessionId:identity.sessionId,occurrenceId:identity.occurrenceId,providerRegistrantId:identity.providerRegistrantId,personId:identity.personId,aliasId:identity.aliasId,dataRevision:row.dataRevision,revision:row.revision,state:row.state,present:true,providerSessionId,...(providerOccurrenceId===undefined?{}:{providerOccurrenceId})});
}
function soleSingle(occurrences:ReadonlyMap<string,OccurrenceSnapshot>,occurrenceId:string):boolean {
  let matched=false,count=0;
  for(const occurrence of occurrences.values()){
    if(occurrence.providerOccurrenceId!=='single')continue;
    count+=1;
    if(occurrence.id===occurrenceId)matched=true;
  }
  return matched&&count===1;
}
function copyRegistrant(value:unknown):ObservedRegistrant {
  if(typeof value!=='object'||value===null||Array.isArray(value))refused();
  let ref:unknown,email:unknown,state:unknown,joinUrl:unknown;
  try{ref=Reflect.get(value,'ref');email=Reflect.get(value,'email');state=Reflect.get(value,'state');joinUrl=Reflect.get(value,'joinUrl');}catch{refused();}
  if(typeof ref!=='object'||ref===null||Array.isArray(ref))refused();
  let connectionId:unknown,providerSessionId:unknown,providerRegistrantId:unknown,providerOccurrenceId:unknown;
  try{connectionId=Reflect.get(ref,'connectionId');providerSessionId=Reflect.get(ref,'providerSessionId');providerRegistrantId=Reflect.get(ref,'providerRegistrantId');providerOccurrenceId=Reflect.get(ref,'providerOccurrenceId');}catch{refused();}
  const copiedState=registrationState(state);
  if(typeof email!=='string'||!copiedState||joinUrl!==undefined&&typeof joinUrl!=='string')refused();
  const copied:ObservedRegistrant={connectionId:identifier(connectionId),providerSessionId:identifier(providerSessionId),providerRegistrantId:identifier(providerRegistrantId),email,state:copiedState};
  if(providerOccurrenceId!==undefined)copied.providerOccurrenceId=identifier(providerOccurrenceId);
  if(typeof joinUrl==='string')copied.joinUrl=joinUrl;
  return copied;
}
function copyObserve(value:ProviderRegistryObserveInput):{providerAccountId:string;occurrenceId:string;registrants:readonly ObservedRegistrant[]} {
  const providerAccountId=identifier(value.providerAccountId),occurrenceId=identifier(value.occurrenceId),listed=ownIndexed(value.registrants,refused);
  const registrants:ObservedRegistrant[]=[],seen=new Map<string,ObservedRegistrant>();
  for(let index=0;index<listed.length;index+=1){
    const item=listed[index];
    if(item===undefined)refused();
    const registrant=copyRegistrant(item),previous=seen.get(registrant.providerRegistrantId);
    if(previous){
      if(previous.email!==registrant.email||previous.state!==registrant.state||previous.joinUrl!==registrant.joinUrl||previous.connectionId!==registrant.connectionId||previous.providerSessionId!==registrant.providerSessionId||previous.providerOccurrenceId!==registrant.providerOccurrenceId)refused();
      continue;
    }
    seen.set(registrant.providerRegistrantId,registrant);registrants.push(registrant);
  }
  return {providerAccountId,occurrenceId,registrants};
}
export interface ProviderRosterWitness {
  readonly scheme:'zoom-roster-hmac-v1';
  readonly keyId:string;
  readonly digest:string;
}

/** Content evidence for an already collected complete occurrence, never a send permit. */
export function providerRosterWitness(ctx:AuthorizedMainContext,codec:ZoomPrivateCodec,
  input:ProviderRegistryObserveInput&{
    connectionId:string;sessionId:string;providerSessionId:string;
    occurrenceRevision:string;audienceRevision:string;coverageRevision:string;
  },keyId=codec.keyring.activeKeyId):ProviderRosterWitness {
  const admitted=copyContext(ctx);
  const {providerAccountId,occurrenceId,registrants}=copyObserve(input);
  const connectionId=identifier(input.connectionId),providerSessionId=identifier(input.providerSessionId);
  const scheme='zoom-roster-hmac-v1';
  identifier(keyId);
  const key=codec.keyring.readKey(keyId);
  if(key.length!==32)refused();
  const derived=createHmac('sha256',key).update('linked.sessions.private-roster-witness.v1').digest();
  const rows=registrants.map(row=>{
    if(row.connectionId!==connectionId||row.providerSessionId!==providerSessionId)refused();
    return [row.providerRegistrantId,row.providerOccurrenceId??null,row.state,row.email,row.joinUrl??null] as const;
  });
  rows.sort(([a],[b])=>a<b?-1:a>b?1:0);
  const scope=[admitted.organizationId,admitted.applicationId,admitted.environmentId,admitted.branchId];
  const canonical=JSON.stringify([scheme,keyId,scope,connectionId,identifier(input.sessionId),providerSessionId,providerAccountId,
    occurrenceId,identifier(input.occurrenceRevision),identifier(input.audienceRevision),identifier(input.coverageRevision),rows]);
  return {scheme,keyId,digest:createHmac('sha256',derived).update(canonical).digest('hex')};
}

function copyIdList(value:unknown):readonly string[] {
  const listed=ownIndexed(value,refused),ids:string[]=[],seen=new Set<string>();
  for(let index=0;index<listed.length;index+=1){const item=listed[index];if(item===undefined)refused();const id=identifier(item);if(seen.has(id))continue;seen.add(id);ids.push(id);}
  return ids;
}
function requireOne<T>(value:T|null|undefined):T {
  if(value===undefined)existingStorageUnavailable();
  if(value===null)refused();
  return value;
}
type CopiedCompletion={id:string;personId:string;aliasId:string;connectionId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;providerAccountId:string;providerSessionId:string;providerOccurrenceId?:string;revision:string;dataRevision:string;state:string;present:true};
function copyCompletion(value:unknown):CopiedCompletion {
  if(typeof value!=='object'||value===null||Array.isArray(value))refused();
  let id:unknown,personId:unknown,aliasId:unknown,connectionId:unknown,sessionId:unknown,occurrenceId:unknown,providerRegistrantId:unknown,providerAccountId:unknown,providerSessionId:unknown,providerOccurrenceId:unknown,revision:unknown,dataRevision:unknown,state:unknown,present:unknown;
  try{
    id=Reflect.get(value,'id');personId=Reflect.get(value,'personId');aliasId=Reflect.get(value,'aliasId');connectionId=Reflect.get(value,'connectionId');sessionId=Reflect.get(value,'sessionId');occurrenceId=Reflect.get(value,'occurrenceId');
    providerRegistrantId=Reflect.get(value,'providerRegistrantId');providerAccountId=Reflect.get(value,'providerAccountId');providerSessionId=Reflect.get(value,'providerSessionId');providerOccurrenceId=Reflect.get(value,'providerOccurrenceId');revision=Reflect.get(value,'revision');dataRevision=Reflect.get(value,'dataRevision');state=Reflect.get(value,'state');present=Reflect.get(value,'present');
  }catch{refused();}
  if(present!==true)refused();
  const copied:CopiedCompletion={id:identifier(id),personId:identifier(personId),aliasId:identifier(aliasId),connectionId:identifier(connectionId),sessionId:identifier(sessionId),occurrenceId:identifier(occurrenceId),providerRegistrantId:identifier(providerRegistrantId),providerAccountId:identifier(providerAccountId),providerSessionId:identifier(providerSessionId),revision:identifier(revision),dataRevision:identifier(dataRevision),state:identifier(state),present:true};
  if(providerOccurrenceId!==undefined)copied.providerOccurrenceId=identifier(providerOccurrenceId);
  return copied;
}
/** Direct backend port. Reauthorize is the captured organizer or native closure; actor names are not authority. */
export function createProviderRegistrySessionPort(options:ProviderRegistrySessionPortOptions):ProviderRegistrySessionPort {
  const binding=options.binding,codec=options.codec,coordinator=options.coordinator,reauthorize=options.reauthorize,now=options.now;
  if(typeof reauthorize!=='function'||typeof now!=='function'||typeof codec?.seal!=='function'||typeof codec.open!=='function'||typeof coordinator?.runSchedule!=='function')throw new TypeError('Provider registry session port requires a codec, coordinator, reauthorize, and clock');
  const context=copyContext(options.context),sessionId=identifier(options.sessionId),gate=new MainSessionStore(binding);
  const one=async<T>(query:Promise<unknown>,read:(value:unknown)=>T|null|undefined):Promise<T>=>requireOne(read(await query));
  const many=async(query:Promise<unknown>):Promise<readonly ReadRegistrant[]>=>{
    const listed=ownIndexed(await query,existingStorageUnavailable),rows:ReadRegistrant[]=[];
    for(let index=0;index<listed.length;index+=1){
      const item=listed[index];
      if(item===undefined)existingStorageUnavailable();
      const row=readRegistrant(item);
      if(!row)existingStorageUnavailable();
      rows.push(row);
    }
    return rows;
  };
  const absentOr=<T>(value:T|null|undefined):T|null=>{if(value===undefined)existingStorageUnavailable();return value;};
  const occurrencesOf=async(ctx:AuthorizedMainContext):Promise<ReadonlyMap<string,OccurrenceSnapshot>>=>{
    const listed=ownIndexed(await SessionOccurrence.selectAll().where(p=>mainScope(p,ctx).and(p.session.equals({id:sessionId}))).exec(binding.dataset),existingStorageUnavailable);
    const occurrences=new Map<string,OccurrenceSnapshot>();
    for(let index=0;index<listed.length;index+=1){
      const item=listed[index];
      if(item===undefined)existingStorageUnavailable();
      const occurrence=requireOne(readOccurrence(item));
      if(!inScope(occurrence,ctx)||occurrence.sessionId!==sessionId||occurrences.has(occurrence.id))existingStorageUnavailable();
      occurrences.set(occurrence.id,occurrence);
    }
    return occurrences;
  };
  const registrantsOf=async(ctx:AuthorizedMainContext):Promise<readonly ReadRegistrant[]>=>{
    const rows=await many(SessionProviderRegistrant.selectAll().where(p=>mainScope(p,ctx).and(p.session.equals({id:sessionId}))).exec(binding.dataset));
    for(let index=0;index<rows.length;index+=1){const row=rows[index];if(!row||row.identity.sessionId!==sessionId)existingStorageUnavailable();}
    return rows;
  };
  const canonical= (ctx:AuthorizedMainContext,row:RegistrantIdentity):boolean=>{
    const material=tuple(ctx,row),personId=digest(JSON.stringify(['person',...material])),aliasId=digest(JSON.stringify(['alias',...material]));
    return gate.id(ctx,'provider-registrant',JSON.stringify(material))===row.id&&personId===row.personId&&aliasId===row.aliasId;
  };
  const coherent=(ctx:AuthorizedMainContext,row:ReadRegistrant,connectionId:string,accountId:string,occurrences:ReadonlyMap<string,OccurrenceSnapshot>):void=>{
    const identity=row.identity;
    if(!inScope(identity,ctx)||!knownState(row.state)||identity.connectionId!==connectionId||identity.sessionId!==sessionId||identity.providerAccountId!==accountId||!occurrences.has(identity.occurrenceId)||!canonical(ctx,identity))refused();
  };
  const stamp=():{recordedAtTime:number;recordedAt:Date}=>{
    const clock=now(),recordedAtTime=clock instanceof Date?clock.getTime():Number.NaN;
    if(!Number.isFinite(recordedAtTime))throw new Error('Provider registrant persistence unconfirmed');
    return {recordedAtTime,recordedAt:new Date(recordedAtTime)};
  };
  const decrypt=(ctx:AuthorizedMainContext,row:ReadRegistrant):ObservedPayload=>readPayload(codec.open<unknown>(row.encryptedRegistrant,aad(ctx,{connectionId:row.identity.connectionId,providerAccountId:row.identity.providerAccountId,sessionId:row.identity.sessionId,occurrenceId:row.identity.occurrenceId,providerRegistrantId:row.identity.providerRegistrantId,email:'',joinUrl:''},row.identity.personId,row.identity.aliasId)));
  const sessionOf=async(ctx:AuthorizedMainContext):Promise<SessionSnapshot>=>{
    const session=await one(Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(binding.dataset),readSession);
    if(!inScope(session,ctx)||session.id!==sessionId)refused();
    return session;
  };
  const freshen=async(ctx:AuthorizedMainContext,operation:'read'|'write',reservedConnectionId:string,occurrenceId?:string):Promise<{connectionId:string;providerSessionId:string;providerAccountId:string;providerRegistrationMode?:SessionSnapshot['providerRegistrationMode'];providerOccurrenceId?:string;occurrences:ReadonlyMap<string,OccurrenceSnapshot>}>=>{
    await reauthorize();
    const admitted=await gate.admit(context,operation);
    if(admitted.organizationId!==ctx.organizationId||admitted.applicationId!==ctx.applicationId||admitted.environmentId!==ctx.environmentId||admitted.actorId!==ctx.actorId||admitted.branchId!=='main')refused();
    const session=await sessionOf(admitted);
    if(session.connectionId!==reservedConnectionId)refused();
    const occurrences=await occurrencesOf(admitted);
    let providerOccurrenceId:string|undefined;
    if(occurrenceId!==undefined){
      const occurrence=occurrences.get(occurrenceId);
      if(!occurrence||!inScope(occurrence,admitted)||occurrence.id!==occurrenceId||occurrence.sessionId!==sessionId||occurrence.state==='cancelled')refused();
      providerOccurrenceId=occurrence.providerOccurrenceId;
    }
    const connection=await one(SessionConnection.selectAll().where(p=>p.equals({id:session.connectionId}).and(mainScope(p,admitted))).one().exec(binding.dataset),readConnection);
    if(!inScope(connection,admitted)||connection.id!==session.connectionId||connection.providerKind!=='zoom'||connection.health!=='connected'||!connection.grants.includes(admitted.applicationId))refused();
    return {connectionId:connection.id,providerSessionId:session.providerSessionId,providerAccountId:connection.providerAccountId,occurrences,...(session.providerRegistrationMode!==undefined?{providerRegistrationMode:session.providerRegistrationMode}:{}),...(providerOccurrenceId!==undefined?{providerOccurrenceId}:{})};
  };
  const matchesFetched=(mode:SessionSnapshot['providerRegistrationMode'],occurrence:OccurrenceSnapshot,occurrences:ReadonlyMap<string,OccurrenceSnapshot>,providerSessionId:string,providerOccurrenceId:string|undefined,sessionProviderSessionId:string,stamp:boolean):void=>{
    if(providerSessionId!==sessionProviderSessionId)refused();
    if(stamp&&(mode===undefined||mode==='unsupported:v1'))refused();
    const omitted=mode==='zoom:scheduled:v1'&&occurrence.providerOccurrenceId==='single'&&soleSingle(occurrences,occurrence.id);
    if(providerOccurrenceId===undefined){if(!omitted)refused();return;}
    if(omitted||providerOccurrenceId!==occurrence.providerOccurrenceId)refused();
    if(stamp&&mode!=='zoom:scheduled:v1'&&mode!=='zoom:recurring:1:v1'&&mode!=='zoom:recurring:2:v1'&&mode!=='zoom:recurring:3:v1')refused();
  };
  const confirm=async(ctx:AuthorizedMainContext,id:string,expected:{revision:string;dataRevision:string;state:string;encryptedRegistrant:string;recordedAtTime:number;present:boolean;identity:RegistrantIdentity}):Promise<void>=>{
    const saved=readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(binding.dataset));
    if(!saved)throw new Error('Provider registrant persistence unconfirmed');
    const row=saved.identity;
    if(row.id!==expected.identity.id||row.organizationId!==expected.identity.organizationId||row.applicationId!==expected.identity.applicationId||row.environmentId!==expected.identity.environmentId||row.branchId!=='main'||
      row.connectionId!==expected.identity.connectionId||row.sessionId!==expected.identity.sessionId||row.occurrenceId!==expected.identity.occurrenceId||row.providerRegistrantId!==expected.identity.providerRegistrantId||
      row.providerAccountId!==expected.identity.providerAccountId||row.personId!==expected.identity.personId||row.aliasId!==expected.identity.aliasId||saved.revision!==expected.revision||saved.dataRevision!==expected.dataRevision||
      saved.state!==expected.state||saved.encryptedRegistrant!==expected.encryptedRegistrant||saved.recordedAtTime!==expected.recordedAtTime||saved.present!==expected.present)throw new Error('Provider registrant persistence unconfirmed');
  };
  const run=async<T>(operation:'read'|'write',occurrenceIds:readonly string[],
    body:(ctx:AuthorizedMainContext,verify:(occurrenceId?:string)=>ReturnType<typeof freshen>)=>Promise<T>,shared=false):Promise<T>=>{
    const admitted=await gate.admit(context,operation);
    await reauthorize();
    const session=await sessionOf(admitted);
    const paths=occurrenceIds.length
      ?occurrenceIds.map(id=>sessionSchedulePath(admitted,session.connectionId,sessionId,id))
      :[sessionSchedulePath(admitted,session.connectionId,sessionId)];
    const guarded=async()=>{
      const ctx=await gate.admit(context,operation);
      await reauthorize();
      if((await sessionOf(ctx)).connectionId!==session.connectionId)refused();
      return body(ctx,occurrenceId=>freshen(ctx,operation,session.connectionId,occurrenceId));
    };
    return shared?coordinator.readSchedule(paths,guarded,true):coordinator.runSchedule(paths,guarded);
  };
  return {
    list:()=>run('read',[],async(ctx,verify)=>{
      const rows=await registrantsOf(ctx),opened=await verify();
      const observations:ProviderRegistryObservation[]=[];
      for(let index=0;index<rows.length;index+=1){
        const row=rows[index];
        if(!row)existingStorageUnavailable();
        const current=await verify();
        if(current.connectionId!==opened.connectionId||current.providerSessionId!==opened.providerSessionId||current.providerAccountId!==opened.providerAccountId||row.identity.providerAccountId!==current.providerAccountId)refused();
        coherent(ctx,row,current.connectionId,current.providerAccountId,current.occurrences);
        const payload=decrypt(ctx,row);
        const occurrence=current.occurrences.get(row.identity.occurrenceId);
        if(!occurrence)refused();
        const providerOccurrenceId=current.providerRegistrationMode==='zoom:scheduled:v1'&&occurrence.providerOccurrenceId==='single'&&soleSingle(current.occurrences,occurrence.id)?undefined:occurrence.providerOccurrenceId;
        observations.push(publish(row,payload.email,payload.joinUrl,current.providerSessionId,providerOccurrenceId));
      }
      return Object.freeze(observations);
    },true),
    compareOccurrences:(inputs)=>{
      const groups=inputs.map(copyObserve);
      return run('read',[],async(ctx,verify)=>{
        const current=await verify();
        const incoming=new Map<string,Map<string,ObservedRegistrant>>();
        for(const group of groups){
          const occurrence=current.occurrences.get(group.occurrenceId);
          if(!occurrence||occurrence.state==='cancelled'||group.providerAccountId!==current.providerAccountId||incoming.has(group.occurrenceId))refused();
          const members=new Map<string,ObservedRegistrant>();
          for(const registrant of group.registrants){
            if(registrant.connectionId!==current.connectionId)refused();
            matchesFetched(current.providerRegistrationMode,occurrence,current.occurrences,registrant.providerSessionId,registrant.providerOccurrenceId,current.providerSessionId,true);
            members.set(registrant.providerRegistrantId,registrant);
          }
          incoming.set(group.occurrenceId,members);
        }
        const changed=new Set<string>();
        const observations=new Map<string,ProviderRegistryObservation[]>();
        for(const id of incoming.keys())observations.set(id,[]);
        for(const row of await registrantsOf(ctx)){
          const occurrenceId=row.identity.occurrenceId;
          const members=incoming.get(occurrenceId);
          if(!members||row.present===false)continue;
          coherent(ctx,row,current.connectionId,current.providerAccountId,current.occurrences);
          const fetched=members.get(row.identity.providerRegistrantId);
          if(!fetched){changed.add(occurrenceId);continue;}
          members.delete(row.identity.providerRegistrantId);
          const prior=decrypt(ctx,row);
          const witness=providerRegistryCompletedObservationRevision(ctx,{
            ...row.identity,revision:row.revision,dataRevision:row.dataRevision,state:row.state,present:true,
            providerSessionId:fetched.providerSessionId,...(fetched.providerOccurrenceId===undefined?{}:{providerOccurrenceId:fetched.providerOccurrenceId}),
          });
          if(row.present!==true||row.state!==fetched.state||prior.email!==fetched.email||prior.joinUrl!==fetched.joinUrl||
            row.completedObservationRevision!==witness){
            changed.add(occurrenceId);
          }else{
            observations.get(occurrenceId)?.push(publish(row,prior.email,prior.joinUrl,fetched.providerSessionId,fetched.providerOccurrenceId));
          }
        }
        for(const [occurrenceId,members] of incoming){if(members.size)changed.add(occurrenceId);}
        for(const occurrenceId of changed)observations.delete(occurrenceId);
        await reauthorize();
        await gate.admit(context,'read');
        return {changed,unchanged:observations};
      },true);
    },
    observe:(input)=>{
      const copy=copyObserve(input);
      return run('write',[copy.occurrenceId],async(ctx,verify)=>{
        const session=await sessionOf(ctx);
        const initialOccurrence=await one(SessionOccurrence.selectAll().where(p=>p.equals({id:copy.occurrenceId}).and(mainScope(p,ctx))).one().exec(binding.dataset),readOccurrence);
        if(!inScope(initialOccurrence,ctx)||initialOccurrence.id!==copy.occurrenceId||initialOccurrence.sessionId!==sessionId||initialOccurrence.state==='cancelled')refused();
        const current=await verify(copy.occurrenceId);
        const occurrence=current.occurrences.get(copy.occurrenceId);
        if(!occurrence||occurrence.state==='cancelled')refused();
        if(current.providerAccountId!==copy.providerAccountId||current.connectionId!==session.connectionId||current.providerSessionId!==session.providerSessionId)refused();
        for(let index=0;index<copy.registrants.length;index+=1){
          const registrant=copy.registrants[index];
          if(!registrant)refused();
          if(registrant.connectionId!==current.connectionId)refused();
          matchesFetched(current.providerRegistrationMode,occurrence,current.occurrences,registrant.providerSessionId,registrant.providerOccurrenceId,current.providerSessionId,false);
        }
        const existingRows=await registrantsOf(ctx);
        for(let index=0;index<existingRows.length;index+=1){
          const row=existingRows[index];
          if(!row)existingStorageUnavailable();
          if(row.identity.occurrenceId!==copy.occurrenceId)continue;
          coherent(ctx,row,current.connectionId,copy.providerAccountId,current.occurrences);
        }
        const plans:{registrant:ObservedRegistrant;identity:RegistrantIdentity;creating:boolean;revision:string;dataRevision:string;encryptedRegistrant:string;payload:ObservedPayload}[]=[];
        for(let index=0;index<copy.registrants.length;index+=1){
          const registrant=copy.registrants[index];
          if(!registrant)refused();
          const material=tuple(ctx,{connectionId:current.connectionId,sessionId,occurrenceId:copy.occurrenceId,providerRegistrantId:registrant.providerRegistrantId});
          const personId=digest(JSON.stringify(['person',...material])),aliasId=digest(JSON.stringify(['alias',...material])),id=gate.id(ctx,'provider-registrant',JSON.stringify(material));
          const loaded=absentOr(readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(binding.dataset)));
          const fresh=await verify(copy.occurrenceId);
          const freshOccurrence=fresh.occurrences.get(copy.occurrenceId);
          if(!freshOccurrence||freshOccurrence.state==='cancelled')refused();
          matchesFetched(fresh.providerRegistrationMode,freshOccurrence,fresh.occurrences,registrant.providerSessionId,registrant.providerOccurrenceId,fresh.providerSessionId,false);
          if(fresh.providerAccountId!==copy.providerAccountId||fresh.connectionId!==current.connectionId||fresh.providerSessionId!==registrant.providerSessionId)refused();
          const identity:RegistrantIdentity={id,organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main',connectionId:fresh.connectionId,sessionId,occurrenceId:copy.occurrenceId,providerRegistrantId:registrant.providerRegistrantId,providerAccountId:copy.providerAccountId,personId,aliasId};
          if(loaded===null){
            const payload:ObservedPayload={email:registrant.email,...(registrant.joinUrl!==undefined?{joinUrl:registrant.joinUrl}:{})};
            plans.push({registrant,creating:true,revision:randomUUID(),dataRevision:randomUUID(),encryptedRegistrant:codec.seal(payload,aad(ctx,{connectionId:fresh.connectionId,providerAccountId:copy.providerAccountId,sessionId,occurrenceId:copy.occurrenceId,providerRegistrantId:registrant.providerRegistrantId,email:'',joinUrl:''},personId,aliasId)),payload,identity});
            continue;
          }
          const row=loaded.identity;
          if(row.id!==id||!inScope(row,ctx)||row.connectionId!==fresh.connectionId||row.sessionId!==sessionId||row.occurrenceId!==copy.occurrenceId||row.providerRegistrantId!==registrant.providerRegistrantId||row.personId!==personId||row.aliasId!==aliasId||row.providerAccountId!==copy.providerAccountId||!knownState(loaded.state))refused();
          const prior=decrypt(ctx,loaded);
          const payload:ObservedPayload={email:registrant.email,...(prior.name!==undefined?{name:prior.name}:{}),...(registrant.joinUrl!==undefined?{joinUrl:registrant.joinUrl}:{})};
          const changed=!samePayload(prior,payload),presenceChanged=loaded.present!==true,stateChanged=loaded.state!==registrant.state;
          plans.push({registrant,creating:false,revision:presenceChanged||stateChanged?randomUUID():loaded.revision,dataRevision:changed?randomUUID():loaded.dataRevision,
            encryptedRegistrant:changed?codec.seal(payload,aad(ctx,{connectionId:fresh.connectionId,providerAccountId:copy.providerAccountId,sessionId,occurrenceId:copy.occurrenceId,providerRegistrantId:registrant.providerRegistrantId,email:'',joinUrl:''},personId,aliasId)):loaded.encryptedRegistrant,payload,identity});
        }
        const observations:ProviderRegistryObservation[]=[];
        for(let index=0;index<plans.length;index+=1){
          const plan=plans[index];
          if(!plan)existingStorageUnavailable();
          const fresh=await verify(copy.occurrenceId);
          const freshOccurrence=fresh.occurrences.get(copy.occurrenceId);
          if(!freshOccurrence||freshOccurrence.state==='cancelled')refused();
          matchesFetched(fresh.providerRegistrationMode,freshOccurrence,fresh.occurrences,plan.registrant.providerSessionId,plan.registrant.providerOccurrenceId,fresh.providerSessionId,false);
          if(fresh.providerAccountId!==copy.providerAccountId||fresh.connectionId!==plan.identity.connectionId||fresh.providerSessionId!==plan.registrant.providerSessionId)refused();
          const recorded=stamp(),written={connection:{id:plan.identity.connectionId},session:{id:sessionId},occurrence:{id:copy.occurrenceId},providerRegistrantId:plan.identity.providerRegistrantId,providerAccountId:copy.providerAccountId,personId:plan.identity.personId,aliasId:plan.identity.aliasId,revision:plan.revision,dataRevision:plan.dataRevision,state:plan.registrant.state,present:true as const,recordedAt:recorded.recordedAt,encryptedRegistrant:plan.encryptedRegistrant};
          if(plan.creating)await SessionProviderRegistrant.create({...scopeFields(ctx),...written}).withId(plan.identity.id).exec(binding.dataset);
          else await SessionProviderRegistrant.update(written).where(p=>p.equals({id:plan.identity.id}).and(mainScope(p,ctx))).exec(binding.dataset);
          await confirm(ctx,plan.identity.id,{revision:plan.revision,dataRevision:plan.dataRevision,state:plan.registrant.state,encryptedRegistrant:plan.encryptedRegistrant,recordedAtTime:recorded.recordedAtTime,present:true,identity:plan.identity});
          observations.push(Object.freeze({id:plan.identity.id,personId:plan.identity.personId,aliasId:plan.identity.aliasId,connectionId:plan.identity.connectionId,sessionId,occurrenceId:copy.occurrenceId,providerRegistrantId:plan.identity.providerRegistrantId,providerAccountId:copy.providerAccountId,providerSessionId:plan.registrant.providerSessionId,revision:plan.revision,dataRevision:plan.dataRevision,state:plan.registrant.state,present:true,usable:routeUsable(true,plan.registrant.state,plan.payload.email,plan.payload.joinUrl),...(plan.registrant.providerOccurrenceId===undefined?{}:{providerOccurrenceId:plan.registrant.providerOccurrenceId})}));
        }
        return Object.freeze(observations);
      });
    },
    markMissing:(input)=>{
      const providerAccountId=identifier(input.providerAccountId),occurrenceIds=copyIdList(input.occurrenceIds),seenIds=copyIdList(input.seenIds);
      return run('write',occurrenceIds,async(ctx,verify)=>{
        const current=await verify();
        if(current.providerAccountId!==providerAccountId)refused();
        for(let index=0;index<occurrenceIds.length;index+=1){
          const occurrenceId=occurrenceIds[index];
          if(occurrenceId===undefined)refused();
          const occurrence=current.occurrences.get(occurrenceId);
          if(!occurrence||occurrence.state==='cancelled')refused();
        }
        const coverage=new Set(occurrenceIds),seen=new Set(seenIds);
        const rows=await registrantsOf(ctx),affected:ReadRegistrant[]=[];
        for(let index=0;index<rows.length;index+=1){
          const row=rows[index];
          if(!row)existingStorageUnavailable();
          if(!coverage.has(row.identity.occurrenceId))continue;
          coherent(ctx,row,current.connectionId,providerAccountId,current.occurrences);
          affected.push(row);
        }
        const affectedIds=new Set(affected.map(row=>row.identity.id));
        for(const id of seen){if(!affectedIds.has(id))refused();}
        const missing=affected.filter(row=>!seen.has(row.identity.id)&&row.present!==false);
        for(let index=0;index<missing.length;index+=1){
          const row=missing[index];
          if(!row)existingStorageUnavailable();
          const loaded=absentOr(readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id:row.identity.id}).and(mainScope(p,ctx))).one().exec(binding.dataset)));
          if(loaded===null)refused();
          const fresh=await verify(row.identity.occurrenceId);
          if(fresh.providerAccountId!==providerAccountId||fresh.connectionId!==row.identity.connectionId||fresh.providerSessionId!==current.providerSessionId)refused();
          coherent(ctx,loaded,fresh.connectionId,providerAccountId,fresh.occurrences);
          if(loaded.identity.id!==row.identity.id||loaded.identity.connectionId!==row.identity.connectionId||loaded.identity.sessionId!==row.identity.sessionId||loaded.identity.occurrenceId!==row.identity.occurrenceId||loaded.identity.providerRegistrantId!==row.identity.providerRegistrantId||loaded.identity.providerAccountId!==row.identity.providerAccountId||loaded.identity.personId!==row.identity.personId||loaded.identity.aliasId!==row.identity.aliasId||loaded.encryptedRegistrant!==row.encryptedRegistrant||loaded.dataRevision!==row.dataRevision||loaded.state!==row.state||loaded.present!==row.present||loaded.revision!==row.revision)refused();
          const revision=randomUUID(),recorded=stamp();
          await SessionProviderRegistrant.update({connection:{id:loaded.identity.connectionId},session:{id:sessionId},occurrence:{id:loaded.identity.occurrenceId},providerRegistrantId:loaded.identity.providerRegistrantId,providerAccountId,personId:loaded.identity.personId,aliasId:loaded.identity.aliasId,revision,dataRevision:loaded.dataRevision,state:loaded.state,present:false,recordedAt:recorded.recordedAt,encryptedRegistrant:loaded.encryptedRegistrant}).where(p=>p.equals({id:loaded.identity.id}).and(mainScope(p,ctx))).exec(binding.dataset);
          await confirm(ctx,loaded.identity.id,{revision,dataRevision:loaded.dataRevision,state:loaded.state,encryptedRegistrant:loaded.encryptedRegistrant,recordedAtTime:recorded.recordedAtTime,present:false,identity:loaded.identity});
        }
      });
    },
    complete:(input)=>{
      const copy=(()=>{
        try{
          let providerAccountId:unknown,occurrenceIds:unknown,observations:unknown;
          try{providerAccountId=Reflect.get(input,'providerAccountId');occurrenceIds=Reflect.get(input,'occurrenceIds');observations=Reflect.get(input,'observations');}catch{refused();}
          const account=identifier(providerAccountId),ids=copyIdList(occurrenceIds);
          if(!ids.length)refused();
          const listed=ownIndexed(observations,refused),seen=new Map<string,CopiedCompletion>(),copied:CopiedCompletion[]=[];
          for(let index=0;index<listed.length;index+=1){
            const item=listed[index];
            if(item===undefined)refused();
            const observation=copyCompletion(item),previous=seen.get(observation.id);
            if(previous){if(previous.personId!==observation.personId||previous.aliasId!==observation.aliasId||previous.connectionId!==observation.connectionId||previous.sessionId!==observation.sessionId||previous.occurrenceId!==observation.occurrenceId||previous.providerRegistrantId!==observation.providerRegistrantId||previous.providerAccountId!==observation.providerAccountId||previous.providerSessionId!==observation.providerSessionId||previous.providerOccurrenceId!==observation.providerOccurrenceId||previous.revision!==observation.revision||previous.dataRevision!==observation.dataRevision||previous.state!==observation.state)refused();continue;}
            seen.set(observation.id,observation);copied.push(observation);
          }
          return {providerAccountId:account,occurrenceIds:ids,observations:copied};
        }catch{refused();}
      })();
      return run('write',copy.occurrenceIds,async(ctx,verify)=>{
        const opened=await verify();
        if(opened.providerAccountId!==copy.providerAccountId)refused();
        for(let index=0;index<copy.occurrenceIds.length;index+=1){
          const occurrenceId=copy.occurrenceIds[index];
          if(occurrenceId===undefined)refused();
          const occurrence=opened.occurrences.get(occurrenceId);
          if(!occurrence||occurrence.state==='cancelled')refused();
        }
        const prepared:{row:ReadRegistrant;providerSessionId:string;providerOccurrenceId?:string}[]=[];
        for(let index=0;index<copy.observations.length;index+=1){
          const observation=copy.observations[index];
          if(!observation)existingStorageUnavailable();
          if(observation.providerAccountId!==copy.providerAccountId||observation.sessionId!==sessionId||!copy.occurrenceIds.includes(observation.occurrenceId)||observation.present!==true)refused();
          const loaded=absentOr(readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id:observation.id}).and(mainScope(p,ctx))).one().exec(binding.dataset)));
          if(loaded===null)refused();
          const current=await verify(observation.occurrenceId);
          const occurrence=current.occurrences.get(observation.occurrenceId);
          if(!occurrence||occurrence.state==='cancelled')refused();
          matchesFetched(current.providerRegistrationMode,occurrence,current.occurrences,observation.providerSessionId,observation.providerOccurrenceId,current.providerSessionId,true);
          if(current.providerAccountId!==copy.providerAccountId||current.connectionId!==opened.connectionId||current.providerSessionId!==observation.providerSessionId)refused();
          coherent(ctx,loaded,current.connectionId,copy.providerAccountId,current.occurrences);
          const row=loaded.identity;
          if(row.id!==observation.id||row.personId!==observation.personId||row.aliasId!==observation.aliasId||row.connectionId!==observation.connectionId||row.sessionId!==observation.sessionId||row.occurrenceId!==observation.occurrenceId||row.providerRegistrantId!==observation.providerRegistrantId||row.providerAccountId!==observation.providerAccountId||loaded.revision!==observation.revision||loaded.dataRevision!==observation.dataRevision||loaded.state!==observation.state||loaded.present!==true)refused();
          decrypt(ctx,loaded);
          prepared.push({row:loaded,providerSessionId:observation.providerSessionId,...(observation.providerOccurrenceId===undefined?{}:{providerOccurrenceId:observation.providerOccurrenceId})});
        }
        for(let index=0;index<prepared.length;index+=1){
          const source=prepared[index];
          if(!source)existingStorageUnavailable();
          const loaded=absentOr(readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id:source.row.identity.id}).and(mainScope(p,ctx))).one().exec(binding.dataset)));
          if(loaded===null)refused();
          const fresh=await verify(source.row.identity.occurrenceId);
          const latest=fresh.occurrences.get(source.row.identity.occurrenceId);
          if(!latest||latest.state==='cancelled')refused();
          matchesFetched(fresh.providerRegistrationMode,latest,fresh.occurrences,source.providerSessionId,source.providerOccurrenceId,fresh.providerSessionId,true);
          if(fresh.providerAccountId!==copy.providerAccountId||fresh.connectionId!==source.row.identity.connectionId||fresh.providerSessionId!==source.providerSessionId)refused();
          coherent(ctx,loaded,fresh.connectionId,copy.providerAccountId,fresh.occurrences);
          if(loaded.identity.id!==source.row.identity.id||loaded.identity.connectionId!==source.row.identity.connectionId||loaded.identity.sessionId!==source.row.identity.sessionId||loaded.identity.occurrenceId!==source.row.identity.occurrenceId||loaded.identity.providerRegistrantId!==source.row.identity.providerRegistrantId||loaded.identity.providerAccountId!==source.row.identity.providerAccountId||loaded.identity.personId!==source.row.identity.personId||loaded.identity.aliasId!==source.row.identity.aliasId||loaded.revision!==source.row.revision||loaded.dataRevision!==source.row.dataRevision||loaded.state!==source.row.state||loaded.present!==source.row.present||loaded.encryptedRegistrant!==source.row.encryptedRegistrant||loaded.recordedAtTime!==source.row.recordedAtTime)refused();
          const completedObservationRevision=completionOf(loaded,source.providerSessionId,source.providerOccurrenceId);
          if(loaded.completedObservationRevision===completedObservationRevision)continue;
          await SessionProviderRegistrant.update({completedObservationRevision}).where(p=>p.equals({id:loaded.identity.id}).and(mainScope(p,ctx))).exec(binding.dataset);
          const saved=readRegistrant(await SessionProviderRegistrant.selectAll().where(p=>p.equals({id:loaded.identity.id}).and(mainScope(p,ctx))).one().exec(binding.dataset));
          if(!saved||saved.identity.id!==loaded.identity.id||saved.identity.organizationId!==loaded.identity.organizationId||saved.identity.applicationId!==loaded.identity.applicationId||saved.identity.environmentId!==loaded.identity.environmentId||saved.identity.branchId!=='main'||saved.identity.connectionId!==loaded.identity.connectionId||saved.identity.sessionId!==loaded.identity.sessionId||saved.identity.occurrenceId!==loaded.identity.occurrenceId||saved.identity.providerRegistrantId!==loaded.identity.providerRegistrantId||saved.identity.providerAccountId!==loaded.identity.providerAccountId||saved.identity.personId!==loaded.identity.personId||saved.identity.aliasId!==loaded.identity.aliasId||saved.revision!==loaded.revision||saved.dataRevision!==loaded.dataRevision||saved.state!==loaded.state||saved.present!==true||saved.encryptedRegistrant!==loaded.encryptedRegistrant||saved.recordedAtTime!==loaded.recordedAtTime||saved.completedObservationRevision!==completedObservationRevision)throw new Error('Provider registrant persistence unconfirmed');
        }
      });
    },
  };
}
