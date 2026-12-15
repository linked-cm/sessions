import {snapshotZoomInput} from '../providers/zoom/snapshotZoomInput.js';
import type {AuthorizedMainContext,SessionOrganizerAPI,SessionOrganizerOperation,SessionOrganizerOverview,SessionDeliveryPreview,SessionProviderRegistryResult,SessionWorkerStatus,SessionChangePublisher} from '../../index.js';
import type {CommonSessionData,SessionProvider} from '../../contracts/provider.js';
import type {OrganizerZoomSettings,ZoomSettingsV1} from '../../contracts/zoom.js';
import {Session,SessionOccurrence,SessionConnection,SessionRegistration,SessionSyncCheckpoint} from '../../shapes/models.js';
import {ZoomApiError} from '../providers/zoom/ZoomHttp.js';
import {parseInstant,assertTimeZone} from '@linked.cm/notifications/models';
import {MainSessionStore,mainScope,identifier,SessionMainAccessError,SessionProcessCoordinator,sessionSchedulePath,type MainSessionBinding} from './context.js';
import {ProviderRegistrySetupRequiredError,ProviderRegistryUnavailableError} from './registryReconciliation.js';
import type {MainGraphZoomGrantStore} from './grants.js';
import type {MainZoomOAuth,MainZoomOAuthOptions} from './oauth.js';
import type {MainZoomCommandService} from './commands.js';
import type {MainSessionSyncService} from './sync.js';
import {validateZoomSettings} from '../providers/zoom/validateZoomSettings.js';
import {validateReminderPolicy} from '../reminders/projectSessionReminders.js';
import type {ReminderPolicy} from '../reminders/types.js';
import {safeOperationStatus} from './status.js';
import type {OccurrenceReminderStore} from './occurrenceReminders.js';
import {ReminderSettingsUnavailableError,type MainReminderPolicyStore,type ProviderAudienceSelection} from './reminderPolicies.js';

