import {randomUUID} from 'node:crypto';
import {scopeFields} from '@linked.cm/notifications/models';
import type {OccurrenceReminderStatus} from '../../contracts/management.js';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {Session,SessionConnection,SessionOccurrence,SessionProviderRegistrant,SessionReminderAudience,SessionReminderPolicy,SessionReminderRevision,SessionSyncCheckpoint} from '../../shapes/models.js';
import {MainSessionStore,identifier,mainScope,sessionSchedulePath,SessionMainAccessError,type MainSessionBinding,type SessionProcessCoordinator} from './context.js';
import {ReminderSettingsConflictError,ReminderSettingsUnavailableError} from './reminderPolicies.js';
import {providerRegistryCoverageRevision,readProviderRegistrationMode} from './registryCoverage.js';
import {providerRegistryCompletedObservationRevision} from './registryIdentity.js';
import type {ProviderRosterWitness} from './registry.js';

export interface OccurrenceReminderMember {
  readonly registrantId:string;
  readonly completionRevision:string;
}

export interface OccurrenceReminderManifest {
  readonly occurrenceRevision:string;
  readonly audienceRevision:string;
  readonly coverageRevision:string;
  readonly members:readonly OccurrenceReminderMember[];
  readonly providerRosterWitness?:ProviderRosterWitness;
}

export const unpreparedReminderGeneration='unprepared-v1';

type StoredHead={generation:string;state:'ready'|'paused'|'invalidated';activeRevisionId?:string};
type HeadChange={state:'ready';revisionId:string}|{state:'paused';revisionId?:string}|{state:'invalidated'};
type ConfiguredOccurrence={
  occurrenceId:string;sessionId:string;connectionId:string;checkpointId?:string;
  providerSessionId:string;storedMode?:string;
  audienceRevision:string;coverageRevision?:string;audienceHealth?:string;audienceEnabled:boolean;lastCompleteAt?:Date;
};
type Snapshot={id:string;manifest:OccurrenceReminderManifest};
type ResumeMemberScope={sessionId:string;connectionId:string;providerAccountId:string;providerSessionId:string;providerOccurrenceId?:string};

function unavailable():never{throw new Error('Occurrence reminder state unavailable');}

function witness(value:string):string{
  if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))unavailable();
  return value;
}

function encode(manifest:OccurrenceReminderManifest):string{
  const members=manifest.members.map(({registrantId,completionRevision}):[string,string]=>[identifier(registrantId),witness(completionRevision)]);
  members.sort(([left],[right])=>left.localeCompare(right,'en'));
  if(new Set(members.map(member=>member[0])).size!==members.length)unavailable();
  const body=[identifier(manifest.occurrenceRevision),identifier(manifest.audienceRevision),witness(manifest.coverageRevision),members];
  const provider=manifest.providerRosterWitness;
  if(provider===undefined)return JSON.stringify(body);
  if(provider.scheme!=='zoom-roster-hmac-v1')unavailable();
  return JSON.stringify([...body,[provider.scheme,identifier(provider.keyId),witness(provider.digest)]]);
}

function decode(value:string):OccurrenceReminderManifest{
  try{
    const [occurrenceRevision,audienceRevision,coverageRevision,entries,proof]=JSON.parse(value);
    const members=entries.map(([registrantId,completionRevision]:[string,string])=>({registrantId,completionRevision}));
    const manifest={occurrenceRevision,audienceRevision,coverageRevision,members,
      ...(proof===undefined?{}:{providerRosterWitness:{scheme:proof[0],keyId:proof[1],digest:proof[2]}})};
    if(encode(manifest)!==value)unavailable();
    return manifest;
  }catch{unavailable();}
}

/** Backend-only revision storage. The caller still owns policy, authority and the last-mile lock. */
export class OccurrenceReminderStore extends MainSessionStore {
  constructor(binding:MainSessionBinding,private readonly coordinator:SessionProcessCoordinator,private readonly allSeriesRegistrants=false){super(binding);}

