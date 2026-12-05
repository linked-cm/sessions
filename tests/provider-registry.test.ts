import {createHash} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {Session,SessionAppPolicy,SessionConnection,SessionOccurrence,SessionProviderRegistrant,SessionRegistration,sessionsModelShapes} from '../src/shapes/models.js';
import {MainProviderRegistryStore,type ProviderRegistrantInput,type ProviderRegistrantRef} from '../src/backend/main/registry.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {digest,sessionSchedulePath} from '../src/backend/main/context.js';
import {createExecutionBoundary} from '../src/backend/host/boundary.js';
import {SessionHostAccessError,type SessionHostResource,type VerifiedSessionHostRequest} from '../src/backend/host/types.js';
import {connectionId,ctx,fixture} from './fixtures/main-dsl.js';

const email='synthetic.registry@example.test';
const name='Synthetic Registry Name';
const joinUrl='https://join.example/s/synthetic-registry';
const sessionId='https://test.example/session';
const occurrenceId='https://test.example/occurrence';
const providerRegistrantId='provider-registrant-synthetic';
const otherConnectionId='https://test.example/connection-b';
const keyBytes=new Uint8Array(32).fill(9);

function storeFor(f:ReturnType<typeof fixture>,authorize=vi.fn(async()=>{})){
  const readKey=vi.fn((id:string)=>{
    if(id!=='synthetic')throw new Error('unknown session key');
    return keyBytes;
  });
  const codec=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey});
  const store=new MainProviderRegistryStore(f.binding,codec,f.coordinator,authorize,()=>new Date('2026-11-12T00:00:00Z'));
  return {store,codec,readKey,authorize};
}
function seed(f:ReturnType<typeof fixture>){
  f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
  f.ds.seed(SessionOccurrence,{id:occurrenceId,...ctx,session:{id:sessionId},providerOccurrenceId:'occ-synthetic',startUtc:new Date('2026-12-01T01:00:00Z'),endUtc:new Date('2026-12-01T02:00:00Z'),timezone:'UTC',state:'scheduled',revision:'occ-r'});
  f.ds.seed(SessionConnection,{id:otherConnectionId,...ctx,providerKind:'zoom',providerAccountId:'acct-b',grantedApplicationIds:['app-a'],health:'connected',credentialReference:'sibling-credential'});
  f.ds.seed(SessionAppPolicy,{id:'https://test.example/app-policy',...ctx,connection:{id:connectionId},allowedIdentityRoutes:['account-email'],joinEarlyMinutes:5,requireRecordingConsent:false,publication:'private'});
}
function input(overrides:Partial<ProviderRegistrantInput>={}):ProviderRegistrantInput{
  return {connectionId,providerAccountId:'acct',sessionId,occurrenceId,providerRegistrantId,email,name,joinUrl,...overrides};
}
function ref(saved:{id:string;personId:string;aliasId:string},overrides:Partial<ProviderRegistrantRef>={}):ProviderRegistrantRef{
  return {id:saved.id,personId:saved.personId,aliasId:saved.aliasId,connectionId,sessionId,occurrenceId,providerRegistrantId,...overrides};
}
function defer(){
  let resolve!:()=>void;
  const promise=new Promise<void>(r=>{resolve=r;});
  return {promise,resolve};
}
function hidden(value:unknown){
  const text=typeof value==='string'?value:JSON.stringify(value);
  expect(text).not.toContain(email);expect(text).not.toContain(name);expect(text).not.toContain(joinUrl);expect(text).not.toContain('synthetic-registry');
}
afterEach(()=>{vi.restoreAllMocks();});

