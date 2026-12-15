import {randomUUID} from 'node:crypto';
import {parseInstant,scopeFields} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {SessionConnection,ZoomGrantRecord,ZoomOAuthState} from '../../shapes/models.js';
import {ZoomPrivateCodec,type ZoomGrant} from '../providers/zoom/ZoomPrivateCodec.js';
import {ZoomApiError} from '../providers/zoom/ZoomHttp.js';
import {snapshotZoomInput} from '../providers/zoom/snapshotZoomInput.js';
import {MainSessionStore,SessionProcessCoordinator,mainScope,identifier,sessionSchedulePath,type MainSessionBinding} from './context.js';
import {eraseZoomCommandRecords} from './commands.js';
import {eraseConnectionProviderRegistry} from './providerRegistryErasure.js';
import {cleanupZoomProjections} from './zoomProjectionCleanup.js';

function finiteInstant(value:unknown):Date|undefined{
  if(!(value instanceof Date)||!Number.isFinite(value.getTime()))return undefined;
  return new Date(value.getTime());
}
/** Account metadata is gone and the unlink fence has been cleared. Application access stays. */
export function zoomConnectionUnlinked(connection:{health?:string;pendingUnlink?:boolean;providerAccountId?:string;credentialReference?:string;grantedScopes?:readonly string[]}|null|undefined):boolean{
  if(!connection||connection.health!=='disconnected'||connection.pendingUnlink!==false)return false;
  return (connection.providerAccountId??'')===''&&(connection.credentialReference??'')===''&&(connection.grantedScopes??[]).length===0;
}