  private async inOccurrence<T>(ctx:AuthorizedMainContext,id:string,operation:()=>Promise<T>):Promise<T>{
    const path=await this.occurrenceSchedulePath(ctx,id);
    return this.coordinator.runSchedule([path??sessionSchedulePath(ctx)],async()=>{
      if(path&&JSON.stringify(await this.occurrenceSchedulePath(ctx,id))!==JSON.stringify(path))unavailable();
      return operation();
    });
  }

  private revisionId(ctx:AuthorizedMainContext,occurrenceId:string,manifest:string):string{
    return this.id(ctx,'reminder-revision',JSON.stringify([occurrenceId,manifest]));
  }

  private checkMemberIds(ctx:AuthorizedMainContext,manifest:OccurrenceReminderManifest):void{
    if(manifest.members.some(member=>!this.generatedId(ctx,'provider-registrant',member.registrantId)))unavailable();
  }

  private async verifyMembers(ctx:AuthorizedMainContext,occurrenceId:string,manifest:OccurrenceReminderManifest,scope?:ResumeMemberScope):Promise<void>{
    if(!manifest.members.length)return;
    const rows=await SessionProviderRegistrant.select(p=>[
      p.organizationId,p.applicationId,p.environmentId,p.branchId,p.occurrence,p.state,p.present,p.completedObservationRevision,
      ...(scope?[p.session,p.connection,p.providerRegistrantId,p.providerAccountId,p.personId,p.aliasId,p.revision,p.dataRevision]:[]),
    ]).where(p=>mainScope(p,ctx).and(p.occurrence.equals({id:occurrenceId}))).exec(this.binding.dataset);
    const members=new Map<string,typeof rows[number]>();
    for(const row of rows){
      this.assertPlacement(ctx,row,row.id,occurrenceId);
      if(members.has(row.id))unavailable();
      members.set(row.id,row);
    }
    for(const member of manifest.members){
      const row=members.get(member.registrantId);
      if(row?.present!==true||row.state!=='approved'||row.completedObservationRevision!==member.completionRevision)unavailable();
      if(scope){
        if(row.session?.id!==scope.sessionId||row.connection?.id!==scope.connectionId||row.providerAccountId!==scope.providerAccountId)unavailable();
        const current=providerRegistryCompletedObservationRevision(ctx,{...scope,occurrenceId,id:row.id,
          providerRegistrantId:row.providerRegistrantId,personId:row.personId,aliasId:row.aliasId,revision:row.revision,
          dataRevision:row.dataRevision,state:row.state,present:true});
        if(current!==member.completionRevision)unavailable();
      }
    }
  }

  private assertPlacement(ctx:AuthorizedMainContext,record:{id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;occurrence:{id:string}},id:string,occurrenceId:string):void{
    if(record.id!==id||record.occurrence?.id!==occurrenceId||record.organizationId!==ctx.organizationId||
      record.applicationId!==ctx.applicationId||record.environmentId!==ctx.environmentId||record.branchId!==ctx.branchId)unavailable();
  }

  private async occurrenceOwned(ctx:AuthorizedMainContext,id:string){
    const occurrence=await SessionOccurrence.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(occurrence===null)return null;
    if(!occurrence||occurrence.id!==id||occurrence.organizationId!==ctx.organizationId||
      occurrence.applicationId!==ctx.applicationId||occurrence.environmentId!==ctx.environmentId||occurrence.branchId!==ctx.branchId)unavailable();
    return occurrence;
  }