describe('provider registrant ciphertext store',()=>{
  it('stores an authorized ciphertext roundtrip and keeps opaque ids independent of contact data',async()=>{
    const f=fixture();seed(f);const {store,readKey}=storeFor(f);
    const before=f.ds.queries.length;
    new MainProviderRegistryStore(f.binding,new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>keyBytes}),f.coordinator,async()=>{});
    expect(f.ds.queries.length).toBe(before);expect(readKey).not.toHaveBeenCalled();
    const saved=await store.seal(ctx,input());
    const row=f.ds.all(SessionProviderRegistrant).find((item:{id:string})=>item.id===saved.id);
    expect(row.encryptedRegistrant).toContain('"v":1');
    hidden(row);hidden(saved);hidden(f.ds.queries);
    const material=JSON.stringify([ctx.organizationId,ctx.applicationId,ctx.environmentId,'main',connectionId,sessionId,occurrenceId,providerRegistrantId]);
    expect(saved.personId).toBe(digest(JSON.stringify(['person',...JSON.parse(material)])));
    expect(saved.aliasId).toBe(digest(JSON.stringify(['alias',...JSON.parse(material)])));
    expect(saved.personId).not.toBe(digest(email));expect(saved.aliasId).not.toBe(createHash('sha256').update(name).digest('hex'));
    expect(await store.open(ctx,ref(saved))).toEqual({email,name,joinUrl});
    const changed=await store.seal(ctx,input({email:'other.synthetic@example.test',name:'Other Synthetic',joinUrl:'https://join.example/s/other'}));
    expect(changed.id).toBe(saved.id);expect(changed.personId).toBe(saved.personId);expect(changed.aliasId).toBe(saved.aliasId);
    expect(changed.revision).not.toBe(saved.revision);expect(changed.dataRevision).not.toBe(saved.dataRevision);
    expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
    expect(f.ds.all(SessionRegistration)).toHaveLength(0);
    expect(f.ds.all(SessionConnection).find((item:{id:string})=>item.id===otherConnectionId).credentialReference).toBe('sibling-credential');
    expect(f.ds.all(SessionAppPolicy)[0].joinEarlyMinutes).toBe(5);
    expect(await store.open(ctx,ref(changed))).toEqual({email:'other.synthetic@example.test',name:'Other Synthetic',joinUrl:'https://join.example/s/other'});
    hidden(f.ds.all(SessionProviderRegistrant));
  });
  it('refuses the wrong principal, tenant, binding, key, AAD and tamper before plaintext',async()=>{
    const f=fixture();seed(f);const authorize=vi.fn(async()=>{});const {store,codec,readKey}=storeFor(f,authorize);
    const saved=await store.seal(ctx,input());
    const open=vi.spyOn(ZoomPrivateCodec.prototype,'open');
    const denied=async(run:()=>Promise<unknown>)=>{
      await expect(run()).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
    };
    await denied(()=>store.seal({...ctx,actorId:'intruder'},input()));
    await denied(()=>store.open({...ctx,organizationId:'org-b'},ref(saved)));
    await denied(()=>store.open({...ctx,actorId:'worker'},ref(saved)));
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({actorId:'worker'}),'updateSettings');
    authorize.mockRejectedValueOnce(new Error('organizer denied'));
    await denied(()=>store.open(ctx,ref(saved)));
    await denied(()=>store.open(ctx,ref(saved,{id:saved.id+'ff'})));
    await denied(()=>store.open(ctx,ref(saved,{personId:'0'.repeat(64)})));
    await denied(()=>store.open(ctx,ref(saved,{aliasId:'1'.repeat(64)})));
    await denied(()=>store.open(ctx,ref(saved,{connectionId:otherConnectionId})));
    await denied(()=>store.open(ctx,ref(saved,{sessionId:'https://test.example/other-session'})));
    await denied(()=>store.open(ctx,ref(saved,{occurrenceId:'https://test.example/other-occurrence'})));
    await denied(()=>store.open(ctx,ref(saved,{providerRegistrantId:'other-person'})));
    await denied(()=>store.seal(ctx,input({providerAccountId:'acct-foreign'})));
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).health='disconnected';
    await denied(()=>store.open(ctx,ref(saved)));
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).health='connected';
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).grantedApplicationIds=['foreign-app'];
    await denied(()=>store.open(ctx,ref(saved)));
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).grantedApplicationIds=['app-a'];
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).providerAccountId='acct-moved';
    await denied(()=>store.open(ctx,ref(saved)));
    f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId).providerAccountId='acct';
    const row=f.ds.all(SessionProviderRegistrant)[0];
    const valid=row.encryptedRegistrant;
    const aad=JSON.stringify(['provider-registrant-private',ctx.organizationId,ctx.applicationId,ctx.environmentId,'main',connectionId,'acct',sessionId,occurrenceId,saved.personId,saved.aliasId,providerRegistrantId,'email-name-join']);
    expect(()=>codec.open(valid,JSON.stringify(['wrong-aad']))).toThrow('Cannot decrypt');
    row.encryptedRegistrant=valid;
    const tampered=JSON.parse(valid);tampered.tag=tampered.tag.slice(0,-2)+'AA';row.encryptedRegistrant=JSON.stringify(tampered);
    await expect(store.open(ctx,ref(saved))).rejects.toThrow('Cannot decrypt');
    row.encryptedRegistrant=valid;
    const unknown=JSON.parse(valid);unknown.key='missing';
    expect(()=>codec.open(JSON.stringify(unknown),aad)).toThrow('Cannot decrypt session private record');
    expect(readKey).toHaveBeenCalledWith('missing');
    expect(()=>readKey('missing')).toThrow('unknown session key');
    row.encryptedRegistrant=valid;
    const wrongKey=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:id=>{if(id!=='synthetic')throw new Error('unknown session key');return new Uint8Array(32).fill(4);}});
    expect(()=>wrongKey.open(valid,aad)).toThrow('Cannot decrypt session private record');
    expect(codec.open(valid,aad)).toEqual({email,name,joinUrl});
    await expect(store.seal(ctx,input({joinUrl:'https://user:secret@join.example/s/synthetic-registry'}))).rejects.toThrow();
    await expect(store.seal(ctx,input({joinUrl:'http://join.example/s/synthetic-registry'}))).rejects.toThrow();
    expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
    expect(String(readKey.mock.results.at(-1)?.value??'')).not.toContain(email);
  });
  it('rejects a queued open or seal when organizer authorization is revoked while the schedule key is held',async()=>{
    const f=fixture();seed(f);
    let organizerAllowed=true;
    const authorize=vi.fn(async()=>{if(!organizerAllowed)throw new Error('organizer refused');});
    const {store,codec,readKey}=storeFor(f,authorize);
    const openSpy=vi.spyOn(codec,'open');
    const sealSpy=vi.spyOn(codec,'seal');
    const saved=await store.seal(ctx,input());
    const ref0=ref(saved);
    const baseline=f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant;
    const writes=()=>f.ds.queries.filter((query:{data?:unknown})=>query.data!==undefined).length;
    const counts=()=>({queries:f.ds.queries.length,writes:writes(),opens:openSpy.mock.calls.length,seals:sealSpy.mock.calls.length,keyUses:readKey.mock.calls.length,auth:authorize.mock.calls.length});
    for(const operation of ['open','seal'] as const){
      const block=defer(),entered=defer();
      const held=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered.resolve();await block.promise;});
      await entered.promise;
      const before=counts();
      const pending=operation==='open'?store.open(ctx,ref0):store.seal(ctx,{...input(),email:'revoked@example.test'});
      await new Promise(r=>setImmediate(r));
      expect(counts()).toEqual(before);
      organizerAllowed=false;
      block.resolve();
      await held;
      await expect(pending).rejects.toThrow(/organizer refused/);
      expect(openSpy.mock.calls.length).toBe(before.opens);
      expect(sealSpy.mock.calls.length).toBe(before.seals);
      expect(readKey.mock.calls.length).toBe(before.keyUses);
      expect(writes()).toBe(before.writes);
      expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
      expect(f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant).toBe(baseline);
      organizerAllowed=true;
      const heldKeys=readKey.mock.calls.length;
      if(operation==='seal'){
        const sealed=await store.seal(ctx,input());
        expect(sealed.id).toBe(saved.id);
        expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
        const current=f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant;
        expect(current).toContain('"v":1');
        expect(current).not.toBe(baseline);
        expect(await store.open(ctx,ref(sealed))).toEqual({email,name,joinUrl});
      }
      expect(await store.open(ctx,ref0)).toEqual({email,name,joinUrl});
      expect(readKey.mock.calls.length).toBeGreaterThan(heldKeys);
    }
    expect(f.ds.all(SessionRegistration)).toHaveLength(0);
    expect(f.ds.all(SessionConnection).find((item:{id:string})=>item.id===otherConnectionId).credentialReference).toBe('sibling-credential');
  });
  it('rejects a disconnect during an owned await or organizer await and a retained final-read revocation before plaintext',async()=>{
    const f=fixture();seed(f);const {store,codec,readKey}=storeFor(f);
    const saved=await store.seal(ctx,input());
    const ref0=ref(saved);
    const baseline=f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant;
    const openSpy=vi.spyOn(codec,'open');
    const sealSpy=vi.spyOn(codec,'seal');
    const writes=()=>f.ds.queries.filter((query:{data?:unknown})=>query.data!==undefined).length;
    const connection=()=>f.ds.all(SessionConnection).find((item:{id:string;health:string;providerAccountId:string;grantedApplicationIds:string[]})=>item.id===connectionId);
    for(const mode of ['owned-await','organizer-await'] as const){
      let changed=false;
      const select=f.ds.selectQuery.bind(f.ds);
      const spy=vi.spyOn(f.ds,'selectQuery').mockImplementation(async query=>{
        const result=await select(query);
        if(mode==='owned-await'&&!changed&&query.toJSON().shape===SessionOccurrence.shape.id){changed=true;connection().health='disconnected';}
        return result;
      });
      const local=new MainProviderRegistryStore(f.binding,codec,f.coordinator,async()=>{
        if(mode==='organizer-await'){await Promise.resolve();changed=true;connection().health='disconnected';}
      },()=>new Date('2026-11-12T00:00:00Z'));
      const before={opens:openSpy.mock.calls.length,seals:sealSpy.mock.calls.length,keyUses:readKey.mock.calls.length,writes:writes()};
      await expect(local.open(ctx,ref0)).rejects.toThrow(/binding refused/);
      await expect(local.seal(ctx,input({email:'revoked@example.test'}))).rejects.toThrow(/binding refused/);
      expect(changed).toBe(true);
      expect(openSpy.mock.calls.length).toBe(before.opens);
      expect(sealSpy.mock.calls.length).toBe(before.seals);
      expect(readKey.mock.calls.length).toBe(before.keyUses);
      expect(writes()).toBe(before.writes);
      expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
      expect(f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant).toBe(baseline);
      spy.mockRestore();
      connection().health='connected';
      expect(await store.open(ctx,ref0)).toEqual({email,name,joinUrl});
    }
    const ds=f.binding.dataset;
    ds.dataRoot=()=>f.binding.dataRoot;
    setShapeGraphs(ds,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://review.example/data/graph/sessions'])));
    let organizerAllowed=true,armed=false;
    const boundary=createExecutionBoundary(f.binding,()=>true,()=>Date.now());
    const retainedKey=vi.fn((id:string)=>{
      boundary.sync();
      if(id!=='synthetic')throw new Error('unknown session key');
      const bytes=keyBytes;
      boundary.sync();
      return bytes;
    });
    const retainedCodec=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:retainedKey});
    const secured=new MainProviderRegistryStore(boundary.binding,retainedCodec,f.coordinator,async()=>{
      armed=true;
      if(!organizerAllowed)throw new Error('organizer refused');
    },()=>new Date('2026-11-12T00:00:00Z'));
    const denial=new SessionHostAccessError();
    const resources:readonly SessionHostResource[]=[{kind:'session',id:sessionId},{kind:'connection',id:connectionId}];
    const authority:VerifiedSessionHostRequest={
      context:ctx,method:'POST',url:'https://review.example/request',bodySha256:'synthetic',
      runtime:{organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main',datasetConnectionId:'private',automationActorId:'worker'},
      runtimeInstanceId:'synthetic',expiresAt:Date.now()+60000,
      authorize:async requested=>{
        const sessionResource=requested.find(resource=>resource.kind==='session');
        const connectionResource=requested.find(resource=>resource.kind==='connection');
        const current=connection();
        const granted=current?.health==='connected'&&current.providerAccountId==='acct'&&current.grantedApplicationIds.includes(ctx.applicationId);
        if(!organizerAllowed||sessionResource?.kind!=='session'||sessionResource.id!==sessionId||connectionResource?.kind!=='connection'||connectionResource.id!==connectionId||!granted)throw denial;
      },
      isCurrent:()=>true,close:()=>{},
    };
    const retained={authority,resources,signal:new AbortController().signal};
    const securedOpen=vi.spyOn(retainedCodec,'open');
    try{
      expect(await boundary.run(ctx,()=>secured.open(ctx,ref0),retained)).toEqual({email,name,joinUrl});
      expect(securedOpen).toHaveBeenCalledTimes(1);
      armed=false;
      const paused=defer(),release=defer();
      const select=f.ds.selectQuery.bind(f.ds);
      const spy=vi.spyOn(f.ds,'selectQuery').mockImplementation(async query=>{
        if(armed&&query.toJSON().shape===SessionConnection.shape.id){paused.resolve();await release.promise;}
        return select(query);
      });
      const opens=securedOpen.mock.calls.length;
      const keyUses=retainedKey.mock.calls.length;
      const written=writes();
      const pending=boundary.run(ctx,()=>secured.open(ctx,ref0),retained);
      await paused.promise;
      organizerAllowed=false;
      release.resolve();
      const refused=await pending.then(()=>undefined,(caught:unknown)=>caught);
      expect(refused).toBeInstanceOf(Error);
      if(!(refused instanceof Error))throw refused;
      expect(refused.message).toContain('Error while executing query:');
      expect(refused.cause).toBe(denial);
      expect(securedOpen.mock.calls.length).toBe(opens);
      expect(retainedKey.mock.calls.length).toBe(keyUses);
      expect(writes()).toBe(written);
      expect(f.ds.all(SessionProviderRegistrant)[0].encryptedRegistrant).toBe(baseline);
      spy.mockRestore();
      organizerAllowed=true;
      expect(await boundary.run(ctx,()=>secured.open(ctx,ref0),retained)).toEqual({email,name,joinUrl});
      expect(securedOpen.mock.calls.length).toBe(opens+1);
    }finally{boundary.release();}
    expect(f.ds.all(SessionRegistration)).toHaveLength(0);
    expect(f.ds.all(SessionConnection).find((item:{id:string})=>item.id===otherConnectionId).credentialReference).toBe('sibling-credential');
  });
});


