import {isMissingZoomMeeting} from '../providers/zoom/ZoomHttp.js';
import {randomUUID} from 'node:crypto';
import {Session,SessionOccurrence,SessionConnection,SessionReminderPolicy,SessionReminderAudience,SessionSyncCheckpoint} from '../../shapes/models.js';
import type {AuthorizedMainContext,SessionChangePublisher} from '../../index.js';
import type {SessionProvider} from '../../contracts/provider.js';
import {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import {MainSessionStore,SessionProcessCoordinator,mainScope,sessionSchedulePath,SessionMainAccessError,identifier,type MainSessionBinding} from './context.js';
import type {ProviderSnapshot} from '../../contracts/provider.js';
import type {ProviderRegistryConfiguration} from '../configuration.js';
import {seriesRegistrantAudience} from './seriesRegistrantAudience.js';
import {providerRegistryCoverageRevision,deriveProviderRegistrationMode,type ProviderRegistrationMode} from './registryCoverage.js';
import {ZoomApiError} from '../providers/zoom/ZoomHttp.js';
import {MainProviderRegistrantCollector,ProviderRegistrantCollectionError,type ProviderRegistrantCollectionRequest} from './collectProviderRegistrants.js';
import {createProviderRegistrySessionPort,providerRosterWitness,type ProviderRegistryObservation} from './registry.js';
import {sameProviderRosterWitness,sealRegistryRefreshEvidence} from './registryRefreshEvidence.js';
import {OccurrenceReminderStore} from './occurrenceReminders.js';
import {providerRegistryCompletedObservationRevision} from './registryIdentity.js';
import type {ProviderRegistryRouting} from './registryRouting.js';

export type ProviderRegistryResult = {
  state:'synced'|'stale'|'repair-required'|'setup-required';
  counts:{present:number;approved:number;pending:number;rejected:number;missing:number};
  lastCompleteAt?:string;
};

export class ProviderRegistrySetupRequiredError extends Error {
  readonly code='setup-required';
  readonly message='Provider registry setup required';
  constructor(){super('Provider registry setup required');this.name='ProviderRegistrySetupRequiredError';}
}

export class ProviderRegistryUnavailableError extends Error {
  readonly code='unavailable';
  readonly message='Provider registry unavailable';
  constructor(){super('Provider registry unavailable');this.name='ProviderRegistryUnavailableError';}
}

const unavailable:()=>never=()=>{throw new ProviderRegistryUnavailableError();};

/** Opt-in backend observation only; no original exception or runtime identity escapes. */
export interface ProviderRegistryDiagnostic {
  readonly site:'domain-admission'|'session-read'|'connection-read'|'policy-read'|'audience-read'|'occurrence-read'|'checkpoint-read'|'snapshot-check'|'health-write'|'provider-read'|'provider-list'|'collector'|'projection'|'result';
  readonly kind:'access-denied'|'setup-required'|'registry-unavailable'|'snapshot-changed'|'collection-incomplete'|'zoom-api'|'unexpected';
  readonly code?:'network-unavailable'|'grant-disconnected'|'invalid-response'|'provider-backoff'|'http-401'|'http-403'|'http-429'|'http-other-4xx'|'http-5xx'|'other';
}
export type ProviderRegistryDiagnosticObserver=(event:ProviderRegistryDiagnostic)=>void|Promise<void>;
type RegistryReporter=(site:ProviderRegistryDiagnostic['site'],error:unknown)=>void;
function registryReporter(observer:ProviderRegistryDiagnosticObserver|undefined):RegistryReporter {
  let reported=false;
  return (site,error)=>{
    if(!observer||reported)return;
    reported=true;
    let kind:ProviderRegistryDiagnostic['kind']='unexpected',code:ProviderRegistryDiagnostic['code'];
    try{
      if(error instanceof SessionMainAccessError)kind='access-denied';
      else if(error instanceof ProviderRegistrySetupRequiredError)kind='setup-required';
      else if(error instanceof ProviderRegistryUnavailableError)kind='registry-unavailable';
      else if(error instanceof RegistrySnapshotChangedError)kind='snapshot-changed';
      else if(error instanceof ProviderRegistrantCollectionError)kind='collection-incomplete';
      else if(error instanceof ZoomApiError){
        kind='zoom-api';
        const suppliedCode=error.code,status=error.status;
        switch(suppliedCode){
          case 'network-unavailable':case 'grant-disconnected':case 'invalid-response':case 'provider-backoff':code=suppliedCode;break;
          default:code=status===401?'http-401':status===403?'http-403':status===429?'http-429':typeof status==='number'&&Number.isInteger(status)&&status>=400&&status<500?'http-other-4xx':typeof status==='number'&&Number.isInteger(status)&&status>=500&&status<600?'http-5xx':'other';
        }
      }
    }catch{kind='unexpected';code=undefined;}
    const event:ProviderRegistryDiagnostic=Object.freeze({site,kind,...(code!==undefined?{code}:{})});
    try{void Promise.resolve(observer(event)).catch(()=>{});}catch{/* Observation never changes the operation. */}
  };
}


type RegistrySessionSnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  connectionId:string;providerSessionId:string;revision:string;checkpointId?:string;providerRegistrationMode?:ProviderRegistrationMode;
};

function text(value:unknown):string {
  if(typeof value!=='string')unavailable();
  try{return identifier(value);}catch{unavailable();}
}

function scope(value:object):{organizationId:string;applicationId:string;environmentId:string;branchId:'main'} {
  let organizationId:unknown,applicationId:unknown,environmentId:unknown,branchId:unknown;
  try{
    organizationId=Reflect.get(value,'organizationId');
    applicationId=Reflect.get(value,'applicationId');
    environmentId=Reflect.get(value,'environmentId');
    branchId=Reflect.get(value,'branchId');
  }catch{unavailable();}
  if(branchId!=='main')unavailable();
  return {organizationId:text(organizationId),applicationId:text(applicationId),environmentId:text(environmentId),branchId:'main'};
}

function relationId(value:unknown):string {
  if(typeof value!=='object'||value===null||Array.isArray(value))unavailable();
  let id:unknown;
  try{id=Reflect.get(value,'id');}catch{unavailable();}
  return text(id);
}

function readRegistrySession(value:unknown):RegistrySessionSnapshot|null {
  if(value===null)return null;
  if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
  try{
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const providerSessionId=text(Reflect.get(value,'providerSessionId'));
    const revision=text(Reflect.get(value,'revision'));
    const connectionId=relationId(Reflect.get(value,'connection'));
    const checkpoint=Reflect.get(value,'syncCheckpoint')??undefined;
    const checkpointId=checkpoint===undefined?undefined:relationId(checkpoint);
    const modeValue=Reflect.get(value,'providerRegistrationMode')??undefined;
    const snapshot:RegistrySessionSnapshot={...copied,id,connectionId,providerSessionId,revision};
    if(checkpointId!==undefined)snapshot.checkpointId=checkpointId;
    if(modeValue!==undefined){
      if(modeValue!=='zoom:scheduled:v1'&&modeValue!=='zoom:recurring:1:v1'&&modeValue!=='zoom:recurring:2:v1'&&modeValue!=='zoom:recurring:3:v1'&&modeValue!=='unsupported:v1')unavailable();
      snapshot.providerRegistrationMode=modeValue;
    }
    return snapshot;
  }catch{unavailable();}
}

type RegistryConnectionSnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  providerKind:string;providerAccountId:string;health:string;grants:readonly string[];
};