  private readHeadFrom(ctx:AuthorizedMainContext,row:{reminderGeneration?:string;reminderState?:string;activeReminderRevisionId?:string}):StoredHead|null{
    const {reminderGeneration:generation,reminderState:state,activeReminderRevisionId:activeRevisionId}=row;
    if((generation==null||generation===unpreparedReminderGeneration)&&state==null&&activeRevisionId==null)return null;
    if(typeof generation!=='string'||!generation.trim()||generation===unpreparedReminderGeneration)unavailable();
    if(state!=='ready'&&state!=='paused'&&state!=='invalidated')unavailable();
    if(state==='ready'&&!activeRevisionId)unavailable();
    if(activeRevisionId!=null&&!this.generatedId(ctx,'reminder-revision',activeRevisionId))unavailable();
    return {generation,state,...(activeRevisionId?{activeRevisionId}:{})};
  }

  private ownsRow(ctx:AuthorizedMainContext,row:{organizationId:string;applicationId:string;environmentId:string;branchId:string}):boolean{
    return row.organizationId===ctx.organizationId&&row.applicationId===ctx.applicationId&&
      row.environmentId===ctx.environmentId&&row.branchId===ctx.branchId;
  }

  private async configuredOccurrence(ctx:AuthorizedMainContext,occurrenceId:string,sessionId:string):Promise<ConfiguredOccurrence>{
    const session=await Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!session||session.id!==sessionId||!this.ownsRow(ctx,session)||!session.connection?.id)throw new SessionMainAccessError();
    const audienceId=this.id(ctx,'reminder-audience',sessionId);
    const audience=await SessionReminderAudience.selectAll().where(p=>p.equals({id:audienceId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!audience||audience.id!==audienceId||audience.session?.id!==sessionId||audience.audienceSource!=='provider-registry'||
      !this.ownsRow(ctx,audience))throw new SessionMainAccessError();
    return {occurrenceId,sessionId,connectionId:session.connection.id,checkpointId:session.syncCheckpoint?.id,
      providerSessionId:session.providerSessionId,storedMode:session.providerRegistrationMode,audienceRevision:audience.revision,
      coverageRevision:audience.coverageRevision,audienceHealth:audience.health,audienceEnabled:audience.enabled,lastCompleteAt:audience.lastCompleteAt};
  }

  private async verifyResume(ctx:AuthorizedMainContext,configuration:ConfiguredOccurrence,manifest:OccurrenceReminderManifest):Promise<void>{
    const {audienceEnabled,audienceHealth,audienceRevision,coverageRevision,lastCompleteAt,connectionId,checkpointId,sessionId,providerSessionId,storedMode}=configuration;
    if(audienceEnabled!==true||audienceHealth!=='synced'||audienceRevision!==manifest.audienceRevision||
      coverageRevision!==manifest.coverageRevision||!(lastCompleteAt instanceof Date)||!Number.isFinite(lastCompleteAt.getTime())||
      !checkpointId)throw new ReminderSettingsUnavailableError();
    const dataset=this.binding.dataset,policyId=this.seriesReminderPolicyId(ctx,sessionId);
    const connection=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).one().exec(dataset);
    if(connection?.id!==connectionId||!this.ownsRow(ctx,connection)||connection.providerKind!=='zoom'||connection.health!=='connected'||
      !Array.isArray(connection.grantedApplicationIds)||!connection.grantedApplicationIds.includes(ctx.applicationId))throw new ReminderSettingsUnavailableError();
    const policy=await SessionReminderPolicy.selectAll().where(p=>p.equals({id:policyId}).and(mainScope(p,ctx))).one().exec(dataset);
    const checkpoint=await SessionSyncCheckpoint.selectAll().where(p=>p.equals({id:checkpointId}).and(mainScope(p,ctx))).one().exec(dataset);
    if(policy?.id!==policyId||!this.ownsRow(ctx,policy)||policy.connection?.id!==connectionId||policy.session?.id!==sessionId||policy.enabled!==true||
      checkpoint?.id!==checkpointId||!this.ownsRow(ctx,checkpoint)||checkpoint.state!=='synced'||
      checkpoint.session?.id!==sessionId||checkpoint.connection?.id!==connectionId||
      checkpoint.providerSessionId!==providerSessionId)throw new ReminderSettingsUnavailableError();
    try{
      const mode=readProviderRegistrationMode(storedMode??undefined);
      if(!mode||mode==='unsupported:v1')unavailable();
      const rows=await SessionOccurrence.select(p=>[
        p.organizationId,p.applicationId,p.environmentId,p.branchId,p.session,p.providerOccurrenceId,p.state,
      ]).where(p=>mainScope(p,ctx).and(p.session.equals({id:sessionId}))).exec(dataset);
      const occurrences=rows.map(row=>{
        if(!this.ownsRow(ctx,row)||row.session?.id!==sessionId||(row.state!=='scheduled'&&row.state!=='cancelled'))unavailable();
        return {occurrenceId:row.id,providerOccurrenceId:row.providerOccurrenceId,cancelled:row.state==='cancelled'};
      });
      const currentCoverage=providerRegistryCoverageRevision(ctx,{connectionId,providerAccountId:connection.providerAccountId,
        sessionId,providerSessionId,mode,occurrences,allSeriesRegistrants:this.allSeriesRegistrants});
      const occurrence=occurrences.find(row=>row.occurrenceId===configuration.occurrenceId);
      const scheduledMeeting=mode==='zoom:scheduled:v1';
      if(currentCoverage!==coverageRevision||!occurrence||occurrence.cancelled||
        scheduledMeeting!==(occurrence.providerOccurrenceId==='single'))unavailable();
      await this.verifyMembers(ctx,configuration.occurrenceId,manifest,{connectionId,providerAccountId:connection.providerAccountId,
        sessionId,providerSessionId,...(scheduledMeeting?{}:{providerOccurrenceId:occurrence.providerOccurrenceId})});
    }catch{throw new ReminderSettingsUnavailableError();}
  }