describe('public registry coherence and confirmed storage results',()=>{
  it('refuses changed account on the same tuple without changing ciphertext, revisions or history, while valid placements work',async()=>{
    const f=fixture();seed(f);const {store,codec}=storeFor(f),saved=await store.seal(ctx,input());
    f.ds.seed(SessionRegistration,{id:'https://test.example/history',...ctx,session:{id:sessionId},personId:saved.personId,state:'approved',revision:'history-r'});
    const row=structuredClone(f.ds.all(SessionProviderRegistrant)[0]),history=structuredClone(f.ds.all(SessionRegistration));
    const writes=()=>f.ds.queries.filter(query=>query.data!==undefined).length;
    const before=writes(),crypt=vi.spyOn(codec,'seal');
    const connection=f.ds.all(SessionConnection).find((item:{id:string})=>item.id===connectionId);connection.providerAccountId='acct-new';
    await expect(store.seal(ctx,input({providerAccountId:'acct-new',email:'new-account@example.test'}))).rejects.toThrow('refused');
    expect(crypt).not.toHaveBeenCalled();expect(writes()).toBe(before);expect(f.ds.all(SessionProviderRegistrant)).toEqual([row]);expect(f.ds.all(SessionRegistration)).toEqual(history);
    connection.providerAccountId='acct';expect(await store.open(ctx,ref(saved))).toEqual({email,name,joinUrl});
    const refreshed=await store.seal(ctx,input());expect(refreshed.id).toBe(saved.id);expect(refreshed.personId).toBe(saved.personId);expect(refreshed.aliasId).toBe(saved.aliasId);
    const current=structuredClone(f.ds.all(SessionProviderRegistrant)[0]),sessionB=sessionId+'-b',occurrenceB=occurrenceId+'-b';
    f.ds.seed(Session,{id:sessionB,...ctx,connection:{id:otherConnectionId},providerSessionId:'meeting-b',title:'Synthetic B',revision:'s-b'});
    f.ds.seed(SessionOccurrence,{id:occurrenceB,...ctx,session:{id:sessionB},providerOccurrenceId:'occ-b',state:'scheduled',revision:'o-b'});
    const separate=await store.seal(ctx,input({connectionId:otherConnectionId,providerAccountId:'acct-b',sessionId:sessionB,occurrenceId:occurrenceB}));
    expect(separate.id).not.toBe(saved.id);expect(separate.personId).not.toBe(saved.personId);expect(f.ds.all(SessionProviderRegistrant).find((item:{id:string})=>item.id===saved.id)).toEqual(current);expect(f.ds.all(SessionRegistration)).toEqual(history);
  });
  it.each(['undefined','false','zero','array','revision','dataRevision','state','ciphertext','recordedAt','present'] as const)('rejects a %s stored result before permission to overwrite',async fault=>{
      const f=fixture();seed(f);const {store,codec}=storeFor(f);await store.seal(ctx,input());
      const row=f.ds.all(SessionProviderRegistrant)[0],select=f.ds.selectQuery.bind(f.ds);
      if(fault==='revision')row.revision=undefined;if(fault==='dataRevision')row.dataRevision=undefined;if(fault==='state')row.state='';if(fault==='ciphertext')row.encryptedRegistrant=undefined;if(fault==='recordedAt')row.recordedAt=new Date(NaN);if(fault==='present')row.present='yes';
      const snapshot=structuredClone(row),before=f.ds.queries.filter(query=>query.data!==undefined).length,crypt=vi.spyOn(codec,'seal');
      f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
        const result=await select(query);if(query.toJSON().shape!==SessionProviderRegistrant.shape.id)return result;
        if(fault==='undefined')return undefined;if(fault==='false')return false;if(fault==='zero')return 0;if(fault==='array')return Object.assign([],result);return result;
      };
      await expect(store.seal(ctx,input({email:'replacement@example.test'}))).rejects.toThrow();
      expect(crypt).not.toHaveBeenCalled();expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(before);expect(f.ds.all(SessionProviderRegistrant)).toEqual([snapshot]);
  });
  it('sanitizes a throwing stored projection before crypto and accepts the restored record',async()=>{
    const f=fixture();seed(f);const {store,codec}=storeFor(f),saved=await store.seal(ctx,input()),select=f.ds.selectQuery.bind(f.ds);let poison=true;
    f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(poison&&query.toJSON().shape===SessionProviderRegistrant.shape.id&&result&&typeof result==='object'&&!Array.isArray(result))Object.defineProperty(result,'providerAccountId',{get(){throw Object.assign(new Error('PRIVATE-PROBE'),{cause:'PRIVATE-PROBE'});}});return result;};
    const before=f.ds.queries.filter(query=>query.data!==undefined).length,crypt=vi.spyOn(codec,'seal');
    for(const run of [()=>store.seal(ctx,input()),()=>store.open(ctx,ref(saved))]){
      const error=await run().then(()=>undefined,(value:unknown)=>value);expect(error).toBeInstanceOf(Error);expect((error as Error).message).toBe('Provider registrant existing storage unavailable');expect(Reflect.get(error as object,'cause')).toBeUndefined();
    }
    expect(crypt).not.toHaveBeenCalled();expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(before);poison=false;expect(await store.open(ctx,ref(saved))).toEqual({email,name,joinUrl});
  });
});