export interface MainOrganizerOptions {
  binding:MainSessionBinding;coordinator?:SessionProcessCoordinator;managementEnabled():boolean;
  publisher:SessionChangePublisher;
  authorizeOrganizer(ctx:AuthorizedMainContext,operation:SessionOrganizerOperation):Promise<void>;
  provider:SessionProvider<ZoomSettingsV1>;oauth:Pick<MainZoomOAuth,'begin'|'complete'>&{options:Pick<MainZoomOAuthOptions,'registeredRedirectUris'>};
  grants:Pick<MainGraphZoomGrantStore,'read'|'connectionId'>;commands:Pick<MainZoomCommandService,'execute'|'status'>;
  sync:Pick<MainSessionSyncService,'reconcile'>;worker:()=>SessionWorkerStatus;
  preview(ctx:AuthorizedMainContext,occurrenceId:string):Promise<SessionDeliveryPreview>;
  reminderPolicies:Pick<MainReminderPolicyStore,'setConnection'|'setProviderAudience'|'getConnection'|'getProviderAudience'|'setSeries'|'getSeries'>;
  providerRegistry?:{reconcile(ctx:AuthorizedMainContext,input:{sessionId:string}):Promise<SessionProviderRegistryResult>};
  occurrenceReminders?:Pick<OccurrenceReminderStore,'organizerStatus'|'setOrganizerPaused'>;
  now?:()=>Date;
}
function common(value:Partial<CommonSessionData>,full=false):Partial<CommonSessionData>{
  const result:Partial<CommonSessionData>={};if(full||value.title!==undefined)result.title=identifier(value.title);
  if(value.description!==undefined){if(typeof value.description!=='string')throw new TypeError('Invalid description');result.description=value.description;}
  if(full||value.kind!==undefined){if(value.kind!=='meeting')throw new TypeError('Only meeting capability is available');result.kind='meeting';}
  if(full||value.startUtc!==undefined)result.startUtc=parseInstant(value.startUtc!).toISOString();
  if(full||value.endUtc!==undefined)result.endUtc=parseInstant(value.endUtc!).toISOString();
  if(result.endUtc&&(!result.startUtc||Date.parse(result.endUtc)<=Date.parse(result.startUtc)))throw new TypeError('Chronological start and end required');
  if(full||value.timezone!==undefined)result.timezone=assertTimeZone(value.timezone!);return result;
}
function settings(value:Partial<OrganizerZoomSettings>):Partial<OrganizerZoomSettings>{
  return validateZoomSettings(value) as Partial<OrganizerZoomSettings>;
}
function ownedIndexed(value:unknown):unknown[] {
  if(!Array.isArray(value))throw new Error('Reminder settings unavailable');
  const length=value.length,owned:unknown[]=[];
  for(let index=0;index<length;index+=1)owned.push(value[index]);
  return owned;
}
function safeReminderPolicy(value:unknown):ReminderPolicy {
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Reminder settings unavailable');
    const record=value as Record<string,unknown>;
    const revision=record.revision,enabled=record.enabled,notifyChanges=record.notifyChanges,lateGraceMinutes=record.lateGraceMinutes,expiryMinutesAfterStart=record.expiryMinutesAfterStart,staleData=record.staleData;
    const offsetsRaw=ownedIndexed(record.offsetsMinutes),channelsRaw=ownedIndexed(record.channels),reminder=record.reminderTemplate,change=record.changeTemplate;
    if(typeof revision!=='string'||typeof enabled!=='boolean'||typeof notifyChanges!=='boolean'||typeof lateGraceMinutes!=='number'||typeof expiryMinutesAfterStart!=='number'||(staleData!=='suppress'&&staleData!=='last-known'))throw new Error('Reminder settings unavailable');
    if(!reminder||typeof reminder!=='object'||Array.isArray(reminder)||!change||typeof change!=='object'||Array.isArray(change))throw new Error('Reminder settings unavailable');
    const reminderRecord=reminder as Record<string,unknown>,changeRecord=change as Record<string,unknown>;
    const reminderKey=reminderRecord.key,reminderVersion=reminderRecord.version,changeKey=changeRecord.key,changeVersion=changeRecord.version;
    if(typeof reminderKey!=='string'||typeof reminderVersion!=='string'||typeof changeKey!=='string'||typeof changeVersion!=='string')throw new Error('Reminder settings unavailable');
    const offsetsMinutes:number[]=[],channels:string[]=[];
    for(let index=0;index<offsetsRaw.length;index+=1){const item=offsetsRaw[index];if(typeof item!=='number')throw new Error('Reminder settings unavailable');offsetsMinutes.push(item);}
    for(let index=0;index<channelsRaw.length;index+=1){const item=channelsRaw[index];if(typeof item!=='string')throw new Error('Reminder settings unavailable');channels.push(item);}
    const policy:ReminderPolicy={revision,enabled,offsetsMinutes,channels,reminderTemplate:{key:reminderKey,version:reminderVersion},changeTemplate:{key:changeKey,version:changeVersion},notifyChanges,lateGraceMinutes,expiryMinutesAfterStart,staleData};
    validateReminderPolicy(policy);
    return policy;
  }catch{throw new ReminderSettingsUnavailableError();}
}
function safeProviderAudience(value:unknown):ProviderAudienceSelection {
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Reminder settings unavailable');
    const record=value as Record<string,unknown>;
    const source=record.source,enabled=record.enabled,revision=record.revision;
    if(source!=='provider-registry'||typeof enabled!=='boolean'||typeof revision!=='string'||!revision.trim())throw new Error('Reminder settings unavailable');
    return {source:'provider-registry',enabled,revision};
  }catch{throw new ReminderSettingsUnavailableError();}
}
function grantedApplications(value:unknown):string[]{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid stored connection');
  const apps=(value as Record<string,unknown>).grantedApplicationIds;
  if(!Array.isArray(apps)||!apps.every(item=>typeof item==='string'))throw new Error('Invalid stored connection grants');
  return [...apps] as string[];
}
/** Fixed private methods. No generic queries or provider bodies cross this boundary. */
export class MainSessionOrganizerService extends MainSessionStore implements SessionOrganizerAPI {
  private readonly coordinator:SessionProcessCoordinator;
  constructor(readonly options:MainOrganizerOptions){super(options.binding);this.coordinator=options.coordinator??new SessionProcessCoordinator();}
  private async organizer(value:AuthorizedMainContext,operation:SessionOrganizerOperation):Promise<AuthorizedMainContext>{
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const ctx=await this.admit(value,['overview','listImportable','commandStatus','preview','getOccurrenceReminders'].includes(operation)?'read':'write');
    await this.options.authorizeOrganizer(ctx,operation);
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');return ctx;
  }
  private async owned(ctx:AuthorizedMainContext,id:string,grant=true){
    const row=await SessionConnection.selectAll().where(p=>p.equals({id:identifier(id)}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!row||row.providerKind!=='zoom'||(grant&&!grantedApplications(row).includes(ctx.applicationId)))throw new Error('Connection not granted');return row;
  }
  async overview(context:AuthorizedMainContext):Promise<SessionOrganizerOverview>{
    const ctx=await this.organizer(context,'overview');
    const [connections,sessions,occurrences,registrations,checkpoints]=await Promise.all([
      SessionConnection.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
      Session.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
      SessionOccurrence.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
      SessionRegistration.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
      SessionSyncCheckpoint.selectAll().where(p=>mainScope(p,ctx)).exec(this.binding.dataset),
    ]);
    const connectionViews=await Promise.all(connections.map(async row=>{
      let health=row.health;
      if(row.providerKind==='zoom'&&health==='connected'){
        // Read the same scoped, validated grant that provider calls require.
        try{
          const grant=await this.options.grants.read(ctx,row.id);
          if(grant.state==='disconnected'||grant.connectionHealth==='disconnected')health='disconnected';
          else if(grant.state!=='ready'||grant.connectionHealth!=='connected')health='unavailable';
        }catch(error){
          health=error instanceof ZoomApiError&&error.code==='grant-disconnected'?'disconnected':'unavailable';
        }
      }
      return {id:row.id,providerKind:row.providerKind,providerAccountId:row.providerAccountId,
        health,grantedApplicationIds:grantedApplications(row)};
    }));
    await this.organizer(ctx,'overview');
    const worker=this.options.worker();
    if(typeof worker.enabled!=='boolean'||typeof worker.running!=='boolean')throw new Error('Invalid worker status');
    return {scope:{organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main'},
      authorizationRedirectUris:[...this.options.oauth.options.registeredRedirectUris],worker:{enabled:worker.enabled,running:worker.running},
      connections:connectionViews,
      sessions:sessions.map(row=>{const registrationCounts:Record<string,number>=Object.create(null) as Record<string,number>;
        for(const item of registrations.filter(item=>item.session.id===row.id))registrationCounts[item.state]=(registrationCounts[item.state]??0)+1;
        return {id:row.id,title:row.title,connectionId:row.connection.id,providerSessionId:row.providerSessionId,revision:row.revision,registrationCounts,
          syncState:checkpoints.find(item=>item.session.id===row.id)?.state??'unknown',occurrences:occurrences.filter(item=>item.session.id===row.id).map(item=>({
            id:item.id,title:row.title,startUtc:item.startUtc.toISOString(),endUtc:item.endUtc.toISOString(),timezone:item.timezone,state:item.state,revision:item.revision}))};}),
    };
  }
  async beginConnection(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['beginConnection']>[1]){
    const copy={...input},ctx=await this.organizer(context,'beginConnection');
    const registered=this.options.oauth.options.registeredRedirectUris,redirectUri=copy.redirectUri??(registered.length===1?registered[0]:undefined);
    if(!redirectUri||!registered.includes(redirectUri))throw new TypeError('Select a registered OAuth callback');
    const key=identifier(copy.connectionId);
    const existing=await SessionConnection.selectAll().where(p=>p.equals({id:key}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(existing&&existing.providerKind!=='zoom')throw new Error('Connection provider mismatch');
    const connectionId=existing?.id??this.options.grants.connectionId(ctx,key);
    return {connectionId,authorizationUrl:await this.options.oauth.begin(ctx,connectionId,redirectUri)};
  }
  async completeConnection(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['completeConnection']>[1]){
    const copy={...input},ctx=await this.organizer(context,'completeConnection');const result=await this.options.oauth.complete(ctx,identifier(copy.state),identifier(copy.code));
    const connectionId=identifier(result.connectionId);await this.changed(ctx,this.options.publisher,connectionId);return {connectionId};
  }
  async listImportable(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['listImportable']>[1]){
    const copy={...input},ctx=await this.organizer(context,'listImportable');await this.owned(ctx,copy.connectionId);
    if(!this.options.provider.capabilities.import)throw new Error('Import capability unavailable');
    const result=await this.options.provider.listImportable(ctx,copy.connectionId,copy.cursor);
    await this.organizer(ctx,'listImportable');
    return {items:result.items.map(item=>({ref:{connectionId:copy.connectionId,providerSessionId:item.ref.providerSessionId},title:item.title,kind:item.kind})),
      ...(result.nextCursor?{nextCursor:result.nextCursor}:{})};
  }
  async importSession(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['importSession']>[1]){
    const copy={...input},ctx=await this.organizer(context,'importSession');await this.owned(ctx,copy.connectionId);
    const attribution={operationId:identifier(copy.operationId),actorId:ctx.actorId,requestedAt:(this.options.now?.()??new Date()).toISOString()};
    const result=await this.options.sync.reconcile(ctx,{connectionId:copy.connectionId,providerSessionId:identifier(copy.providerSessionId)});
    return result.state==='mapping-review'?{...attribution,state:'mapping-review' as const,sessionId:result.sessionId,missingProviderOccurrenceIds:[...result.missingProviderOccurrenceIds]}:
      {...attribution,state:'confirmed' as const,sessionId:result.sessionId,revision:result.revision};
  }
  async createSession(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['createSession']>[1]){
    const copy=snapshotZoomInput(input),ctx=await this.organizer(context,'createSession');await this.owned(ctx,copy.connectionId);
    if(!this.options.provider.capabilities.create)throw new Error('Create capability unavailable');
    const safeCommon=common(copy.common,true) as CommonSessionData,safeSettings=settings(copy.providerSettings);
    const grant=await this.options.grants.read(ctx,copy.connectionId);await this.organizer(ctx,'createSession');
    const result=await this.options.commands.execute(ctx,identifier(copy.operationId),{kind:'create',draft:{connectionId:copy.connectionId,
      common:safeCommon,providerSettings:{...safeSettings,version:1,hostUserId:grant.grant.hostUserId}}});
    return safeOperationStatus(ctx,copy.operationId,result);
  }
  async updateSettings(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['updateSettings']>[1]){
    const copy=snapshotZoomInput(input),ctx=await this.organizer(context,'updateSettings');if(!['series','occurrence'].includes(copy.scope))throw new TypeError('Explicit edit scope required');
    const occurrence=await SessionOccurrence.selectAll().where(p=>p.equals({id:identifier(copy.occurrenceId)}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!occurrence)throw new Error('Occurrence unavailable');
    const session=await Session.selectAll().where(p=>p.equals({id:occurrence.session.id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!session)throw new Error('Session unavailable');await this.owned(ctx,session.connection.id);
    await this.organizer(ctx,'updateSettings');
    const result=await this.options.commands.execute(ctx,identifier(copy.operationId),{kind:'update',ref:{connectionId:session.connection.id,providerSessionId:session.providerSessionId,
      ...(copy.scope==='occurrence'?{providerOccurrenceId:occurrence.providerOccurrenceId}:{})},edit:{scope:copy.scope,expectedRevision:identifier(copy.expectedRevision),
      common:common(copy.common??{}),...(copy.providerSettings?{providerSettings:settings(copy.providerSettings)}:{}),
      ...(copy.expectedOccurrences!==undefined?{expectedOccurrences:copy.expectedOccurrences}:{})}},'series');
    return safeOperationStatus(ctx,copy.operationId,result);
  }
  async commandStatus(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['commandStatus']>[1]){
    const copy={...input},ctx=await this.organizer(context,'commandStatus');return safeOperationStatus(ctx,copy.operationId,await this.options.commands.status(ctx,identifier(copy.operationId)));
  }
  async connectionGrants(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['connectionGrants']>[1]){
    const copy=snapshotZoomInput(input),ctx=await this.organizer(context,'connectionGrants'),connectionId=identifier(copy.connectionId);
    if(!Array.isArray(copy.grantedApplicationIds)||copy.grantedApplicationIds.some(id=>id!==ctx.applicationId))throw new Error('Use a separate app-scoped connection for another application');
    const grantedApplicationIds=[...new Set(copy.grantedApplicationIds)];
    await this.coordinator.runSchedule([sessionSchedulePath(ctx,connectionId)],async()=>{
      const current=await this.organizer(ctx,'connectionGrants');
      await this.owned(current,connectionId,false);
      await this.organizer(current,'connectionGrants');
      await SessionConnection.update({grantedApplicationIds}).where(p=>p.equals({id:connectionId}).and(mainScope(p,current))).exec(this.binding.dataset);
    });
    await this.changed(ctx,this.options.publisher,connectionId);
    return {id:connectionId,grantedApplicationIds};
  }
  async preview(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['preview']>[1]){
    const copy={...input},ctx=await this.organizer(context,'preview'),result=await this.options.preview(ctx,identifier(copy.occurrenceId));
    const {total,recipients,byChannel,staleOccurrenceIds}=result;
    const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
    if(!count(total)||!count(recipients)||!byChannel||typeof byChannel!=='object'||Array.isArray(byChannel)||!Array.isArray(staleOccurrenceIds))throw new Error('Invalid delivery preview');
    const channels=Object.entries(byChannel),stale=Array.from(staleOccurrenceIds);
    if(channels.some(([channel,value])=>!channel.trim()||!count(value))||stale.some(id=>typeof id!=='string'||!id.trim()))throw new Error('Invalid delivery preview');
    await this.organizer(ctx,'preview');
    return {total,recipients,byChannel:Object.fromEntries(channels),staleOccurrenceIds:stale};
  }
  /** Store copies the caller input before its first await and performs fresh admission after the schedule key. */
  async setConnectionReminderPolicy(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['setConnectionReminderPolicy']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const {revision}=await this.options.reminderPolicies.setConnection(context,input);
    return {revision};
  }
  /** Store copies the caller input before its first await and performs fresh admission after the schedule key. */
  async setProviderAudience(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['setProviderAudience']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const {revision}=await this.options.reminderPolicies.setProviderAudience(context,input);
    return {revision};
  }
  /** Store copies the caller input before its first await and admits the read after the schedule key. */
  async getConnectionReminderPolicy(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['getConnectionReminderPolicy']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const result=await this.options.reminderPolicies.getConnection(context,input);
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    let policy:ReminderPolicy|null;
    try{policy=result.policy;}catch{throw new ReminderSettingsUnavailableError();}
    if(policy===null)return {policy:null};
    return {policy:safeReminderPolicy(policy)};
  }
  async setSeriesReminderPolicy(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['setSeriesReminderPolicy']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    return this.options.reminderPolicies.setSeries(context,input);
  }
  async getSeriesReminderPolicy(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['getSeriesReminderPolicy']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const {policy}=await this.options.reminderPolicies.getSeries(context,input);
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    return {policy:policy===null?null:safeReminderPolicy(policy)};
  }
  /** Store copies the caller input before its first await and admits the read after the schedule key. */
  async getProviderAudience(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['getProviderAudience']>[1]){
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    const result=await this.options.reminderPolicies.getProviderAudience(context,input);
    if(this.options.managementEnabled()!==true)throw new Error('Session management is disabled');
    let audience:ProviderAudienceSelection|null;
    try{audience=result.audience;}catch{throw new ReminderSettingsUnavailableError();}
    if(audience===null)return {audience:null};
    return {audience:safeProviderAudience(audience)};
  }
  private occurrenceAuthorizer(context:AuthorizedMainContext,operation:'getOccurrenceReminders'|'setOccurrenceRemindersPaused'){
    return async()=>{
      const ctx=await this.organizer(context,operation);
      if(ctx.actorId===this.binding.automationActorId)throw new SessionMainAccessError();
    };
  }
  async getOccurrenceReminders(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['getOccurrenceReminders']>[1]){
    const occurrenceId=identifier(input.occurrenceId),store=this.options.occurrenceReminders;
    const ctx=await this.organizer(context,'getOccurrenceReminders');
    if(!store)throw new ReminderSettingsUnavailableError();
    return store.organizerStatus(ctx,occurrenceId,this.occurrenceAuthorizer(ctx,'getOccurrenceReminders'));
  }
  async setOccurrenceRemindersPaused(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['setOccurrenceRemindersPaused']>[1]){
    const copy=snapshotZoomInput(input),store=this.options.occurrenceReminders;
    const ctx=await this.organizer(context,'setOccurrenceRemindersPaused');
    if(!store)throw new ReminderSettingsUnavailableError();
    const {sessionId,status}=await store.setOrganizerPaused(ctx,copy.occurrenceId,copy.expectedGeneration,copy.paused,this.occurrenceAuthorizer(ctx,'setOccurrenceRemindersPaused'));
    await this.changed(ctx,this.options.publisher,sessionId,status.generation??undefined);
    return status;
  }
  async reconcileProviderRegistrants(context:AuthorizedMainContext,input:Parameters<SessionOrganizerAPI['reconcileProviderRegistrants']>[1]):Promise<SessionProviderRegistryResult>{
    let sessionId:string;
    try{sessionId=identifier(input.sessionId);}catch{throw new ProviderRegistryUnavailableError();}
    const ctx=await this.organizer(context,'reconcileProviderRegistrants');
    const registry=this.options.providerRegistry;
    if(registry!==undefined){
      if(!registry||typeof registry!=='object'||typeof registry.reconcile!=='function')throw new ProviderRegistryUnavailableError();
      const reconcile=registry.reconcile.bind(registry);
      let result:unknown;
      try{result=await reconcile(ctx,{sessionId});}catch(error){
        if(error instanceof SessionMainAccessError)throw new SessionMainAccessError();
        if(error instanceof ProviderRegistrySetupRequiredError)throw new ProviderRegistrySetupRequiredError();
        throw new ProviderRegistryUnavailableError();
      }
      const safe=safeRegistryResult(result);
      await this.organizer(ctx,'reconcileProviderRegistrants');
      return safe;
    }
    let row:unknown;
    try{row=await Session.selectAll().where(p=>p.equals({id:sessionId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);}catch{throw new ProviderRegistryUnavailableError();}
    if(row===null)throw new SessionMainAccessError();
    if(row===undefined||row===false||row===0)throw new ProviderRegistryUnavailableError();
    let id:unknown,organizationId:unknown,applicationId:unknown,environmentId:unknown,branchId:unknown,connection:unknown;
    try{
      if(!row||typeof row!=='object'||Array.isArray(row))throw new Error('Provider registry unavailable');
      const record=row as Record<string,unknown>;
      id=record.id;organizationId=record.organizationId;applicationId=record.applicationId;environmentId=record.environmentId;branchId=record.branchId;connection=record.connection;
    }catch{throw new ProviderRegistryUnavailableError();}
    if(typeof id!=='string'||typeof organizationId!=='string'||typeof applicationId!=='string'||typeof environmentId!=='string'||branchId!=='main')throw new ProviderRegistryUnavailableError();
    if(id!==sessionId||organizationId!==ctx.organizationId||applicationId!==ctx.applicationId||environmentId!==ctx.environmentId)throw new SessionMainAccessError();
    let connectionId:string;
    try{
      if(!connection||typeof connection!=='object'||Array.isArray(connection))throw new Error('Provider registry unavailable');
      const relation=(connection as Record<string,unknown>).id;
      if(typeof relation!=='string'||!relation.trim())throw new Error('Provider registry unavailable');
      connectionId=identifier(relation);
    }catch{throw new ProviderRegistryUnavailableError();}
    const admitted=await this.organizer(ctx,'reconcileProviderRegistrants');
    let stored:unknown;
    try{stored=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId}).and(mainScope(p,admitted))).one().exec(this.binding.dataset);}catch{throw new ProviderRegistryUnavailableError();}
    if(stored===null)throw new SessionMainAccessError();
    if(stored===undefined||stored===false||stored===0)throw new ProviderRegistryUnavailableError();
    let storedId:unknown,storedOrg:unknown,storedApp:unknown,storedEnv:unknown,storedBranch:unknown,kind:unknown,account:unknown,health:unknown,grants:unknown;
    try{
      if(!stored||typeof stored!=='object'||Array.isArray(stored))throw new Error('Provider registry unavailable');
      const record=stored as Record<string,unknown>;
      storedId=record.id;storedOrg=record.organizationId;storedApp=record.applicationId;storedEnv=record.environmentId;storedBranch=record.branchId;
      kind=record.providerKind;account=record.providerAccountId;health=record.health;
      const listed=record.grantedApplicationIds;
      if(!Array.isArray(listed))throw new Error('Provider registry unavailable');
      const copied:unknown[]=[];
      for(let index=0;index<listed.length;index+=1)copied.push(listed[index]);
      grants=copied;
    }catch{throw new ProviderRegistryUnavailableError();}
    if(typeof storedId!=='string'||typeof storedOrg!=='string'||typeof storedApp!=='string'||typeof storedEnv!=='string'||storedBranch!=='main'||!Array.isArray(grants)||grants.some(item=>typeof item!=='string'))throw new ProviderRegistryUnavailableError();
    if(storedId!==connectionId||storedOrg!==admitted.organizationId||storedApp!==admitted.applicationId||storedEnv!==admitted.environmentId)throw new SessionMainAccessError();
    if(kind!=='zoom'||health!=='connected'||typeof account!=='string'||account.trim().length===0||!grants.includes(admitted.applicationId))throw new SessionMainAccessError();
    throw new ProviderRegistrySetupRequiredError();
  }
}
function safeRegistryResult(value:unknown):SessionProviderRegistryResult{
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Provider registry unavailable');
    const record=value as Record<string,unknown>;
    const state=record.state,counts=record.counts,lastCompleteAt=record.lastCompleteAt;
    if(state!=='synced'&&state!=='stale'&&state!=='repair-required'&&state!=='setup-required')throw new Error('Provider registry unavailable');
    if(!counts||typeof counts!=='object'||Array.isArray(counts))throw new Error('Provider registry unavailable');
    const countRecord=counts as Record<string,unknown>;
    const present=countRecord.present,approved=countRecord.approved,pending=countRecord.pending,rejected=countRecord.rejected,missing=countRecord.missing;
    const count=(item:unknown):item is number=>typeof item==='number'&&Number.isSafeInteger(item)&&item>=0;
    if(!count(present)||!count(approved)||!count(pending)||!count(rejected)||!count(missing))throw new Error('Provider registry unavailable');
    const result:SessionProviderRegistryResult={state,counts:{present,approved,pending,rejected,missing}};
    if(lastCompleteAt!==undefined){
      if(typeof lastCompleteAt!=='string'||new Date(lastCompleteAt).toISOString()!==lastCompleteAt)throw new Error('Provider registry unavailable');
      result.lastCompleteAt=lastCompleteAt;
    }
    return result;
  }catch{throw new ProviderRegistryUnavailableError();}
}