  private status(head:StoredHead|null):OccurrenceReminderStatus{
    return head?{state:head.state,generation:head.generation}:{state:'unprepared',generation:null};
  }

  async organizerStatus(value:AuthorizedMainContext,occurrenceId:string,authorize:()=>Promise<void>):Promise<OccurrenceReminderStatus>{
    const id=identifier(occurrenceId),admitted=await this.admit(value,'read');
    return this.inOccurrence(admitted,id,async()=>{
      const ctx=await this.admit(admitted,'read');
      await authorize();
      const occurrence=await this.occurrenceOwned(ctx,id);
      if(!occurrence?.session?.id)throw new SessionMainAccessError();
      await this.configuredOccurrence(ctx,id,occurrence.session.id);
      await authorize();
      return this.status(this.readHeadFrom(ctx,occurrence));
    });
  }

  async setOrganizerPaused(value:AuthorizedMainContext,occurrenceId:string,expectedGeneration:string|null,paused:boolean,authorize:()=>Promise<void>):Promise<{sessionId:string;status:OccurrenceReminderStatus}>{
    const id=identifier(occurrenceId),expected=expectedGeneration===null?null:identifier(expectedGeneration);
    if(typeof paused!=='boolean')unavailable();
    const admitted=await this.admit(value,'write');
    return this.inOccurrence(admitted,id,async()=>{
      const ctx=await this.admit(admitted,'write');
      await authorize();
      const occurrence=await this.occurrenceOwned(ctx,id);
      if(!occurrence?.session?.id)throw new SessionMainAccessError();
      const configuration=await this.configuredOccurrence(ctx,id,occurrence.session.id);
      const prior=this.readHeadFrom(ctx,occurrence);
      if((prior?.generation??null)!==expected)throw new ReminderSettingsConflictError();
      const activeRevisionId=prior?.activeRevisionId;
      if(!paused){
        if(!prior||(prior.state!=='paused'&&prior.state!=='ready')||!activeRevisionId||occurrence.state!=='scheduled')throw new ReminderSettingsUnavailableError();
        const revision=await this.revisionOwned(ctx,id,activeRevisionId);
        if(!revision||revision.manifest.occurrenceRevision!==occurrence.revision)throw new ReminderSettingsUnavailableError();
        await this.verifyResume(ctx,configuration,revision.manifest);
      }
      const state=paused?'paused':'ready';
      await authorize();
      if(prior?.state===state)return {sessionId:configuration.sessionId,status:this.status(prior)};
      const saved=await this.writeHead(ctx,id,occurrence.revision,occurrence.reminderGeneration,state,activeRevisionId);
      if(!saved)throw new ReminderSettingsConflictError();
      return {sessionId:configuration.sessionId,status:this.status(saved)};
    });
  }