it.each(['stored','clock'] as const)('snapshots the %s Date timestamp before any producer behavior can be reused after a completed write',async source=>{
  for(const poison of [true,false]){
    const f=fixture();seed(f);const {codec}=storeFor(f),calls:number[]=[];
    const tracked=(date:Date)=>{const epoch=date.getTime(),slot=calls.length;calls.push(0);Object.defineProperty(date,'getTime',{value(){const count=(calls[slot]??0)+1;calls[slot]=count;if(poison&&count>1)throw Object.assign(new Error('PRIVATE-DATE-PROBE'),{cause:'PRIVATE-DATE-PROBE'});return epoch;}});return date;};
    const select=f.ds.selectQuery.bind(f.ds);
    if(source==='stored')f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&result&&typeof result==='object'&&!Array.isArray(result)&&result.recordedAt instanceof Date)result.recordedAt=tracked(result.recordedAt);return result;};
    const clock=source==='clock'?tracked(new Date('2026-11-12T00:00:00Z')):new Date('2026-11-12T00:00:00Z');
    const store=new MainProviderRegistryStore(f.binding,codec,f.coordinator,async()=>{},()=>clock);
    const saved=await store.seal(ctx,input());expect(saved.id).toBe(f.ds.all(SessionProviderRegistrant)[0].id);
    expect(f.ds.all(SessionProviderRegistrant)[0].recordedAt).toEqual(new Date('2026-11-12T00:00:00Z'));
    expect(calls.length).toBeGreaterThan(0);expect(calls.every(count=>count<=1)).toBe(true);
    const writes=f.ds.queries.filter(query=>query.shape===SessionProviderRegistrant.shape.id&&query.data!==undefined);expect(writes).toHaveLength(1);expect(writes[0].where).toBeUndefined();
  }
});
