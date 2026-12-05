import {afterEach,describe,expect,it,vi} from 'vitest';
import {Session,SessionAppPolicy,SessionConnection,SessionReminderAudience,SessionReminderPolicy} from '../src/shapes/models.js';
import {MainReminderPolicyStore,ReminderSettingsConflictError,ReminderSettingsUnavailableError,type ReminderPolicyWrite} from '../src/backend/main/reminderPolicies.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
import {connectionId,ctx,fixture} from './fixtures/main-dsl.js';

const sessionId='https://test.example/session';
const siblingSessionId='https://test.example/session-b';
const siblingConnectionId='https://test.example/connection-b';
const policyBody:ReminderPolicyWrite={enabled:true,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'};

function storeFor(f:ReturnType<typeof fixture>,authorize=vi.fn(async()=>{})){
  return {store:new MainReminderPolicyStore(f.binding,f.coordinator,authorize,()=>true),authorize};
}
function seed(f:ReturnType<typeof fixture>){
  f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
  f.ds.seed(Session,{id:siblingSessionId,...ctx,connection:{id:siblingConnectionId},providerSessionId:'meeting-sibling',title:'Sibling call',revision:'session-b'});
  f.ds.seed(SessionConnection,{id:siblingConnectionId,...ctx,providerKind:'zoom',providerAccountId:'acct-b',grantedApplicationIds:['app-a'],health:'connected'});
  f.ds.seed(SessionAppPolicy,{id:'https://test.example/app-policy',...ctx,connection:{id:connectionId},allowedIdentityRoutes:['account-email'],joinEarlyMinutes:5,requireRecordingConsent:false,publication:'private'});
}
function policy(overrides:Partial<ReminderPolicyWrite>={}):ReminderPolicyWrite{return {...policyBody,...overrides};}
function invalid(overrides:Record<string,unknown>):ReminderPolicyWrite{return Object.assign({...policyBody},overrides);}
function writes(f:ReturnType<typeof fixture>){return f.ds.queries.filter((query:{data?:unknown})=>query.data!==undefined).length;}
function defer(){let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};}
afterEach(()=>{vi.restoreAllMocks();});