export interface MainGrantRepository {
  read(ctx:AuthorizedMainContext,connectionId:string):Promise<{id:string;version:string;state:string;grant:ZoomGrant;connectionHealth?:SessionConnection['health']}>;
  replace(ctx:AuthorizedMainContext,connectionId:string,expectedVersion:string,grant:ZoomGrant):Promise<string>;
  state(ctx:AuthorizedMainContext,connectionId:string,state:'ready'|'uncertain'|'disconnected',expectedVersion?:string):Promise<void>;
}
/** Encrypted grant and one-use authorization records. Connection changes share the delivery boundary. */
export class MainGraphZoomGrantStore extends MainSessionStore implements MainGrantRepository {
  constructor(binding:MainSessionBinding,readonly codec:ZoomPrivateCodec,readonly coordinator:SessionProcessCoordinator,
    readonly now:()=>Date=()=>new Date()){super(binding);}
  connectionId(context:AuthorizedMainContext,key:string):string{return this.id(context,'session-connection',identifier(key));}
  private updateConnection<T>(ctx:AuthorizedMainContext,connectionId:string,operation:()=>Promise<T>):Promise<T>{
    return this.coordinator.run(this.key(ctx,'grant',connectionId),()=>
      this.coordinator.runSchedule([sessionSchedulePath(ctx,connectionId)],async()=>{
        await this.check(ctx,'write');
        return operation();
      }));
  }
  async connect(context:AuthorizedMainContext,connectionId:string,grant:ZoomGrant,oauthStateId?:string):Promise<void>{
    const submitted=snapshotZoomInput(grant),ctx=await this.admit(context,'write');
    if(oauthStateId!==undefined)identifier(oauthStateId);
    return this.updateConnection(ctx,connectionId,async()=>{
      const current=this.now();
      if(!(current instanceof Date)||!Number.isFinite(current.getTime()))throw new TypeError('Current authorization time required');
      // Direct trusted connect uses this server time. OAuth uses the pending state's initiation
      // time so an uninstall during the exchange is not treated as older than the new grant.
      // A legacy OAuth state with no initiation time publishes no lower bound.
      let authorizedNotBefore:Date|undefined=new Date(current.getTime());
      // A callback must still hold the consumed state it presents. Direct callers do not.
      if(oauthStateId!==undefined){
        const pending=await ZoomOAuthState.selectAll().where(p=>p.equals({id:oauthStateId}).and(mainScope(p,ctx)).and(p.actorId.equals(ctx.actorId)).and(p.connectionId.equals(connectionId))).one().exec(this.binding.dataset);
        if(!pending?.used||pending.expiresAt<=this.now()||pending.actorId!==ctx.actorId||pending.connectionId!==connectionId)throw new Error('OAuth state expired, used or unauthorized');
        authorizedNotBefore=finiteInstant(pending.initiatedAt);
      }
      const existing=await SessionConnection.selectAll().where(p=>p.equals({id:connectionId})).one().exec(this.binding.dataset);
      if(existing?.pendingUnlink===true)throw new Error('Connection unlink pending');
      const boundAccount=existing?.providerAccountId??'';
      // A bound record keeps its account. Only a scrubbed disconnected slot can take a new one.
      if(existing&&(existing.organizationId!==ctx.organizationId||existing.applicationId!==ctx.applicationId||
        existing.environmentId!==ctx.environmentId||existing.branchId!=='main'||
        (boundAccount!==''?boundAccount!==submitted.accountId:!zoomConnectionUnlinked(existing))))throw new Error('Connection account mismatch');
      if(!existing&&!this.generatedId(ctx,'session-connection',connectionId))throw new Error('Connection outside authorized construction namespace');
      const scope=scopeFields(ctx),id=this.id(ctx,'zoom-grant',connectionId),version=randomUUID();
      const encryptedGrant=this.codec.seal(submitted,id+'|'+version);
      await SessionConnection.create(scope).withId(connectionId).exec(this.binding.dataset);
      await ZoomGrantRecord.create(scope).withId(id).exec(this.binding.dataset);
      await ZoomGrantRecord.update({connection:{id:connectionId},version,encryptedGrant,state:'ready'})
        .where(p=>p.equals({id}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const saved=await ZoomGrantRecord.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))
        .and(p.connection.equals({id:connectionId}))).one().exec(this.binding.dataset);
      if(saved?.version!==version||saved.encryptedGrant!==encryptedGrant||saved.state!=='ready')throw new Error('Zoom grant persistence unconfirmed');
      await SessionConnection.update({providerKind:'zoom',providerAccountId:submitted.accountId,credentialReference:id,
        health:'connected',grantedScopes:[...submitted.scopes],grantedApplicationIds:[ctx.applicationId],authorizedBy:ctx.actorId,
        authorizedNotBefore:(authorizedNotBefore??null) as Date})
        .where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
      const published=await this.connection(ctx,connectionId);
      if(finiteInstant(published?.authorizedNotBefore)?.getTime()!==authorizedNotBefore?.getTime())throw new Error('Zoom grant persistence unconfirmed');
      if((await this.read(ctx,connectionId)).version!==version)throw new Error('Zoom grant persistence unconfirmed');
    });
  }
  async read(context:AuthorizedMainContext,connectionId:string):ReturnType<MainGrantRepository['read']>{
    const ctx=await this.admit(context,'read');
    const connection=await this.connection(ctx,connectionId);
    if(!connection)throw new Error('Zoom connection not granted');
    const id=this.id(ctx,'zoom-grant',connectionId);
    const row=connection.credentialReference===id
      ? await ZoomGrantRecord.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))
        .and(p.connection.equals({id:connectionId}))).one().exec(this.binding.dataset)
      : null;
    if(!row||row.id!==id||row.connection?.id!==connectionId){
      if(connection.health==='disconnected')throw new ZoomApiError(409,'grant-disconnected');
      throw new Error('Zoom grant unavailable');
    }
    try{
      const version=identifier(row.version);
      const grant=this.codec.open<ZoomGrant>(row.encryptedGrant,id+'|'+version);
      identifier(grant.accessToken);
      identifier(grant.refreshToken);
      identifier(grant.hostUserId);
      parseInstant(grant.expiresAt);
      if(grant.accountId!==identifier(connection.providerAccountId)||
        !Array.isArray(grant.scopes)||grant.scopes.some(scope=>typeof scope!=='string'||!scope.trim())){
        throw new Error('Invalid Zoom grant binding');
      }
      return {id,version,state:row.state,connectionHealth:connection.health,grant};
    }catch{
      throw new Error('Zoom grant unavailable');
    }
  }
  async replace(context:AuthorizedMainContext,connectionId:string,expectedVersion:string,grant:ZoomGrant):Promise<string>{
    const ctx=await this.admit(context,'write');
    const current=await this.read(ctx,connectionId);if(current.version!==expectedVersion)throw new Error('Zoom grant changed');
    const version=randomUUID();
    // Refresh rotates the sealed grant only. The connection's authorization lower bound stays.
    await ZoomGrantRecord.update({version,encryptedGrant:this.codec.seal(grant,current.id+'|'+version),state:'ready'})
      .where(p=>p.equals({id:current.id}).and(mainScope(p,ctx)).and(p.connection.equals({id:connectionId}))
        .and(p.version.equals(expectedVersion))).exec(this.binding.dataset);
    if((await this.read(ctx,connectionId)).version!==version)throw new Error('Zoom grant persistence unconfirmed');
    return version;
  }
  async state(context:AuthorizedMainContext,connectionId:string,state:'ready'|'uncertain'|'disconnected',expectedVersion?:string):Promise<void>{
    const ctx=await this.admit(context,'write');const current=await this.read(ctx,connectionId);
    if(expectedVersion!==undefined&&current.version!==expectedVersion)throw new Error('Zoom grant changed');
    await ZoomGrantRecord.update({state}).where(p=>p.equals({id:current.id}).and(mainScope(p,ctx))
      .and(p.connection.equals({id:connectionId})).and(p.version.equals(current.version))).exec(this.binding.dataset);
    const saved=await this.read(ctx,connectionId);
    if(saved.version!==current.version||saved.state!==state)throw new Error('Zoom grant state persistence unconfirmed');
  }
  async saveOAuthState(context:AuthorizedMainContext,value:{state:string;connectionId:string;redirectUri:string;verifier:string;expiresAt:Date}):Promise<void>{
    const ctx=await this.admit(context,'write'),id=this.id(ctx,'zoom-oauth-state',identifier(value.state));
    if(!Number.isFinite(value.expiresAt.getTime())||value.expiresAt<=this.now())throw new TypeError('Future OAuth state expiry required');
    identifier(value.connectionId);
    const initiatedAt=finiteInstant(this.now());
    if(!initiatedAt)throw new TypeError('Current authorization time required');
    return this.updateConnection(ctx,value.connectionId,async()=>{
      await ZoomOAuthState.create({...scopeFields(ctx),actorId:ctx.actorId,connectionId:value.connectionId,redirectUri:value.redirectUri,
        encryptedVerifier:this.codec.seal(value.verifier,id),expiresAt:value.expiresAt,used:false,initiatedAt}).withId(id).exec(this.binding.dataset);
      const saved=await ZoomOAuthState.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.actorId.equals(ctx.actorId))).one().exec(this.binding.dataset);
      if(!saved||saved.used||saved.connectionId!==value.connectionId||finiteInstant(saved.initiatedAt)?.getTime()!==initiatedAt.getTime())throw new Error('OAuth state persistence unconfirmed');
    });
  }
  async consumeOAuthState(context:AuthorizedMainContext,state:string){
    const ctx=await this.admit(context,'write'),id=this.id(ctx,'zoom-oauth-state',identifier(state));
    return this.coordinator.run(this.key(ctx,'oauth-state',id),async()=>{
      const row=await ZoomOAuthState.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.actorId.equals(ctx.actorId))).one().exec(this.binding.dataset);
      if(!row||row.used||row.expiresAt<=this.now())throw new Error('OAuth state expired, used or unauthorized');
      await ZoomOAuthState.update({used:true}).where(p=>p.equals({id}).and(mainScope(p,ctx)).and(p.used.equals(false))).exec(this.binding.dataset);
      const consumed=await ZoomOAuthState.selectAll().where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!consumed?.used)throw new Error('OAuth state consumption unconfirmed');
      return {id,connectionId:row.connectionId,redirectUri:row.redirectUri,verifier:this.codec.open<string>(row.encryptedVerifier,id)};
    });
  }
  async disconnect(context:AuthorizedMainContext,connectionId:string,accountId:string,deauthorizedAt?:Date):Promise<void>{
    const ctx=await this.admit(context,'write');
    const grantId=this.id(ctx,'zoom-grant',connectionId);
    const eventAt=finiteInstant(deauthorizedAt);
    return this.coordinator.run(this.key(ctx,'provider-transport',connectionId),()=>this.updateConnection(ctx,connectionId,async()=>{
      const connection=await this.connection(ctx,connectionId);
      // A request that still holds the previous account can arrive after the slot was scrubbed.
      if(zoomConnectionUnlinked(connection))return;
      if(!connection||connection.providerAccountId!==accountId)throw new Error('Zoom deauthorization account mismatch');
      // Disregard only a signed instant strictly before this authorization's persisted lower bound.
      // Missing bound or missing instant, and same-time or later events, still disconnect.
      const authorizedNotBefore=finiteInstant(connection.authorizedNotBefore);
      if(eventAt&&authorizedNotBefore&&eventAt.getTime()<authorizedNotBefore.getTime())return;
      if(connection.health!=='disconnected'||connection.pendingUnlink!==true){
        // The first confirmed write must fence both provider I/O and reminders, including a legacy
        // disconnected row that still carries a provider account id.
        await SessionConnection.update({health:'disconnected',pendingUnlink:true}).where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx))).exec(this.binding.dataset);
        const saved=await this.connection(ctx,connectionId);
        if(saved?.health!=='disconnected'||saved.pendingUnlink!==true||saved.providerAccountId!==accountId)throw new Error('Zoom disconnect persistence unconfirmed');
      }
      // Keep registrant links until notification dependents are confirmed absent. Grant removal stays last.
      // Keep the disconnected connection available for a retry until cleanup finishes.
      await ZoomOAuthState.deleteWhere(p=>mainScope(p,ctx).and(p.connectionId.equals(connectionId))).exec(this.binding.dataset);
      await ZoomGrantRecord.deleteWhere(p=>p.equals({id:grantId}).and(mainScope(p,ctx)).and(p.connection.equals({id:connectionId}))).exec(this.binding.dataset);
      const states=await ZoomOAuthState.selectAll().where(p=>mainScope(p,ctx).and(p.connectionId.equals(connectionId))).exec(this.binding.dataset);
      const grant=await ZoomGrantRecord.selectAll().where(p=>p.equals({id:grantId}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
      if(!Array.isArray(states)||states.length>0||grant)throw new Error('Zoom uninstall cleanup unconfirmed');
      await eraseZoomCommandRecords(this,ctx,connectionId,this.codec);
      await eraseConnectionProviderRegistry(this,ctx,connectionId,accountId);
      await cleanupZoomProjections(ctx,this.binding.dataset,connectionId);
      const held=await this.connection(ctx,connectionId);
      if(!held||held.health!=='disconnected'||held.pendingUnlink!==true||held.providerAccountId!==accountId)throw new Error('Zoom disconnect persistence unconfirmed');
      await SessionConnection.update({providerAccountId:'',credentialReference:'',grantedScopes:[],pendingUnlink:false})
        .where(p=>p.equals({id:connectionId}).and(mainScope(p,ctx)).and(p.pendingUnlink.equals(true)).and(p.providerAccountId.equals(accountId))).exec(this.binding.dataset);
      const cleared=await this.connection(ctx,connectionId);
      const retainedAccess=(held.grantedApplicationIds??[]).join('\0');
      if(!cleared||!zoomConnectionUnlinked(cleared)||cleared.authorizedBy!==held.authorizedBy||cleared.providerKind!==held.providerKind||
        finiteInstant(cleared.authorizedNotBefore)?.getTime()!==finiteInstant(held.authorizedNotBefore)?.getTime()||
        (cleared.grantedApplicationIds??[]).join('\0')!==retainedAccess)throw new Error('Zoom disconnect persistence unconfirmed');
    }));
  }
}