  private async headOwned(ctx:AuthorizedMainContext,occurrenceId:string):Promise<StoredHead|null>{
    const row=await this.occurrenceOwned(ctx,occurrenceId);
    return row===null?null:this.readHeadFrom(ctx,row);
  }

  private async revisionOwned(ctx:AuthorizedMainContext,occurrenceId:string,id:string):Promise<Snapshot|null>{
    if(!this.generatedId(ctx,'reminder-revision',identifier(id)))unavailable();
    const row=await SessionReminderRevision.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(row===null)return null;
    if(!row)unavailable();
    this.assertPlacement(ctx,row,id,occurrenceId);
    if(typeof row.manifest!=='string'||this.revisionId(ctx,occurrenceId,row.manifest)!==id)unavailable();
    const manifest=decode(row.manifest);
    this.checkMemberIds(ctx,manifest);
    return {id,manifest};
  }

  async readHead(value:AuthorizedMainContext,occurrenceId:string):Promise<StoredHead|null>{
    const ctx=await this.admit(value,'read');
    const head=await this.headOwned(ctx,identifier(occurrenceId));
    await this.check(ctx,'read');
    return head;
  }

  async readActive(value:AuthorizedMainContext,occurrenceId:string):Promise<{head:StoredHead|null;revision:Snapshot|null}|null>{
    const ctx=await this.admit(value,'read'),id=identifier(occurrenceId);
    const row=await this.occurrenceOwned(ctx,id);
    if(!row)unavailable();
    const head=this.readHeadFrom(ctx,row);
    if(!head)return row.reminderGeneration===unpreparedReminderGeneration?{head:null,revision:null}:null;
    await this.check(ctx,'read');
    const revision=head.state==='ready'&&head.activeRevisionId?await this.revisionOwned(ctx,id,head.activeRevisionId):null;
    if(head.state==='ready'&&!revision)unavailable();
    await this.check(ctx,'read');
    return {head,revision};
  }

  /** Upgrade an existing occurrence under the supervised writer's schedule coordinator. */
  async initialize(value:AuthorizedMainContext,occurrenceId:string,expectedRevision:string,verifyCurrent?:()=>Promise<void>):Promise<void>{
    const id=identifier(occurrenceId),revision=identifier(expectedRevision);
    const admitted=await this.admit(value,'write');
    return this.inOccurrence(admitted,id,async()=>{
      const ctx=await this.admit(admitted,'write');
      const occurrence=await this.occurrenceOwned(ctx,id);
      if(!occurrence||occurrence.revision!==revision)unavailable();
      this.readHeadFrom(ctx,occurrence);
      if(occurrence.reminderGeneration!=null)return;
      await verifyCurrent?.();
      await this.check(ctx,'write');
      await SessionOccurrence.update({reminderGeneration:unpreparedReminderGeneration}).where(p=>
        p.equals({id}).and(mainScope(p,ctx)).and(p.revision.equals(revision))).exec(this.binding.dataset);
      const saved=await this.occurrenceOwned(ctx,id);
      if(saved?.revision!==revision||saved.reminderGeneration!==unpreparedReminderGeneration)unavailable();
    });
  }