function indexedStrings(value:unknown):readonly string[] {
  if(!Array.isArray(value))unavailable();
  let length=0;
  try{length=value.length;}catch{unavailable();}
  if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
  const grants:string[]=[];
  for(let index=0;index<length;index+=1){
    let item:unknown;
    try{if(!(index in value))unavailable();item=value[index];}catch{unavailable();}
    grants.push(text(item));
  }
  return Object.freeze(grants);
}

function readRegistryConnection(value:unknown):RegistryConnectionSnapshot|null {
  if(value===null)return null;
  if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
  try{
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const providerKind=text(Reflect.get(value,'providerKind'));
    const providerAccountId=text(Reflect.get(value,'providerAccountId'));
    const health=text(Reflect.get(value,'health'));
    const grants=indexedStrings(Reflect.get(value,'grantedApplicationIds'));
    return Object.freeze({...copied,id,providerKind,providerAccountId,health,grants});
  }catch{unavailable();}
}

function finiteEpoch(value:unknown):number {
  if(!(value instanceof Date))unavailable();
  let time=Number.NaN;
  try{time=value.getTime();}catch{unavailable();}
  if(!Number.isFinite(time))unavailable();
  return time;
}

type RegistryOccurrenceSnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  sessionId:string;providerOccurrenceId:string;state:string;revision:string;startUtc:number;endUtc:number;
};

function readRegistryOccurrence(value:unknown):RegistryOccurrenceSnapshot|null {
  if(value===null)return null;
  if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
  try{
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const sessionId=relationId(Reflect.get(value,'session'));
    const providerOccurrenceId=text(Reflect.get(value,'providerOccurrenceId'));
    const state=text(Reflect.get(value,'state'));
    const revision=text(Reflect.get(value,'revision'));
    const startUtc=finiteEpoch(Reflect.get(value,'startUtc'));
    const endUtc=finiteEpoch(Reflect.get(value,'endUtc'));
    if(!(endUtc>startUtc))unavailable();
    return Object.freeze({...copied,id,sessionId,providerOccurrenceId,state,revision,startUtc,endUtc});
  }catch{unavailable();}
}

type RegistryAudienceSnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  sessionId:string;source:'provider-registry';enabled:boolean;revision:string;health?:string;lastCompleteAt?:number;coverageRevision?:string;registryRefreshEvidence?:string;registryRefreshEpoch?:string;
};

function readRegistryAudience(value:unknown):RegistryAudienceSnapshot|null {
  if(value===null)return null;
  if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
  try{
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const sessionId=relationId(Reflect.get(value,'session'));
    const audienceSource=Reflect.get(value,'audienceSource');
    if(audienceSource!=='provider-registry')unavailable();
    const enabled=Reflect.get(value,'enabled');
    if(typeof enabled!=='boolean')unavailable();
    const revision=text(Reflect.get(value,'revision'));
    const healthValue=Reflect.get(value,'health')??undefined;
    const health=healthValue===undefined?undefined:text(healthValue);
    const completeValue=Reflect.get(value,'lastCompleteAt')??undefined;
    const lastCompleteAt=completeValue===undefined?undefined:finiteEpoch(completeValue);
    const coverageValue=Reflect.get(value,'coverageRevision')??undefined;
    const coverageRevision=coverageValue===undefined?undefined:typeof coverageValue==='string'&&/^[0-9a-f]{64}$/.test(coverageValue)?coverageValue:unavailable();
    const snapshot:RegistryAudienceSnapshot={...copied,id,sessionId,source:'provider-registry',enabled,revision};
    if(health!==undefined)snapshot.health=health;
    if(lastCompleteAt!==undefined)snapshot.lastCompleteAt=lastCompleteAt;
    if(coverageRevision!==undefined)snapshot.coverageRevision=coverageRevision;
    const evidence=Reflect.get(value,'registryRefreshEvidence');
    if(evidence!=null&&typeof evidence!=='string')unavailable();
    if(evidence)snapshot.registryRefreshEvidence=evidence;
    const epoch=Reflect.get(value,'registryRefreshEpoch');
    if(epoch!=null&&typeof epoch!=='string')unavailable();
    if(epoch)snapshot.registryRefreshEpoch=epoch;
    return Object.freeze(snapshot);
  }catch{unavailable();}
}

type RegistryPolicySnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  connectionId:string;sessionId:string;revision:string;enabled:boolean;
};

function readRegistryPolicy(value:unknown):RegistryPolicySnapshot|null {
  if(value===null)return null;
  if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
  try{
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const connectionId=relationId(Reflect.get(value,'connection'));
    const sessionId=relationId(Reflect.get(value,'session'));
    const revision=text(Reflect.get(value,'revision'));
    const enabled=Reflect.get(value,'enabled');
    if(typeof enabled!=='boolean')unavailable();
    return Object.freeze({...copied,id,connectionId,sessionId,revision,enabled});
  }catch{unavailable();}
}

type RegistryCheckpointSnapshot={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:'main';
  sessionId:string;connectionId:string;providerSessionId:string;state:string;generation:number;
};