describe('reminder settings writer',()=>{
  it('creates one policy revision, persists staleData, and conflicts a paired null create without a second row',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const before=f.ds.queries.length;
    new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>true);
    expect(f.ds.queries.length).toBe(before);
    const settled=await Promise.allSettled([
      store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()}),
      store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy({staleData:'suppress'})}),
    ]);
    const ok=settled.filter(item=>item.status==='fulfilled');
    const denied=settled.filter(item=>item.status==='rejected');
    expect(ok).toHaveLength(1);expect(denied).toHaveLength(1);
    expect((denied[0] as PromiseRejectedResult).reason).toBeInstanceOf(ReminderSettingsConflictError);
    expect((denied[0] as PromiseRejectedResult).reason.code).toBe('conflict');
    expect(String((denied[0] as PromiseRejectedResult).reason)).not.toContain(connectionId);
    const rows=f.ds.all(SessionReminderPolicy);
    expect(rows).toHaveLength(1);
    expect(rows[0].revision).toBe((ok[0] as PromiseFulfilledResult<{revision:string}>).value.revision);
    expect(['last-known','suppress']).toContain(rows[0].staleData);
    expect(rows[0].connection.id).toBe(connectionId);
    expect(rows[0].reminderTemplateKey).toBe('session.reminder');
    expect(rows[0].changeTemplateVersion).toBe('1');
    expect(rows[0].offsetsMinutes).toEqual([30,5]);
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:rows[0].revision,policy:policy({staleData:'suppress',enabled:false,notifyChanges:false})});
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(saved.revision);
    expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('suppress');
    expect(f.ds.all(SessionReminderPolicy)[0].enabled).toBe(false);
    expect(f.ds.all(SessionAppPolicy)[0].joinEarlyMinutes).toBe(5);
  });
  it('refuses a stale policy revision with no write and keeps an explicit disabled audience row',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const created=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const count=writes(f);
    await expect(store.setConnection(ctx,{connectionId,expectedRevision:'stale-revision',policy:policy({staleData:'suppress'})})).rejects.toBeInstanceOf(ReminderSettingsConflictError);
    expect(writes(f)).toBe(count);
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(created.revision);
    expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('last-known');
    const audience=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:false});
    const row=f.ds.all(SessionReminderAudience)[0];
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
    expect(row.revision).toBe(audience.revision);
    expect(row.enabled).toBe(false);
    expect(row.audienceSource).toBe('provider-registry');
    expect(row.health).toBeUndefined();
    expect(row.lastCompleteAt).toBeUndefined();
    const complete=new Date('2026-11-01T00:00:00Z');
    row.health='degraded';row.lastCompleteAt=complete;
    const updated=await store.setProviderAudience(ctx,{sessionId,expectedRevision:audience.revision,enabled:false});
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
    expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(updated.revision);
    expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(false);
    expect(f.ds.all(SessionReminderAudience)[0].health).toBe('degraded');
    expect(f.ds.all(SessionReminderAudience)[0].lastCompleteAt).toEqual(complete);
    expect(f.ds.all(SessionReminderAudience)[0].audienceSource).toBe('provider-registry');
    expect(f.ds.all(SessionAppPolicy)[0].publication).toBe('private');
    expect(f.ds.all(Session).find((item:{id:string})=>item.id===siblingSessionId).title).toBe('Sibling call');
  });
  it('refuses invalid policy fields, posted revision, scopes, and the wrong tenant, session, actor, or grant',async()=>{
    const f=fixture();seed(f);const authorize=vi.fn(async()=>{});const {store}=storeFor(f,authorize);
    const bad=async(run:()=>Promise<unknown>)=>{
      const count=writes(f);
      await expect(run()).rejects.toThrow();
      expect(writes(f)).toBe(count);
    };
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({lateGraceMinutes:-1})}));
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({revision:'posted'})}));
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({scopes:['series']})}));
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({enabled:'yes'})}));
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({notifyChanges:1})}));
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:invalid({reminderTemplate:{key:'session.reminder',version:'1',body:'hello'}})}));
    await bad(()=>store.setProviderAudience(ctx,Object.assign({sessionId,expectedRevision:null,enabled:true},{enabled:'false'})));
    await bad(()=>store.setConnection({...ctx,organizationId:'org-b'},{connectionId,expectedRevision:null,policy:policy()}));
    await bad(()=>store.setProviderAudience(ctx,{sessionId:'https://test.example/missing',expectedRevision:null,enabled:true}));
    await bad(()=>store.setConnection({...ctx,actorId:'intruder'},{connectionId,expectedRevision:null,policy:policy()}));
    await bad(()=>store.setProviderAudience({...ctx,actorId:'worker'},{sessionId,expectedRevision:null,enabled:true}));
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({actorId:'worker'}),'setProviderAudience');
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).grantedApplicationIds=['foreign-app'];
    await bad(()=>store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()}));
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).grantedApplicationIds=['app-a'];
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    expect(saved.revision).toBe(f.ds.all(SessionReminderPolicy)[0].revision);
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(0);
  });
  it('refuses a queued organizer revoke and a disconnect observed after the organizer await, then accepts a valid neighbor',async()=>{
    const f=fixture();seed(f);
    let organizerAllowed=true;
    const authorize=vi.fn(async()=>{if(!organizerAllowed)throw new Error('organizer refused');});
    const {store}=storeFor(f,authorize);
    const block=defer(),entered=defer();
    const held=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await block.promise;});
    await entered.promise;
    const pending=store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    await new Promise(resolve=>setImmediate(resolve));
    expect(writes(f)).toBe(0);
    organizerAllowed=false;
    block.resolve();
    await held;
    await expect(pending).rejects.toThrow(/organizer refused/);
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(0);
    organizerAllowed=true;
    authorize.mockImplementation(async()=>{f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).health='disconnected';});
    await expect(store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()})).rejects.toThrow(/refused/);
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(0);
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).health='connected';
    authorize.mockImplementation(async()=>{});
    const neighbor=await store.setProviderAudience(ctx,{sessionId:siblingSessionId,expectedRevision:null,enabled:true});
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
    expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(neighbor.revision);
    expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(true);
    expect(f.ds.all(SessionReminderAudience)[0].health).toBeUndefined();
    expect(f.ds.all(SessionReminderAudience)[0].session.id).toBe(siblingSessionId);
    const restored=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy({staleData:'suppress'})});
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(restored.revision);
    expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('suppress');
    expect(f.ds.all(SessionAppPolicy)[0].joinEarlyMinutes).toBe(5);
  });
  it('persists one semantic offset and channel set for unique, duplicate, and reordered input when policy readback drops duplicates and reorders',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const select=f.ds.selectQuery.bind(f.ds);
    const update=f.ds.updateQuery.bind(f.ds);
    let fault:'none'|'member'|'scalar'|'revision'='none';
    let readbackFault=false;
    f.ds.updateQuery=async(query:any)=>{
      const result=await update(query);
      readbackFault=true;
      return result;
    };
    f.ds.selectQuery=async(query:any)=>{
      const result=await select(query);
      if(!result||Array.isArray(result)||!Array.isArray(result.offsetsMinutes)||!Array.isArray(result.channels))return result;
      result.offsetsMinutes=[...new Set(result.offsetsMinutes)].reverse();
      result.channels=[...new Set(result.channels)].reverse();
      if(readbackFault){
        if(fault==='member')result.offsetsMinutes=[999];
        if(fault==='scalar')result.enabled=!result.enabled;
        if(fault==='revision')result.revision='readback-mismatch';
        readbackFault=false;
      }
      return result;
    };
    const offsets=[10,20,10];
    const channels=['sms','email','sms'];
    const submitted=policy({offsetsMinutes:offsets,channels});
    const block=defer(),entered=defer();
    const held=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await block.promise;});
    await entered.promise;
    const pending=store.setConnection(ctx,{connectionId,expectedRevision:null,policy:submitted});
    await new Promise(resolve=>setImmediate(resolve));
    offsets.push(1);channels[0]='push';submitted.lateGraceMinutes=9;submitted.offsetsMinutes=[1];submitted.channels=['push'];
    block.resolve();await held;
    const duplicate=await pending;
    const duplicateRow=f.ds.all(SessionReminderPolicy)[0];
    expect(duplicate.revision).toBe(duplicateRow.revision);
    expect(offsets).toContain(1);
    expect(duplicateRow.offsetsMinutes).toEqual([10,20]);
    expect(duplicateRow.channels).toEqual(['sms','email']);
    expect(duplicateRow.lateGraceMinutes).toBe(2);
    const duplicateOffsets=[...duplicateRow.offsetsMinutes],duplicateChannels=[...duplicateRow.channels];
    const reordered=await store.setConnection(ctx,{connectionId,expectedRevision:duplicate.revision,policy:policy({offsetsMinutes:[20,10],channels:['email','sms']})});
    const reorderedRow=f.ds.all(SessionReminderPolicy)[0];
    expect(reordered.revision).toBe(reorderedRow.revision);
    expect(reorderedRow.offsetsMinutes).toEqual([20,10]);
    expect(reorderedRow.channels).toEqual(['email','sms']);
    expect(new Set(reorderedRow.offsetsMinutes)).toEqual(new Set(duplicateOffsets));
    expect(new Set(reorderedRow.channels)).toEqual(new Set(duplicateChannels));
    const reorderedChannels=[...reorderedRow.channels];
    const unique=await store.setConnection(ctx,{connectionId,expectedRevision:reordered.revision,policy:policy({offsetsMinutes:[10,20],channels:['email','sms']})});
    const uniqueRow=f.ds.all(SessionReminderPolicy)[0];
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(unique.revision).toBe(uniqueRow.revision);
    expect(uniqueRow.offsetsMinutes).toEqual([10,20]);
    expect(uniqueRow.channels).toEqual(['email','sms']);
    expect(new Set(uniqueRow.offsetsMinutes)).toEqual(new Set([10,20]));
    expect(new Set(uniqueRow.channels)).toEqual(new Set(reorderedChannels));
    let revision=unique.revision;
    for(const mode of ['member','scalar','revision'] as const){
      fault=mode;
      readbackFault=false;
      await expect(store.setConnection(ctx,{connectionId,expectedRevision:revision,policy:policy({offsetsMinutes:[10,20],channels:['email','sms']})})).rejects.toThrow(/persistence unconfirmed/);
      fault='none';
      readbackFault=false;
      revision=f.ds.all(SessionReminderPolicy)[0].revision;
    }
    const restored=await store.setConnection(ctx,{connectionId,expectedRevision:revision,policy:policy({offsetsMinutes:[10,20],channels:['email']})});
    expect(restored.revision).toBe(f.ds.all(SessionReminderPolicy)[0].revision);
    expect(f.ds.all(SessionReminderPolicy)[0].offsetsMinutes).toEqual([10,20]);
    expect(f.ds.all(SessionReminderPolicy)[0].channels).toEqual(['email']);
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(f.ds.all(SessionAppPolicy)[0].joinEarlyMinutes).toBe(5);
  });
});