  /** Prepare and read back a full immutable replacement before queuing publication. */
  async stage(value:AuthorizedMainContext,occurrenceId:string,manifest:OccurrenceReminderManifest,verifyCurrent?:()=>Promise<void>):Promise<string>{
    const idOfOccurrence=identifier(occurrenceId),encoded=encode(manifest),candidate=decode(encoded);
    const ctx=await this.admit(value,'write');
    this.checkMemberIds(ctx,candidate);
    const id=this.revisionId(ctx,idOfOccurrence,encoded),dataset=this.binding.dataset;
    const occurrence=await this.occurrenceOwned(ctx,idOfOccurrence);
    if(!occurrence||occurrence.revision!==candidate.occurrenceRevision)unavailable();
    await this.verifyMembers(ctx,idOfOccurrence,candidate);
    const exists=await this.revisionOwned(ctx,idOfOccurrence,id);
    await verifyCurrent?.();
    await this.check(ctx,'write');
    if(exists)return id;
    await SessionReminderRevision.create({...scopeFields(ctx),occurrence:{id:idOfOccurrence},manifest:encoded}).withId(id).exec(dataset);
    if(!await this.revisionOwned(ctx,idOfOccurrence,id))unavailable();
    return id;
  }

  /** Join the existing handoff coordinator and reject an obsolete head generation. */
  async publish(value:AuthorizedMainContext,occurrenceId:string,expectedGeneration:string|null,change:HeadChange,verifyCurrent?:()=>Promise<void>):Promise<StoredHead|null>{
    const target={...change},idOfOccurrence=identifier(occurrenceId);
    if(target.state!=='ready'&&target.state!=='paused'&&target.state!=='invalidated')unavailable();
    if(target.state==='ready')identifier(target.revisionId);
    const authorized=await this.admit(value,'write');
    return this.inOccurrence(authorized,idOfOccurrence,async()=>{
      const ctx=await this.admit(authorized,'write');
      const current=await this.occurrenceOwned(ctx,idOfOccurrence);
      if(!current)unavailable();
      const prior=this.readHeadFrom(ctx,current);
      if((prior?.generation??null)!==expectedGeneration||(!prior&&current.reminderGeneration!==unpreparedReminderGeneration))return null;
      // A background refresh can update the prepared roster while leaving the pause in effect.
      if(prior?.state==='paused'&&target.state!=='paused')return null;
      const supplied=target.state==='invalidated'?undefined:target.revisionId;
      const activeRevisionId=supplied??prior?.activeRevisionId;
      if(supplied!==undefined){
        const revision=await this.revisionOwned(ctx,idOfOccurrence,supplied);
        if(!revision||current.revision!==revision.manifest.occurrenceRevision||current.state!=='scheduled')return null;
        await this.verifyMembers(ctx,idOfOccurrence,revision.manifest);
      }
      if(prior?.state===target.state&&prior.activeRevisionId===activeRevisionId)return prior;
      await verifyCurrent?.();
      return this.writeHead(ctx,idOfOccurrence,current.revision,current.reminderGeneration,target.state,activeRevisionId);
    });
  }
  private async writeHead(ctx:AuthorizedMainContext,occurrenceId:string,scheduleRevision:string,previousGeneration:string|undefined,state:StoredHead['state'],activeRevisionId:string|undefined):Promise<StoredHead|null>{
    const generation=randomUUID();
    const fields={reminderGeneration:generation,reminderState:state,...(activeRevisionId?{activeReminderRevisionId:activeRevisionId}:{})};
    await this.check(ctx,'write');
    // Legacy pause runs under the supervised writer's coordinator. Existing generations also compare in the write.
    await SessionOccurrence.update(fields).where(p=>{
      const exact=p.equals({id:occurrenceId}).and(mainScope(p,ctx)).and(p.revision.equals(scheduleRevision));
      return previousGeneration==null?exact:exact.and(p.reminderGeneration.equals(previousGeneration));
    }).exec(this.binding.dataset);
    const saved=await this.headOwned(ctx,occurrenceId);
    if(saved?.generation!==generation)return null;
    if(saved.state!==state||saved.activeRevisionId!==activeRevisionId)unavailable();
    return saved;
  }

}