function readRegistryCheckpoint(value:unknown):RegistryCheckpointSnapshot|null {
  try{
    if(value===null)return null;
    if(value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
    const copied=scope(value);
    const id=text(Reflect.get(value,'id'));
    const sessionId=relationId(Reflect.get(value,'session'));
    const connectionId=relationId(Reflect.get(value,'connection'));
    const providerSessionId=text(Reflect.get(value,'providerSessionId'));
    const state=text(Reflect.get(value,'state'));
    const generation:unknown=Reflect.get(value,'generation')??0;
    if(typeof generation!=='number'||!Number.isSafeInteger(generation)||generation<0)unavailable();
    return Object.freeze({...copied,id,sessionId,connectionId,providerSessionId,state,generation});
  }catch{unavailable();}
}

type ProviderRegistryReadSnapshot={
  connectionId:string;providerSessionId:string;revision:string;mode:ProviderRegistrationMode;cancelled:boolean;
  occurrences:readonly {readonly providerOccurrenceId:string;readonly cancelled:boolean}[];
};
function readProviderRegistrySnapshot(value:unknown):ProviderRegistryReadSnapshot {
  try{
    if(value===null||value===undefined||value===false||value===0||typeof value!=='object'||Array.isArray(value))unavailable();
    let listed:unknown,length=0;
    try{listed=Reflect.get(value,'occurrences');}catch{unavailable();}
    if(!Array.isArray(listed))unavailable();
    try{length=listed.length;}catch{unavailable();}
    if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
    const occurrences:{providerOccurrenceId:string;cancelled:boolean}[]=[],seen=new Set<string>();
    for(let index=0;index<length;index+=1){
      let row:unknown,providerOccurrenceId:unknown,cancelled:unknown;
      try{
        if(!(index in listed))unavailable();
        row=listed[index];
        if(typeof row!=='object'||row===null||Array.isArray(row))unavailable();
        providerOccurrenceId=Reflect.get(row,'providerOccurrenceId');
        cancelled=Reflect.get(row,'cancelled');
      }catch{unavailable();}
      const id=text(providerOccurrenceId);
      if(seen.has(id))unavailable();
      seen.add(id);
      if(cancelled!==undefined&&typeof cancelled!=='boolean')unavailable();
      occurrences.push(Object.freeze({providerOccurrenceId:id,cancelled:cancelled===true}));
    }
    let ref:unknown,revision:unknown,cancelled:unknown,settings:unknown;
    try{ref=Reflect.get(value,'ref');revision=Reflect.get(value,'revision');cancelled=Reflect.get(value,'cancelled');settings=Reflect.get(value,'settings');}catch{unavailable();}
    if(typeof ref!=='object'||ref===null||Array.isArray(ref)||typeof cancelled!=='boolean')unavailable();
    let connectionId:unknown,providerSessionId:unknown,seriesOccurrence:unknown;
    try{connectionId=Reflect.get(ref,'connectionId');providerSessionId=Reflect.get(ref,'providerSessionId');seriesOccurrence=Reflect.get(ref,'providerOccurrenceId');}catch{unavailable();}
    if(seriesOccurrence!==undefined)unavailable();
    const mode=typeof settings==='object'&&settings!==null&&!Array.isArray(settings)?deriveProviderRegistrationMode({settings:settings as Pick<ProviderSnapshot,'settings'>['settings']}):'unsupported:v1';
    return Object.freeze({connectionId:text(connectionId),providerSessionId:text(providerSessionId),revision:text(revision),mode,cancelled,occurrences:Object.freeze(occurrences)});
  }catch{unavailable();}
}
function coverageRequests(snapshot:RegistrySnapshot,provider:ProviderRegistryReadSnapshot,now:number,allSeriesRegistrants:boolean):readonly ProviderRegistrantCollectionRequest[]|null {
  try{
    if(typeof now!=='number'||!Number.isFinite(now))unavailable();
    const clock=new Date(now).getTime();
    if(!Number.isFinite(clock))unavailable();
    const mode=snapshot.providerRegistrationMode;
    if(provider.connectionId!==snapshot.connectionId||provider.providerSessionId!==snapshot.providerSessionId||provider.cancelled||snapshot.checkpointState!=='synced'||mode===undefined||mode==='unsupported:v1'||mode!==provider.mode)return null;
    const stored=snapshot.occurrences;
    for(let index=0;index<stored.length;index+=1){const row=stored[index];if(row===undefined||typeof row.endUtc!=='number'||!Number.isFinite(row.endUtc))unavailable();}
    if(mode==='zoom:scheduled:v1'){
      if(provider.occurrences.length!==0)return null;
      let single:RegistryOccurrenceSnapshot|undefined;
      for(let index=0;index<stored.length;index+=1){
        const row=stored[index];
        if(row===undefined||row.state==='cancelled')continue;
        if(row.providerOccurrenceId!=='single'||single!==undefined)return null;
        single=row;
      }
      if(single===undefined||!(single.endUtc>clock))return null;
      return Object.freeze([Object.freeze({occurrenceId:single.id,ref:Object.freeze({connectionId:provider.connectionId,providerSessionId:provider.providerSessionId})})]);
    }
    if(mode!=='zoom:recurring:1:v1'&&mode!=='zoom:recurring:2:v1'&&mode!=='zoom:recurring:3:v1')return null;
    const fresh=new Set<string>();
    for(let index=0;index<provider.occurrences.length;index+=1){
      const row=provider.occurrences[index];
      if(row===undefined||row.cancelled)continue;
      if(fresh.has(row.providerOccurrenceId))return null;
      fresh.add(row.providerOccurrenceId);
    }
    const active=new Map<string,RegistryOccurrenceSnapshot>();
    for(let index=0;index<stored.length;index+=1){
      const row=stored[index];
      if(row===undefined||row.state==='cancelled')continue;
      if(active.has(row.providerOccurrenceId))return null;
      active.set(row.providerOccurrenceId,row);
    }
    if(fresh.size===0||fresh.size!==active.size)return null;
    for(const id of fresh)if(!active.has(id))return null;
    if(![...active.values()].some(row=>row.endUtc>clock))return null;
    const requests:ProviderRegistrantCollectionRequest[]=[];
    for(const row of active.values()){
      if(!allSeriesRegistrants&&!(row.endUtc>clock))continue;
      requests.push(Object.freeze({occurrenceId:row.id,ref:Object.freeze({connectionId:provider.connectionId,providerSessionId:provider.providerSessionId,providerOccurrenceId:row.providerOccurrenceId})}));
    }
    return requests.length===0?null:Object.freeze(requests);
  }catch{unavailable();}
}

class RegistrySnapshotChangedError extends Error {
  readonly code='snapshot-changed';
  readonly message='Registry snapshot changed';
  constructor(){super('Registry snapshot changed');this.name='RegistrySnapshotChangedError';}
}
type RegistrySnapshot={
  sessionId:string;connectionId:string;providerAccountId:string;providerSessionId:string;sessionRevision:string;
  providerRegistrationMode?:ProviderRegistrationMode;audience:RegistryAudienceSnapshot|null;policy:RegistryPolicySnapshot|null;
  occurrences:readonly RegistryOccurrenceSnapshot[];checkpointState?:string;fingerprint:string;
};
const accessDenied:()=>never=()=>{throw new SessionMainAccessError();};
const changed:()=>never=()=>{throw new RegistrySnapshotChangedError();};
function exactScope(row:{organizationId:string;applicationId:string;environmentId:string;branchId:'main'},ctx:AuthorizedMainContext):void {
  if(row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||row.environmentId!==ctx.environmentId||row.branchId!=='main')accessDenied();
}
function sameSession(left:RegistrySessionSnapshot,right:RegistrySessionSnapshot):boolean {
  return left.id===right.id&&left.organizationId===right.organizationId&&left.applicationId===right.applicationId&&left.environmentId===right.environmentId&&left.branchId===right.branchId&&left.connectionId===right.connectionId&&left.providerSessionId===right.providerSessionId&&left.revision===right.revision&&left.checkpointId===right.checkpointId&&left.providerRegistrationMode===right.providerRegistrationMode;
}
async function settled<T>(work:()=>Promise<T>,observe:(error:unknown)=>void):Promise<T> {
  try{return await work();}
  catch(error){
    observe(error);
    if(error instanceof RegistrySnapshotChangedError)changed();
    if(error instanceof SessionMainAccessError)accessDenied();
    unavailable();
  }
}

/** Owned session, connection, audience, policy, occurrence, and checkpoint read. Construction performs no I/O. */
class RegistryDomainAccess extends MainSessionStore {
  private readonly context:AuthorizedMainContext;
  private readonly sessionId:string;
  private readonly reauthorize:()=>Promise<void>;
  private readonly coordinator:SessionProcessCoordinator;
  private site:ProviderRegistryDiagnostic['site']='domain-admission';
  constructor(binding:MainSessionBinding,coordinator:SessionProcessCoordinator,context:AuthorizedMainContext,sessionId:string,reauthorize:()=>Promise<void>,private readonly report:RegistryReporter,private readonly allSeriesRegistrants:boolean){
    super(binding);
    if(typeof coordinator?.runSchedule!=='function'||typeof reauthorize!=='function')throw new TypeError('Registry domain access refused');
    let organizationId:unknown,applicationId:unknown,environmentId:unknown,actorId:unknown,branchId:unknown,copiedSession:unknown;
    try{
      organizationId=context.organizationId;applicationId=context.applicationId;environmentId=context.environmentId;actorId=context.actorId;branchId=context.branchId;copiedSession=sessionId;
    }catch{throw new TypeError('Main schedule context required');}
    if(branchId!=='main')throw new TypeError('Main schedule context required');
    this.context=Object.freeze({organizationId:identifier(organizationId),applicationId:identifier(applicationId),environmentId:identifier(environmentId),actorId:identifier(actorId),branchId:'main'});
    this.sessionId=identifier(copiedSession);
    this.reauthorize=reauthorize;
    this.coordinator=coordinator;
  }
  private settled<T>(work:()=>Promise<T>):Promise<T>{return settled(work,error=>this.report(this.site,error));}
  private withSeries<T>(work:(connectionId:string)=>Promise<T>):Promise<T> {
    return this.settled(async()=>{
      const ctx=await this.entry('read');
      const session=await this.sessionOf(ctx);
      return this.coordinator.readSchedule([sessionSchedulePath(ctx,session.connectionId,this.sessionId)],()=>work(session.connectionId),true);
    });
  }
  preflight():Promise<void> {
    return this.withSeries(async connectionId=>{
      const ctx=await this.entry('read');
      const session=await this.sessionOf(ctx);
      if(session.connectionId!==connectionId)changed();
      await this.connectionOf(ctx,connectionId);
    });
  }
  read():Promise<RegistrySnapshot> {
    return this.withSeries(connectionId=>this.readOwned('read',connectionId));
  }
  /** Also used inside occurrence reservations. Check the graph without taking a second lock. */
  checkCurrent(expected:RegistrySnapshot):Promise<void> {
    return this.settled(async()=>{
      this.site='snapshot-check';
      let fingerprint:unknown;
      try{fingerprint=expected.fingerprint;}catch{unavailable();}
      if(typeof fingerprint!=='string'||!fingerprint.trim())unavailable();
      const current=await this.readOwned('read',expected.connectionId);
      this.site='snapshot-check';
      if(current.fingerprint!==fingerprint)changed();
    });
  }
  setHealth(expected:RegistrySnapshot,health:'projecting'|'refreshing'|'repair-required'|'stale'|'synced',lastCompleteAt?:number,coverageRevision?:string,refresh?:{epoch:string;evidence?:string}):Promise<void> {
    return this.coordinator.runSchedule([sessionSchedulePath(this.context,expected.connectionId,this.sessionId)],()=>this.settled(async()=>{
      this.site='health-write';
      let requested:unknown,completeValue:unknown,coverageValue:unknown,fingerprint:unknown;
      try{requested=health;completeValue=lastCompleteAt;coverageValue=coverageRevision;fingerprint=expected.fingerprint;}catch{unavailable();}
      if(requested!=='projecting'&&requested!=='refreshing'&&requested!=='repair-required'&&requested!=='stale'&&requested!=='synced')unavailable();
      if(typeof fingerprint!=='string'||!fingerprint.trim())unavailable();
      if(completeValue!==undefined&&(typeof completeValue!=='number'||!Number.isFinite(completeValue)))unavailable();
      if(coverageValue!==undefined&&(typeof coverageValue!=='string'||!/^[0-9a-f]{64}$/.test(coverageValue)))unavailable();
      const snapshot=await this.readOwned('write',expected.connectionId);
      this.site='health-write';
      if(snapshot.fingerprint!==fingerprint)changed();
      const audience=snapshot.audience;
      if(audience===null||!audience.enabled||audience.source!=='provider-registry')accessDenied();
      const audienceId=audience.id;
      let written:{health:'projecting'|'refreshing'|'repair-required'|'stale'|'synced';lastCompleteAt?:Date;coverageRevision?:string;registryRefreshEvidence:string;registryRefreshEpoch:string};
      if(requested==='synced'){
        if((audience.health!=='projecting'&&audience.health!=='refreshing')||typeof completeValue!=='number'||typeof coverageValue!=='string')accessDenied();
        const mode=snapshot.providerRegistrationMode;
        if(mode===undefined||mode==='unsupported:v1')accessDenied();
        const membership:{occurrenceId:string;providerOccurrenceId:string;cancelled:boolean}[]=[];
        for(let index=0;index<snapshot.occurrences.length;index+=1){
          const row=snapshot.occurrences[index];
          if(row===undefined)unavailable();
          membership.push({occurrenceId:row.id,providerOccurrenceId:row.providerOccurrenceId,cancelled:row.state==='cancelled'});
        }
        const computed=providerRegistryCoverageRevision(this.context,{connectionId:snapshot.connectionId,providerAccountId:snapshot.providerAccountId,sessionId:snapshot.sessionId,providerSessionId:snapshot.providerSessionId,mode,occurrences:membership,allSeriesRegistrants:this.allSeriesRegistrants});
        if(computed!==coverageValue)accessDenied();
        written={health:'synced',lastCompleteAt:new Date(completeValue),coverageRevision:coverageValue,registryRefreshEvidence:'',registryRefreshEpoch:''};
      }else{
        if(requested==='refreshing'){
          if(!refresh?.epoch||(audience.health!=='synced'&&audience.health!=='refreshing')||audience.coverageRevision===undefined||audience.lastCompleteAt===undefined)accessDenied();
          if(refresh.evidence&&(audience.registryRefreshEpoch!==refresh.epoch||audience.registryRefreshEvidence!==undefined))changed();
          written={health:requested,registryRefreshEvidence:refresh.evidence??'',registryRefreshEpoch:refresh.epoch};
        }else{
          if(requested==='stale'){
            const abandonedCollection=refresh!==undefined&&audience.health==='refreshing'&&
              audience.registryRefreshEpoch===refresh.epoch&&audience.registryRefreshEvidence===undefined;
            if((audience.health!=='synced'&&audience.health!=='stale'&&!abandonedCollection)||
              audience.coverageRevision===undefined||audience.lastCompleteAt===undefined)accessDenied();
          }
          written={health:requested,registryRefreshEvidence:'',registryRefreshEpoch:''};
        }
      }
      this.site='health-write';
      await this.one(SessionReminderAudience.update(written).where(p=>p.equals({id:audienceId}).and(mainScope(p,this.context))).exec(this.binding.dataset));
      const saved=readRegistryAudience(await this.one(SessionReminderAudience.selectAll().where(p=>p.equals({id:audienceId}).and(mainScope(p,this.context))).one().exec(this.binding.dataset)));
      if(saved===null)unavailable();
      exactScope(saved,this.context);
      if(saved.id!==audienceId||saved.sessionId!==this.sessionId||saved.source!=='provider-registry'||saved.enabled!==true||saved.revision!==audience.revision||saved.health!==requested||(saved.registryRefreshEvidence??'')!==written.registryRefreshEvidence||
        (saved.registryRefreshEpoch??'')!==written.registryRefreshEpoch)unavailable();
      if(requested==='synced'){if(saved.lastCompleteAt!==completeValue||saved.coverageRevision!==coverageValue)unavailable();}
      else if(saved.coverageRevision!==audience.coverageRevision||saved.lastCompleteAt!==audience.lastCompleteAt)unavailable();
    }));
  }
  private async entry(operation:'read'|'write'):Promise<AuthorizedMainContext> {
    this.site='domain-admission';
    try{await this.reauthorize();}
    catch(error){this.report(this.site,error);if(error instanceof SessionMainAccessError)accessDenied();unavailable();}
    const ctx=await this.admit(this.context,operation);
    if(ctx.organizationId!==this.context.organizationId||ctx.applicationId!==this.context.applicationId||ctx.environmentId!==this.context.environmentId||ctx.actorId!==this.context.actorId||ctx.branchId!=='main')accessDenied();
    return ctx;
  }
  private async one(query:Promise<unknown>):Promise<unknown> {
    try{return await query;}
    catch(error){this.report(this.site,error);if(error instanceof SessionMainAccessError)accessDenied();if(error instanceof ProviderRegistryUnavailableError)unavailable();unavailable();}
  }
  private async sessionOf(ctx:AuthorizedMainContext):Promise<RegistrySessionSnapshot> {
    this.site='session-read';
    const parsed=readRegistrySession(await this.one(Session.selectAll().where(p=>p.equals({id:this.sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset)));
    if(parsed===null||parsed.id!==this.sessionId)accessDenied();
    exactScope(parsed,ctx);
    return parsed;
  }
  private async connectionOf(ctx:AuthorizedMainContext,connectionId:string):Promise<RegistryConnectionSnapshot> {
    this.site='connection-read';
    const parsed=readRegistryConnection(await this.one(SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset)));
    if(parsed===null)accessDenied();
    exactScope(parsed,ctx);
    if(parsed.id!==connectionId||parsed.providerKind!=='zoom'||parsed.health!=='connected'||!parsed.providerAccountId.trim()||!parsed.grants.includes(ctx.applicationId))accessDenied();
    return parsed;
  }
  private async readOwned(operation:'read'|'write',connectionId:string):Promise<RegistrySnapshot> {
    const ctx=await this.entry(operation);
    const session=await this.sessionOf(ctx);
    const current=await this.entry(operation);
    const latest=await this.sessionOf(current);
    this.site='snapshot-check';
    if(latest.connectionId!==connectionId||!sameSession(session,latest))changed();
    const policyId=this.seriesReminderPolicyId(current,this.sessionId);
    this.site='policy-read';
    const policy=readRegistryPolicy(await this.one(SessionReminderPolicy.selectAll().where(p=>p.equals({id:policyId}).and(mainScope(p,current))).one().exec(this.binding.dataset)));
    if(policy!==null){exactScope(policy,current);if(policy.id!==policyId||policy.connectionId!==latest.connectionId||policy.sessionId!==this.sessionId)accessDenied();}
    const audienceId=this.id(current,'reminder-audience',this.sessionId);
    this.site='audience-read';
    const audience=readRegistryAudience(await this.one(SessionReminderAudience.selectAll().where(p=>p.equals({id:audienceId}).and(mainScope(p,current))).one().exec(this.binding.dataset)));
    if(audience!==null){exactScope(audience,current);if(audience.id!==audienceId||audience.sessionId!==this.sessionId)accessDenied();}
    this.site='occurrence-read';
    const listed=await this.rows(SessionOccurrence.selectAll().where(p=>p.session.equals({id:this.sessionId}).and(mainScope(p,current))).exec(this.binding.dataset));
    const occurrences:RegistryOccurrenceSnapshot[]=[],seen=new Set<string>();
    for(let index=0;index<listed.length;index+=1){
      const occurrence=readRegistryOccurrence(listed[index]);
      if(occurrence===null)unavailable();
      exactScope(occurrence,current);
      if(occurrence.sessionId!==this.sessionId||seen.has(occurrence.id))unavailable();
      seen.add(occurrence.id);
      occurrences.push(occurrence);
    }
    occurrences.sort((left,right)=>left.id<right.id?-1:left.id>right.id?1:left.providerOccurrenceId<right.providerOccurrenceId?-1:left.providerOccurrenceId>right.providerOccurrenceId?1:left.startUtc-right.startUtc);
    let checkpointState:string|undefined,checkpointGeneration=0;
    if(latest.checkpointId!==undefined){
      const checkpointId=latest.checkpointId;
      this.site='checkpoint-read';
      const checkpoint=readRegistryCheckpoint(await this.one(SessionSyncCheckpoint.selectAll().where(p=>p.equals({id:checkpointId}).and(mainScope(p,current))).one().exec(this.binding.dataset)));
      if(checkpoint===null)unavailable();
      exactScope(checkpoint,current);
      if(checkpoint.id!==checkpointId||checkpoint.sessionId!==this.sessionId||checkpoint.connectionId!==latest.connectionId||checkpoint.providerSessionId!==latest.providerSessionId)unavailable();
      checkpointState=checkpoint.state;
      checkpointGeneration=checkpoint.generation;
    }
    const connection=await this.connectionOf(current,latest.connectionId);
    const grants=[...new Set(connection.grants)].sort((left,right)=>left<right?-1:left>right?1:0);
    const fingerprint=JSON.stringify(['provider-registry-domain:v1',current.organizationId,current.applicationId,current.environmentId,'main',latest.id,latest.revision,latest.providerRegistrationMode??null,connection.providerAccountId,latest.providerSessionId,latest.connectionId,audience===null?null:[audience.id,audience.enabled,audience.source,audience.revision],policy===null?null:[policy.revision,policy.enabled],checkpointState??null,checkpointGeneration,occurrences.map(row=>[row.id,row.providerOccurrenceId,row.state,row.revision,row.startUtc,row.endUtc]),grants]);
    const snapshot:RegistrySnapshot={sessionId:latest.id,connectionId:latest.connectionId,providerAccountId:connection.providerAccountId,providerSessionId:latest.providerSessionId,sessionRevision:latest.revision,audience,policy,occurrences:Object.freeze(occurrences),fingerprint};
    if(latest.providerRegistrationMode!==undefined)snapshot.providerRegistrationMode=latest.providerRegistrationMode;
    if(checkpointState!==undefined)snapshot.checkpointState=checkpointState;
    return Object.freeze(snapshot);
  }
  private async rows(query:Promise<unknown>):Promise<readonly unknown[]> {
    let copy:unknown[]|undefined,length=0;
    try{
      const value=await query;
      if(!Array.isArray(value))unavailable();
      length=value.length;
      if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
      const owned:unknown[]=[];
      for(let index=0;index<length;index+=1){if(!(index in value))unavailable();owned.push(value[index]);}
      copy=owned;
    }catch(error){this.report(this.site,error);if(error instanceof SessionMainAccessError)accessDenied();if(error instanceof ProviderRegistryUnavailableError)unavailable();unavailable();}
    if(copy===undefined)unavailable();
    return copy;
  }
}

function canonicalLocale(value:unknown):string {
  if(typeof value!=='string')throw new TypeError('Canonical BCP 47 locale required');
  let locales:readonly string[];
  try{locales=Intl.getCanonicalLocales(value);}catch{throw new TypeError('Canonical BCP 47 locale required');}
  const locale=locales[0];
  if(locales.length!==1||locale!==value)throw new TypeError('Canonical BCP 47 locale required');
  return locale;
}
function knownFailure(error:unknown):never {
  if(error instanceof SessionMainAccessError)accessDenied();
  if(error instanceof ProviderRegistrySetupRequiredError)throw new ProviderRegistrySetupRequiredError();
  if(error instanceof RegistrySnapshotChangedError)changed();
  unavailable();
}

type ProviderRegistryFactoryOptions={
  onProviderRegistryDiagnostic?:ProviderRegistryDiagnosticObserver;
  binding:MainSessionBinding;codec:ZoomPrivateCodec;coordinator:SessionProcessCoordinator;
  provider:Pick<SessionProvider,'read'|'listRegistrants'>;publisher:SessionChangePublisher;
  managementEnabled:()=>boolean;authorizeOrganizer:(ctx:AuthorizedMainContext)=>Promise<void>;now:()=>Date;
  automation?:{context:AuthorizedMainContext;runAutomation<T>(work:()=>Promise<T>):Promise<T>};
}&(
  |{configuration?:undefined;routing?:Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>}
  |{configuration:ProviderRegistryConfiguration;routing:Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>}
);
export function createMainProviderRegistry(options:ProviderRegistryFactoryOptions):{reconcile(context:AuthorizedMainContext,input:{sessionId:string}):Promise<ProviderRegistryResult>;audit(sessionId?:string):Promise<void>;isRefreshing(sessionId:string):boolean;ownsCollection(sessionId:string,epoch:string):boolean} {
  let observer:ProviderRegistryDiagnosticObserver|undefined;
  try{const candidate=options.onProviderRegistryDiagnostic;if(typeof candidate==='function')observer=candidate.bind(options);}catch{/* Optional observation is inert when unavailable. */}
  const binding=options.binding,codec=options.codec,coordinator=options.coordinator,publisher=options.publisher,managementEnabled=options.managementEnabled,authorizeOrganizer=options.authorizeOrganizer,now=options.now;
  if(typeof coordinator?.run!=='function'||typeof coordinator.runSchedule!=='function'||typeof managementEnabled!=='function'||typeof authorizeOrganizer!=='function'||typeof now!=='function'||typeof publisher?.publish!=='function'||typeof codec?.seal!=='function'||typeof codec.open!=='function')throw new TypeError('Provider registry reconciler refused');
  let ensure:ProviderRegistryRouting['ensure']|undefined;
  let ensureWithRepairReservation:ProviderRegistryRouting['ensureWithRepairReservation'];
  if(options.configuration!==undefined){
    const routing=options.routing;
    if(!routing||typeof routing!=='object'||Array.isArray(routing)||typeof routing.ensure!=='function')throw new ProviderRegistrySetupRequiredError();
    try{
      ensure=routing.ensure.bind(routing);
      if(typeof routing.ensureWithRepairReservation==='function')ensureWithRepairReservation=routing.ensureWithRepairReservation.bind(routing);
    }catch{throw new ProviderRegistrySetupRequiredError();}
  }
  let provider:Pick<SessionProvider,'read'|'listRegistrants'>,readProvider:SessionProvider['read'],listRegistrants:SessionProvider['listRegistrants'];
  try{
    provider=options.provider;
    readProvider=provider.read.bind(provider);
    listRegistrants=provider.listRegistrants.bind(provider);
  }catch{throw new TypeError('Provider registry reconciler refused');}
  let locale:string|undefined;
  const allSeriesRegistrants=options.configuration?.allSeriesRegistrants===true;
  if(options.configuration!==undefined){
    let configured:unknown;
    try{configured=Reflect.get(options.configuration,'locale');}catch{throw new TypeError('Canonical BCP 47 locale required');}
    locale=canonicalLocale(configured);
  }
  let runAutomation:((work:()=>Promise<void>)=>Promise<void>)|undefined,nativeCtx:AuthorizedMainContext|undefined;
  let automation:unknown;
  try{automation=options.automation;}catch{throw new TypeError('Provider registry native runner refused');}
  if(automation!==undefined){
    if(typeof automation!=='object'||automation===null||Array.isArray(automation))throw new TypeError('Provider registry native runner refused');
    let context:unknown,runner:unknown;
    try{context=Reflect.get(automation,'context');runner=Reflect.get(automation,'runAutomation');}catch{throw new TypeError('Provider registry native runner refused');}
    if(typeof runner!=='function'||typeof context!=='object'||context===null||Array.isArray(context))throw new TypeError('Provider registry native runner refused');
    let organizationId:unknown,applicationId:unknown,environmentId:unknown,actorId:unknown,branchId:unknown;
    try{organizationId=Reflect.get(context,'organizationId');applicationId=Reflect.get(context,'applicationId');environmentId=Reflect.get(context,'environmentId');actorId=Reflect.get(context,'actorId');branchId=Reflect.get(context,'branchId');}catch{throw new TypeError('Provider registry native runner refused');}
    if(branchId!=='main'||actorId!==binding.automationActorId)throw new TypeError('Provider registry native runner refused');
    nativeCtx=Object.freeze({organizationId:identifier(organizationId),applicationId:identifier(applicationId),environmentId:identifier(environmentId),actorId:identifier(actorId),branchId:'main'});
    runAutomation=runner.bind(automation);
  }
  const publishing=new Set<string>(),collecting=new Map<string,string>();
  return {isRefreshing:sessionId=>publishing.has(sessionId)||collecting.has(sessionId),
    ownsCollection:(sessionId,epoch)=>collecting.get(sessionId)===epoch,reconcile:async(context,input)=>{
    const report=registryReporter(observer);
    let organizationId:unknown,applicationId:unknown,environmentId:unknown,actorId:unknown,branchId:unknown,sessionValue:unknown;
    try{organizationId=context.organizationId;applicationId=context.applicationId;environmentId=context.environmentId;actorId=context.actorId;branchId=context.branchId;sessionValue=Reflect.get(input,'sessionId');}catch{unavailable();}
    if(branchId!=='main')accessDenied();
    const copied=Object.freeze({organizationId:identifier(organizationId),applicationId:identifier(applicationId),environmentId:identifier(environmentId),actorId:identifier(actorId),branchId:'main' as const});
    const sessionId=identifier(sessionValue);
    const gate=new MainSessionStore(binding);
    try{
      const admitted=await gate.admit(copied,'read');
      if(admitted.actorId===binding.automationActorId||admitted.organizationId!==copied.organizationId||admitted.applicationId!==copied.applicationId||admitted.environmentId!==copied.environmentId||admitted.branchId!=='main')accessDenied();
      const authority=async():Promise<void>=>{
        if(managementEnabled()!==true)accessDenied();
        await authorizeOrganizer(admitted);
        if(managementEnabled()!==true)accessDenied();
        const current=await gate.admit(admitted,'read');
        if(current.actorId!==admitted.actorId||current.organizationId!==admitted.organizationId||current.applicationId!==admitted.applicationId||current.environmentId!==admitted.environmentId||current.branchId!=='main')accessDenied();
      };
      return await coordinator.run(gate.key(admitted,'provider-registry-reconciliation',sessionId),()=>sweep(admitted,sessionId,authority,report));
    }catch(error){report('domain-admission',error);knownFailure(error);}
  },audit:async(sessionId)=>{
    const report=registryReporter(observer);
    if(runAutomation===undefined||nativeCtx===undefined)throw new ProviderRegistrySetupRequiredError();
    const context=nativeCtx,runner=runAutomation;
    try{await runner(async()=>{
      if(locale===undefined)throw new ProviderRegistrySetupRequiredError();
      const gate=new MainSessionStore(binding);
      const admitted=await gate.admit(context,'read');
      if(admitted.organizationId!==context.organizationId||admitted.applicationId!==context.applicationId||admitted.environmentId!==context.environmentId||admitted.actorId!==context.actorId||admitted.branchId!=='main')accessDenied();
      const nativeAuthority=async():Promise<void>=>{
        const current=await gate.admit(context,'write');
        if(current.organizationId!==context.organizationId||current.applicationId!==context.applicationId||current.environmentId!==context.environmentId||current.actorId!==context.actorId||current.branchId!=='main')accessDenied();
      };
      let owned:unknown[]|undefined;
      try{
        const audienceId=sessionId===undefined?undefined:gate.id(admitted,'reminder-audience',identifier(sessionId));
        const listed=await SessionReminderAudience.selectAll().where(p=>{
          const eligible=mainScope(p,admitted).and(p.enabled.equals(true)).and(p.audienceSource.equals('provider-registry'));
          return audienceId===undefined?eligible:eligible.and(p.equals({id:audienceId}));
        }).exec(binding.dataset);
        if(!Array.isArray(listed))unavailable();
        const length=listed.length;
        if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)unavailable();
        const copy:unknown[]=[];
        for(let index=0;index<length;index+=1){if(!(index in listed))unavailable();copy.push(listed[index]);}
        owned=copy;
      }catch(error){report('audience-read',error);knownFailure(error);}
      if(owned===undefined)unavailable();
      const sessions:string[]=[],seen=new Set<string>();
      for(let index=0;index<owned.length;index+=1){
        const audience=readRegistryAudience(owned[index]);
        if(audience===null||!audience.enabled||audience.source!=='provider-registry'||audience.organizationId!==admitted.organizationId||audience.applicationId!==admitted.applicationId||audience.environmentId!==admitted.environmentId||audience.branchId!=='main'||audience.id!==gate.id(admitted,'reminder-audience',audience.sessionId))unavailable();
        if(sessionId!==undefined&&audience.sessionId!==sessionId)unavailable();
        if(seen.has(audience.sessionId))continue;
        seen.add(audience.sessionId);
        sessions.push(audience.sessionId);
      }
      let failed=false;
      for(let index=0;index<sessions.length;index+=1){
        const sessionId=sessions[index];
        if(sessionId===undefined)unavailable();
        try{
          const current=await gate.admit(context,'read');
          if(current.organizationId!==context.organizationId||current.applicationId!==context.applicationId||current.environmentId!==context.environmentId||current.actorId!==context.actorId||current.branchId!=='main')accessDenied();
          await coordinator.run(gate.key(current,'provider-registry-reconciliation',sessionId),()=>sweep(context,sessionId,nativeAuthority,report));
        }catch(error){report('result',error);failed=true;}
      }
      if(failed)unavailable();
    });}catch(error){report('domain-admission',error);knownFailure(error);}
  }};
  async function sweep(ctx:AuthorizedMainContext,sessionId:string,authority:()=>Promise<void>,report:RegistryReporter):Promise<ProviderRegistryResult> {
    const domain=new RegistryDomainAccess(binding,coordinator,ctx,sessionId,authority,report,allSeriesRegistrants);
    await domain.preflight();
    if(locale===undefined)throw new ProviderRegistrySetupRequiredError();
    let capturedNow=Number.NaN;
    const kernel=createProviderRegistrySessionPort({binding,codec,coordinator,context:ctx,sessionId,reauthorize:authority,now:()=>new Date(capturedNow)});
    const collector=new MainProviderRegistrantCollector({listRegistrants:async(...args)=>{
      try{return await listRegistrants(...args);}catch(error){report('provider-list',error);throw error;}
    }});
    const diagnostic=async(state:ProviderRegistryResult['state']):Promise<ProviderRegistryResult>=>{
      try{
      const current=await domain.read();
      const listed=await kernel.list();
      if(!Array.isArray(listed))unavailable();
      const length=listed.length;
      const rows:ProviderRegistryObservation[]=[];
      for(let index=0;index<length;index+=1){if(!(index in listed))unavailable();const row=listed[index];if(row===undefined)unavailable();rows.push(row);}
      await domain.checkCurrent(current);
      let present=0,approved=0,pending=0,rejected=0,missing=0;
      for(let index=0;index<rows.length;index+=1){
        const row=rows[index];
        if(row===undefined)unavailable();
        if(row.present===true){present+=1;if(row.state==='approved')approved+=1;else if(row.state==='pending')pending+=1;else if(row.state==='rejected')rejected+=1;}
        else if(row.present===false)missing+=1;
      }
      const result:ProviderRegistryResult={state,counts:{present,approved,pending,rejected,missing}};
      const completeAt=current.audience?.lastCompleteAt;
      if(typeof completeAt==='number'&&Number.isFinite(completeAt)){const stamp=new Date(completeAt);if(Number.isFinite(stamp.getTime()))result.lastCompleteAt=stamp.toISOString();}
      return result;
      }catch(error){report('result',error);throw error;}
    };
    const outage=async(epoch?:string):Promise<ProviderRegistryResult>=>{
      await authority();
      const current=await domain.read();
      await domain.checkCurrent(snapshot);
      const health=current.audience?.health;
      if(epoch&&snapshot.audience?.health==='synced'&&current.audience?.registryRefreshEpoch===epoch&&current.audience.registryRefreshEvidence===undefined){
        await domain.setHealth(snapshot,'stale',undefined,undefined,{epoch});
        return diagnostic('stale');
      }
      if(health==='refreshing'){
        await domain.setHealth(snapshot,'repair-required');
        return diagnostic('repair-required');
      }
      if(health==='projecting'||health==='repair-required')return diagnostic('repair-required');
      if((health==='synced'||health==='stale')&&current.audience?.coverageRevision!==undefined&&current.audience.lastCompleteAt!==undefined){await domain.setHealth(snapshot,'stale');return diagnostic('stale');}
      return diagnostic('stale');
    };
    const snapshot=await domain.read();
    const audience=snapshot.audience;
    if(audience===null||!audience.enabled||audience.source!=='provider-registry')return diagnostic('setup-required');
    const mode=snapshot.providerRegistrationMode;
    if(mode===undefined||mode==='unsupported:v1')return diagnostic('setup-required');
    if(snapshot.checkpointState==='syncing'||snapshot.checkpointState==='retry-needed'||snapshot.checkpointState==='provider-missing')return audience.health==='projecting'||audience.health==='refreshing'||audience.health==='repair-required'?diagnostic('repair-required'):diagnostic('stale');
    if(snapshot.checkpointState!=='synced')return diagnostic('setup-required');
    let clock:unknown;
    try{clock=now();}catch(error){report('snapshot-check',error);unavailable();}
    try{capturedNow=finiteEpoch(clock);}catch(error){report('snapshot-check',error);throw error;}
    const holdInterruptedRefresh=async():Promise<void>=>{
      if(audience.health==='refreshing')await domain.setHealth(snapshot,'repair-required');
    };
    let provider:ProviderRegistryReadSnapshot;
    try{provider=readProviderRegistrySnapshot(await readProvider(ctx,{connectionId:snapshot.connectionId,providerSessionId:snapshot.providerSessionId}));}
    catch(error){
      report('provider-read',error);
      if(error instanceof SessionMainAccessError)accessDenied();
      if(isMissingZoomMeeting(error))return diagnostic('stale');
      if(error instanceof ProviderRegistryUnavailableError){await holdInterruptedRefresh();unavailable();}
      return outage();
    }
    if(provider.revision!==snapshot.sessionRevision)return outage();
    if(provider.mode!==mode||provider.connectionId!==snapshot.connectionId||provider.providerSessionId!==snapshot.providerSessionId||provider.cancelled){
      await holdInterruptedRefresh();
      return diagnostic('setup-required');
    }
    const useSeriesAudience=allSeriesRegistrants&&mode.startsWith('zoom:recurring:');
    const requests=coverageRequests(snapshot,provider,capturedNow,useSeriesAudience);
    if(requests===null){await holdInterruptedRefresh();return diagnostic('setup-required');}
    let coverage:string;
    try{
      const membership:{occurrenceId:string;providerOccurrenceId:string;cancelled:boolean}[]=[];
      for(let index=0;index<snapshot.occurrences.length;index+=1){const row=snapshot.occurrences[index];if(row===undefined)unavailable();membership.push({occurrenceId:row.id,providerOccurrenceId:row.providerOccurrenceId,cancelled:row.state==='cancelled'});}
      coverage=providerRegistryCoverageRevision(ctx,{connectionId:snapshot.connectionId,providerAccountId:snapshot.providerAccountId,sessionId:snapshot.sessionId,providerSessionId:snapshot.providerSessionId,mode,occurrences:membership,allSeriesRegistrants});
    }catch{return diagnostic('setup-required');}
    const mature=(audience.health==='synced'||audience.health==='refreshing')&&
      audience.coverageRevision===coverage&&audience.lastCompleteAt!==undefined;
    const refreshEpoch=mature?randomUUID():undefined;
    if(refreshEpoch){
      await domain.setHealth(snapshot,'refreshing',undefined,undefined,{epoch:refreshEpoch});
      if(audience.health==='synced')collecting.set(sessionId,refreshEpoch);
    }
    let collection:Awaited<ReturnType<MainProviderRegistrantCollector['collect']>>;
    try{
      try{await authority();}catch(error){report('domain-admission',error);throw error;}
      collection=await collector.collect(ctx,requests);
    }catch(error){report('collector',error);if(error instanceof SessionMainAccessError)accessDenied();return outage(refreshEpoch);}
    finally{collecting.delete(sessionId);}
    if(collection.complete!==true)return outage(refreshEpoch);
    let savedRefreshEvidence=false;
    const guard=async():Promise<void>=>{await domain.checkCurrent(snapshot);};
    const projection=createProviderRegistrySessionPort({binding,codec,coordinator,context:ctx,sessionId,reauthorize:guard,now:()=>new Date(capturedNow)});
    const reminders=new OccurrenceReminderStore(binding,coordinator,allSeriesRegistrants);
    try{
      if(collection.occurrences.length!==requests.length)unavailable();
      for(const [index,fetched] of collection.occurrences.entries()){
        if(requests[index]?.occurrenceId!==fetched.occurrenceId)unavailable();
      }
      const activeTargets=new Set(snapshot.occurrences.filter(row=>row.state==='scheduled'&&row.endUtc>capturedNow).map(row=>row.id));
      const recipientGroups=useSeriesAudience?seriesRegistrantAudience(ctx,codec,collection.occurrences,activeTargets):collection.occurrences;
      const collected=recipientGroups.map(fetched=>({providerAccountId:snapshot.providerAccountId,
        occurrenceId:fetched.occurrenceId,registrants:fetched.registrants}));
      const stable=new Map<string,readonly ProviderRegistryObservation[]>();
      const scheduled=new Map(snapshot.occurrences.map(occurrence=>[occurrence.id,occurrence]));
      const rosterWitnesses=new Map(collected.map(group=>{
        const occurrence=scheduled.get(group.occurrenceId);
        if(!occurrence||occurrence.state!=='scheduled')unavailable();
        return [group.occurrenceId,providerRosterWitness(ctx,codec,{
          ...group,connectionId:snapshot.connectionId,sessionId,providerSessionId:snapshot.providerSessionId,
          occurrenceRevision:occurrence.revision,audienceRevision:audience.revision,coverageRevision:coverage,
        })] as const;
      }));
      const completedMembers=(rows:readonly ProviderRegistryObservation[])=>rows
        .filter(row=>row.present===true&&row.state==='approved'&&row.usable)
        .map(row=>({registrantId:row.id,completionRevision:providerRegistryCompletedObservationRevision(ctx,{...row,present:true})}));
      // Persist the complete result at the series fence before reading or changing stored registrants.
      // A restarted worker may trust only occurrences whose ready roster has the same witness.
      if(refreshEpoch){
        const evidence=sealRegistryRefreshEvidence(codec,ctx,{sessionId,audienceRevision:audience.revision,coverageRevision:coverage,epoch:refreshEpoch},rosterWitnesses);
        await domain.setHealth(snapshot,'refreshing',undefined,undefined,{epoch:refreshEpoch,evidence});
        savedRefreshEvidence=true;
        publishing.add(sessionId);
        const comparison=await projection.compareOccurrences(collected);
        for(const occurrenceId of comparison.changed){
          const head=await reminders.readHead(ctx,occurrenceId);
          if(head?.state==='ready'&&!await reminders.publish(ctx,occurrenceId,head.generation,{state:'invalidated'},guard)){
            const latest=await reminders.readHead(ctx,occurrenceId);
            if(latest?.state!=='paused'||latest.activeRevisionId!==head.activeRevisionId)changed();
          }
        }
        for(const [occurrenceId,rows] of comparison.unchanged){
          const current=scheduled.get(occurrenceId),active=await reminders.readActive(ctx,occurrenceId);
          const roster=active?.revision?.manifest;
          if(!roster||!current||roster.occurrenceRevision!==current.revision||roster.audienceRevision!==audience.revision||roster.coverageRevision!==coverage)continue;
          const incoming=rosterWitnesses.get(occurrenceId);
          if(!sameProviderRosterWitness(roster.providerRosterWitness,incoming))continue;
          const witnesses=new Map(roster.members.map(member=>[member.registrantId,member.completionRevision]));
          const members=completedMembers(rows);
          if(members.length===witnesses.size&&members.every(member=>witnesses.get(member.registrantId)===member.completionRevision))stable.set(occurrenceId,rows);
        }
      }else await domain.setHealth(snapshot,'projecting');
      const groups=new Map<string,readonly ProviderRegistryObservation[]>();
      for(const fetched of collected){
        if(groups.has(fetched.occurrenceId))unavailable();
        if(stable.has(fetched.occurrenceId))continue;
        const observed=await projection.observe(fetched);
        for(let rowIndex=0;rowIndex<observed.length;rowIndex+=1){
          const row=observed[rowIndex];
          if(row===undefined||row.occurrenceId!==fetched.occurrenceId)unavailable();
        }
        groups.set(fetched.occurrenceId,observed);
      }
      if(typeof ensure!=='function')throw new ProviderRegistrySetupRequiredError();
      for(const {occurrenceId} of collected){
        const observations=stable.get(occurrenceId)??groups.get(occurrenceId);
        if(!observations)unavailable();
        const path=sessionSchedulePath(ctx,snapshot.connectionId,sessionId,occurrenceId);
        if(stable.has(occurrenceId)&&ensureWithRepairReservation){
          await ensureWithRepairReservation(ctx,observations,guard,repair=>coordinator.runSchedule([path],repair));
        }else{
          await coordinator.runSchedule([path],async()=>{
            await guard();
            await ensure(ctx,observations,guard);
          });
        }
      }
      await domain.checkCurrent(snapshot);
      // Check removals with one series scan. Reserve only the affected occurrences.
      if(groups.size)await projection.markMissing({providerAccountId:snapshot.providerAccountId,occurrenceIds:[...groups.keys()],
        seenIds:[...groups.values()].flatMap(rows=>rows.map(row=>row.id))});
      for(const [occurrenceId,group] of groups){
        await domain.checkCurrent(snapshot);
        await projection.complete({providerAccountId:snapshot.providerAccountId,occurrenceIds:[occurrenceId],observations:group});
        const occurrence=scheduled.get(occurrenceId);
        if(!occurrence||occurrence.state!=='scheduled')unavailable();
        await reminders.initialize(ctx,occurrenceId,occurrence.revision,guard);
        const head=await reminders.readHead(ctx,occurrenceId);
        const evidence=rosterWitnesses.get(occurrenceId);
        if(!evidence)unavailable();
        const revisionId=await reminders.stage(ctx,occurrenceId,{
          occurrenceRevision:occurrence.revision,audienceRevision:audience.revision,coverageRevision:coverage,members:completedMembers(group),providerRosterWitness:evidence,
        },guard);
        if(!await reminders.publish(ctx,occurrenceId,head?.generation??null,{state:head?.state==='paused'?'paused':'ready',revisionId},guard)){
          // A pause can win while staging. Publish the verified roster under that pause.
          const latest=await reminders.readHead(ctx,occurrenceId);
          if(latest?.state!=='paused'||latest.activeRevisionId!==head?.activeRevisionId||
            !await reminders.publish(ctx,occurrenceId,latest.generation,{state:'paused',revisionId},guard))changed();
        }
      }
      await domain.checkCurrent(snapshot);
      await domain.setHealth(snapshot,'synced',capturedNow,coverage);
      await domain.changed(ctx,publisher,sessionId);
      return diagnostic('synced');
    }catch(error){
      report('projection',error);
      if(error instanceof SessionMainAccessError)accessDenied();
      if(error instanceof ProviderRegistrySetupRequiredError)throw new ProviderRegistrySetupRequiredError();
      if(error instanceof RegistrySnapshotChangedError)changed();
      if(!savedRefreshEvidence){
        try{await domain.setHealth(snapshot,'repair-required');}catch{/* Preserve any prior guarded state. */}
      }
      try{return await diagnostic('repair-required');}catch(diagnosticError){knownFailure(diagnosticError);}
    }finally{publishing.delete(sessionId);}
  }
}