describe('reminder settings reader',()=>{
  function settingsReads(f:ReturnType<typeof fixture>){return f.ds.queries.filter(query=>query.shape===SessionReminderPolicy.shape.id||query.shape===SessionReminderAudience.shape.id).length;}
  async function freshUnavailable(run:()=>Promise<unknown>){
    const left=await run().then(()=>undefined,(error:unknown)=>error);
    const right=await run().then(()=>undefined,(error:unknown)=>error);
    expect(left).toBeInstanceOf(ReminderSettingsUnavailableError);
    expect(right).toBeInstanceOf(ReminderSettingsUnavailableError);
    expect(left).not.toBe(right);
    expect((left as ReminderSettingsUnavailableError).code).toBe('unavailable');
    expect((left as ReminderSettingsUnavailableError).message).toBe('Reminder settings unavailable');
    expect((left as {cause?:unknown}).cause).toBeUndefined();
    expect(String(left)).not.toContain('PRIVATE-SYNTHETIC');
  }
  it('returns exact null when the owned policy and audience are absent, then gets the full disabled value without aliasing the graph',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    expect(writes(f)).toBe(0);
    const absentPolicy=await store.getConnection(ctx,{connectionId});
    const absentAudience=await store.getProviderAudience(ctx,{sessionId});
    expect(absentPolicy).toEqual({policy:null});
    expect(absentAudience).toEqual({audience:null});
    expect(absentPolicy.policy).toBeNull();
    expect(absentAudience.audience).toBeNull();
    expect(writes(f)).toBe(0);
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const read=await store.getConnection(ctx,{connectionId});
    expect(read).toEqual({policy:{revision:saved.revision,enabled:true,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'}});
    Reflect.set(read.policy!.offsetsMinutes,read.policy!.offsetsMinutes.length,99);
    Reflect.set(read.policy!.channels,read.policy!.channels.length,'sms');
    read.policy!.reminderTemplate.key='mutated';
    read.policy!.changeTemplate.version='9';
    const row=f.ds.all(SessionReminderPolicy)[0];
    expect(row.offsetsMinutes).toEqual([30,5]);
    expect(row.channels).toEqual(['email']);
    expect(row.reminderTemplateKey).toBe('session.reminder');
    expect(row.changeTemplateVersion).toBe('1');
    const reread=await store.getConnection(ctx,{connectionId});
    expect(reread.policy!.offsetsMinutes).toEqual([30,5]);
    expect(reread.policy!.channels).toEqual(['email']);
    expect(reread.policy!.reminderTemplate).toEqual({key:'session.reminder',version:'1'});
    expect(reread.policy!.changeTemplate).toEqual({key:'session.changed',version:'1'});
    const disabled=await store.setConnection(ctx,{connectionId,expectedRevision:reread.policy!.revision,policy:policy({enabled:false,notifyChanges:false})});
    expect(await store.getConnection(ctx,{connectionId})).toEqual({policy:{revision:disabled.revision,enabled:false,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:false,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'}});
    const audience=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:false});
    expect(await store.getProviderAudience(ctx,{sessionId})).toEqual({audience:{source:'provider-registry',enabled:false,revision:audience.revision}});
    const enabled=await store.setProviderAudience(ctx,{sessionId,expectedRevision:audience.revision,enabled:true});
    expect(await store.getProviderAudience(ctx,{sessionId})).toEqual({audience:{source:'provider-registry',enabled:true,revision:enabled.revision}});
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
    expect(f.ds.all(SessionAppPolicy)[0].joinEarlyMinutes).toBe(5);
  });
  it('rejects malformed owned rows with a fresh unavailable error and refuses a disconnected, ungranted, or missing resource first',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const audience=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});
    const neighbor=await store.setProviderAudience(ctx,{sessionId:siblingSessionId,expectedRevision:null,enabled:false});
    const row=f.ds.all(SessionReminderPolicy)[0];
    const audienceRow=f.ds.all(SessionReminderAudience).find((item:{session:{id:string}})=>item.session.id===sessionId);
    const policySnapshot=structuredClone(row);
    const audienceSnapshot=structuredClone(audienceRow);
    const count=writes(f);
    for(const mutate of [
      ()=>{row.revision='';},
      ()=>{row.enabled='yes';},
      ()=>{row.offsetsMinutes=[-1];},
      ()=>{row.channels=[''];},
      ()=>{row.staleData='stale';},
      ()=>{row.reminderTemplateKey='';},
      ()=>{row.connection={id:siblingConnectionId};},
      ()=>{audienceRow.revision='';},
      ()=>{audienceRow.enabled='yes';},
      ()=>{audienceRow.audienceSource='other';},
      ()=>{audienceRow.session={id:siblingSessionId};},
    ]){
      mutate();
      const run=row.revision===''||row.enabled!==true||row.staleData!=='last-known'||row.reminderTemplateKey!=='session.reminder'||row.connection.id!==connectionId||!Array.isArray(row.offsetsMinutes)||row.offsetsMinutes.some((item:unknown)=>typeof item!=='number'||item<0)||row.channels.some((item:unknown)=>typeof item!=='string'||!item.trim())
        ?()=>store.getConnection(ctx,{connectionId})
        :()=>store.getProviderAudience(ctx,{sessionId});
      await freshUnavailable(run);
      Object.assign(row,policySnapshot);
      Object.assign(audienceRow,audienceSnapshot);
    }
    expect(writes(f)).toBe(count);
    row.revision='';
    const connection=f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId);
    connection.health='disconnected';
    await expect(store.getConnection(ctx,{connectionId})).rejects.toThrow('Reminder settings refused');
    connection.health='connected';
    connection.grantedApplicationIds=['foreign-app'];
    await expect(store.getConnection(ctx,{connectionId})).rejects.toThrow('Reminder settings refused');
    connection.grantedApplicationIds=['app-a'];
    const connections=f.ds.all(SessionConnection);
    const index=connections.findIndex((item:{id:string})=>item.id===connectionId);
    const [removed]=connections.splice(index,1);
    await expect(store.getConnection(ctx,{connectionId})).rejects.toThrow('Reminder settings refused');
    connections.push(removed);
    audienceRow.audienceSource='other';
    const session=f.ds.all(Session).find((item:{id:string})=>item.id===sessionId);
    const link=session.connection;
    session.connection=undefined;
    await expect(store.getProviderAudience(ctx,{sessionId})).rejects.toThrow('Reminder settings refused');
    session.connection=link;
    Object.assign(row,policySnapshot);
    Object.assign(audienceRow,audienceSnapshot);
    expect(writes(f)).toBe(count);
    expect(await store.getConnection(ctx,{connectionId})).toEqual({policy:{revision:saved.revision,enabled:true,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'}});
    expect(await store.getProviderAudience(ctx,{sessionId:siblingSessionId})).toEqual({audience:{source:'provider-registry',enabled:false,revision:neighbor.revision}});
    expect((await store.getProviderAudience(ctx,{sessionId})).audience!.revision).toBe(audience.revision);
    expect(writes(f)).toBe(count);
  });
  it('returns an organizer denial before a settings query for an absent, present, or malformed row, admitting read',async()=>{
    const f=fixture();seed(f);
    let organizerAllowed=false;
    const authorize=vi.fn(async()=>{if(!organizerAllowed)throw new Error('organizer refused');});
    const ops:string[]=[];
    f.binding.authorize=async(context:{actorId:string},operation:string)=>{ops.push(operation);if(!['human','worker'].includes(context.actorId))throw Error('principal denied');};
    const {store}=storeFor(f,authorize);
    const denied=async(run:()=>Promise<unknown>)=>{
      const before=settingsReads(f),admitted=ops.length,count=writes(f);
      await expect(run()).rejects.toThrow(/organizer refused/);
      expect(settingsReads(f)).toBe(before);
      expect(ops.slice(admitted)).toEqual(['read']);
      expect(writes(f)).toBe(count);
    };
    await denied(()=>store.getConnection(ctx,{connectionId}));
    await denied(()=>store.getProviderAudience(ctx,{sessionId}));
    organizerAllowed=true;
    expect(await store.getConnection(ctx,{connectionId})).toEqual({policy:null});
    expect(await store.getProviderAudience(ctx,{sessionId})).toEqual({audience:null});
    expect(ops.at(-1)).toBe('read');
    expect(ops).not.toContain('write');
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    organizerAllowed=false;
    await denied(()=>store.getConnection(ctx,{connectionId}));
    f.ds.all(SessionReminderPolicy)[0].revision='';
    await denied(()=>store.getConnection(ctx,{connectionId}));
    f.ds.all(SessionReminderPolicy)[0].revision=saved.revision;
    organizerAllowed=true;
    expect((await store.getConnection(ctx,{connectionId})).policy!.revision).toBe(saved.revision);
    expect(ops.at(-1)).toBe('read');
    expect(f.ds.all(SessionAppPolicy)[0].publication).toBe('private');
  });
  it('observes an organizer revoke on a queued read, ignores a mutated target, and refuses when management drops after the connection read',async()=>{
    const f=fixture();seed(f);
    let organizerAllowed=true,enabled=true;
    const authorize=vi.fn(async()=>{if(!organizerAllowed)throw new Error('organizer refused');});
    const store=new MainReminderPolicyStore(f.binding,f.coordinator,authorize,()=>enabled);
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const neighbor=await store.setProviderAudience(ctx,{sessionId:siblingSessionId,expectedRevision:null,enabled:true});
    const count=writes(f);
    const block=defer(),entered=defer();
    const held=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await block.promise;});
    await entered.promise;
    const context={...ctx},input={connectionId};
    const pending=store.getConnection(context,input);
    await new Promise(resolve=>setImmediate(resolve));
    context.organizationId='org-b';
    context.actorId='intruder';
    input.connectionId=siblingConnectionId;
    organizerAllowed=false;
    block.resolve();
    await held;
    await expect(pending).rejects.toThrow(/organizer refused/);
    expect(writes(f)).toBe(count);
    organizerAllowed=true;
    expect(await store.getProviderAudience(ctx,{sessionId:siblingSessionId})).toEqual({audience:{source:'provider-registry',enabled:true,revision:neighbor.revision}});
    const select=f.ds.selectQuery.bind(f.ds);
    const pause=defer(),sawConnection=defer();
    let trap=true;
    f.ds.selectQuery=async(query:any)=>{
      const result=await select(query);
      if(trap&&query.toJSON().shape===SessionConnection.shape.id){trap=false;sawConnection.resolve();await pause.promise;}
      return result;
    };
    const reading=store.getConnection(ctx,{connectionId});
    await sawConnection.promise;
    enabled=false;
    pause.resolve();
    await expect(reading).rejects.toThrow('Session management is disabled');
    expect(writes(f)).toBe(count);
    enabled=true;
    f.ds.selectQuery=select;
    expect(await store.getConnection(ctx,{connectionId})).toEqual({policy:{revision:saved.revision,enabled:true,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'}});
    expect(writes(f)).toBe(count);
    expect(f.ds.all(Session).find((item:{id:string})=>item.id===siblingSessionId).title).toBe('Sibling call');
  });
  it('treats undefined, false, and zero settings selects as unavailable and keeps a real null or stored row',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const select=f.ds.selectQuery.bind(f.ds);
    let replacement:'row'|undefined|false|0='row';
    const seen=new Set<string>();
    f.ds.selectQuery=async(query:any)=>{
      const shape=query.toJSON().shape;
      const result=await select(query);
      if(shape!==SessionReminderPolicy.shape.id&&shape!==SessionReminderAudience.shape.id)return result;
      seen.add(shape);
      return replacement==='row'?result:replacement;
    };
    expect(await store.getConnection(ctx,{connectionId})).toEqual({policy:null});
    expect((await store.getConnection(ctx,{connectionId})).policy).toBeNull();
    expect(await store.getProviderAudience(ctx,{sessionId})).toEqual({audience:null});
    expect((await store.getProviderAudience(ctx,{sessionId})).audience).toBeNull();
    expect(writes(f)).toBe(0);
    for(const value of [undefined,false,0] as const){
      replacement=value;
      await freshUnavailable(()=>store.getConnection(ctx,{connectionId}));
      await freshUnavailable(()=>store.getProviderAudience(ctx,{sessionId}));
    }
    expect(writes(f)).toBe(0);
    expect(seen).toEqual(new Set([SessionReminderPolicy.shape.id,SessionReminderAudience.shape.id]));
    replacement='row';
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const audience=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:false});
    const count=writes(f);
    expect((await store.getConnection(ctx,{connectionId})).policy!.revision).toBe(saved.revision);
    expect(await store.getProviderAudience(ctx,{sessionId})).toEqual({audience:{source:'provider-registry',enabled:false,revision:audience.revision}});
    expect(writes(f)).toBe(count);
  });
  it('wraps a throwing stored revision or audience source getter in a fresh constant unavailable error',async()=>{
    const f=fixture();seed(f);const {store}=storeFor(f);
    const saved=await store.setConnection(ctx,{connectionId,expectedRevision:null,policy:policy()});
    const audience=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});
    const select=f.ds.selectQuery.bind(f.ds);
    let fault=true;
    const poisoned=()=>{
      const error=new ReminderSettingsUnavailableError();
      Object.defineProperty(error,'message',{value:'PRIVATE-SYNTHETIC'});
      Object.defineProperty(error,'cause',{value:new Error('PRIVATE-SYNTHETIC')});
      return error;
    };
    f.ds.selectQuery=async(query:any)=>{
      const shape=query.toJSON().shape;
      const result=await select(query);
      if(!fault||!result||typeof result!=='object'||Array.isArray(result))return result;
      if(shape===SessionReminderPolicy.shape.id)Object.defineProperty(result,'revision',{enumerable:true,configurable:true,get(){throw poisoned();}});
      if(shape===SessionReminderAudience.shape.id)Object.defineProperty(result,'audienceSource',{enumerable:true,configurable:true,get(){throw poisoned();}});
      return result;
    };
    const count=writes(f);
    const settled=await Promise.allSettled([store.getConnection(ctx,{connectionId}),store.getProviderAudience(ctx,{sessionId})]);
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');
    const reasons=settled.map(item=>(item as PromiseRejectedResult).reason);
    expect(reasons[0]).toBeInstanceOf(ReminderSettingsUnavailableError);
    expect(reasons[1]).toBeInstanceOf(ReminderSettingsUnavailableError);
    expect(reasons[0]).not.toBe(reasons[1]);
    for(const reason of reasons){
      expect(reason.code).toBe('unavailable');
      expect(reason.message).toBe('Reminder settings unavailable');
      expect(reason.cause).toBeUndefined();
      expect(String(reason)).not.toContain('PRIVATE-SYNTHETIC');
    }
    expect(writes(f)).toBe(count);
    fault=false;
    expect((await store.getConnection(ctx,{connectionId})).policy!.revision).toBe(saved.revision);
    expect((await store.getProviderAudience(ctx,{sessionId})).audience).toEqual({source:'provider-registry',enabled:true,revision:audience.revision});
    expect(writes(f)).toBe(count);
  });
});


describe('native optional audience readback',()=>{
 function nativeAudience(f:ReturnType<typeof fixture>,absence:null|undefined){
  const select=f.ds.selectQuery.bind(f.ds);
  f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
   const result=await select(query);
   const project=(row:unknown)=>{if(!row||typeof row!=='object'||Array.isArray(row))return row;const copy={...row};for(const key of ['health','lastCompleteAt','coverageRevision'])if(Reflect.get(row,key)===undefined)Object.defineProperty(copy,key,{value:absence,enumerable:true});return copy;};
   return query.toJSON().shape===SessionReminderAudience.shape.id?(Array.isArray(result)?result.map(project):project(result)):result;
  };
 }
 it.each([null,undefined])('creates and updates a fresh audience with native %s absence',async absence=>{
  const f=fixture();nativeAudience(f,absence);seed(f);const {store}=storeFor(f);
  const first=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});
  expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
  expect(await store.getProviderAudience(ctx,{sessionId})).toMatchObject({audience:{revision:first.revision,enabled:true}});
  const second=await store.setProviderAudience(ctx,{sessionId,expectedRevision:first.revision,enabled:false});
  expect(second.revision).not.toBe(first.revision);expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
  expect(await store.getProviderAudience(ctx,{sessionId})).toMatchObject({audience:{revision:second.revision,enabled:false}});
  await expect(store.setProviderAudience(ctx,{sessionId,expectedRevision:first.revision,enabled:true})).rejects.toBeInstanceOf(ReminderSettingsConflictError);
 });
 it.each(['health-drift','health-malformed','date-drift','date-malformed','date-null','required-null','valid'] as const)('preserves metadata/date/required confirmation (%s)',async fault=>{
  const f=fixture();nativeAudience(f,null);seed(f);const {store}=storeFor(f);
  const first=await store.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled:true});
  const row=f.ds.all(SessionReminderAudience)[0];row.health='synced';row.lastCompleteAt=new Date('2026-12-01T00:00:00Z');
  const original=structuredClone(row),select=f.ds.selectQuery.bind(f.ds);let changed=false;
  f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
   const value=await select(query);
   if(query.toJSON().shape===SessionReminderAudience.shape.id&&value&&!Array.isArray(value)&&value.revision!==first.revision){
    changed=true;
    if(fault==='health-drift')value.health='stale';if(fault==='health-malformed')value.health=0;
    if(fault==='date-drift')value.lastCompleteAt=new Date('2026-12-01T01:00:00Z');if(fault==='date-malformed')value.lastCompleteAt=new Date(NaN);if(fault==='date-null')value.lastCompleteAt=null;
    if(fault==='required-null')value.enabled=null;
   }
   return value;
  };
  const result=store.setProviderAudience(ctx,{sessionId,expectedRevision:first.revision,enabled:false});
  if(fault==='valid')await expect(result).resolves.toHaveProperty('revision');else await expect(result).rejects.toThrow('Reminder settings persistence unconfirmed');
  expect(changed).toBe(true);expect(f.ds.all(SessionReminderAudience)[0].health).toBe(original.health);expect(f.ds.all(SessionReminderAudience)[0].lastCompleteAt).toEqual(original.lastCompleteAt);
 });
});
