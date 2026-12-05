import {describe,it,expect,vi} from 'vitest';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {Session,SessionConnection,SessionOccurrence,SessionProviderRegistrant,sessionsModelShapes} from '../src/shapes/models.js';
import {createProviderRegistrySessionPort,MainProviderRegistryStore} from '../src/backend/main/registry.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
import {createExecutionBoundary} from '../src/backend/host/boundary.js';
import {connectionId,ctx,fixture} from './fixtures/main-dsl.js';
const sessionId='https://test.example/observed-session',occurrenceId='https://test.example/observed-occurrence',email='private.observation@example.test',joinUrl='https://join.example/observed';
function setup(){
 const f=fixture();f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting-observed',title:'Synthetic',revision:'r',providerRegistrationMode:'zoom:recurring:2:v1'});
 f.ds.seed(SessionOccurrence,{id:occurrenceId,...ctx,session:{id:sessionId},providerOccurrenceId:'occ-observed',state:'scheduled',revision:'r'});
 const codec=new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32).fill(7)});let tick=0,allowed=true;
 const reauthorize=vi.fn(async()=>{if(!allowed)throw new Error('Denied');});
 const port=createProviderRegistrySessionPort({binding:f.binding,codec,coordinator:f.coordinator,context:ctx,sessionId,reauthorize,now:()=>new Date(1794441600000+(tick++))});
 const observed=(id='registrant',state:'approved'|'pending'|'rejected'|'cancelled'|'waitlisted'='approved',overrides:Partial<{email:string;joinUrl:string}>={})=>({providerAccountId:'acct',occurrenceId,registrants:[{ref:{connectionId,providerSessionId:'meeting-observed',providerOccurrenceId:'occ-observed',providerRegistrantId:id},email,state,joinUrl,...overrides}]});
 return {f,codec,port,observed,reauthorize,deny:()=>{allowed=false;}};
}
describe('private provider observation projection',()=>{
 it('creates coherent ciphertext once and keeps unchanged payload/domain revisions stable',async()=>{
  const {f,port,observed}=setup();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);
  const [one]=await port.observe(observed());expect(one).toMatchObject({state:'approved',present:true,usable:true});
  const first=structuredClone(f.ds.all(SessionProviderRegistrant)[0]);const [same]=await port.observe(observed());const row=f.ds.all(SessionProviderRegistrant)[0];
  expect(same).toMatchObject({id:one!.id,personId:one!.personId,aliasId:one!.aliasId,revision:one!.revision,dataRevision:one!.dataRevision});expect(row.encryptedRegistrant).toBe(first.encryptedRegistrant);
  const [changed]=await port.observe(observed('registrant','approved',{email:'other.private@example.test'}));expect(changed!.revision).toBe(one!.revision);expect(changed!.dataRevision).not.toBe(one!.dataRevision);
  const [state]=await port.observe(observed('registrant','pending',{email:'other.private@example.test'}));expect(state!.revision).not.toBe(changed!.revision);expect(state!.dataRevision).toBe(changed!.dataRevision);expect(state!.usable).toBe(false);
  expect(JSON.stringify(await port.list())).not.toContain(email);expect(JSON.stringify(await port.list())).not.toContain(joinUrl);expect(JSON.stringify(f.ds.all(SessionProviderRegistrant))).not.toContain(email);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
 });
 it('preserves an existing optional name and stable public row IDs without touching history',async()=>{
  const {f,port,codec,observed}=setup();const manual=new MainProviderRegistryStore(f.binding,codec,f.coordinator,async()=>{},()=>new Date('2026-11-12T00:00:00Z'));
  const saved=await manual.seal(ctx,{connectionId,providerAccountId:'acct',sessionId,occurrenceId,providerRegistrantId:'registrant',email,name:'Saved Name',joinUrl});
  const [row]=await port.observe(observed());expect(row!.id).toBe(saved.id);expect(row!.personId).toBe(saved.personId);expect(row!.aliasId).toBe(saved.aliasId);
  expect(await manual.open(ctx,{...saved,connectionId,sessionId,occurrenceId,providerRegistrantId:'registrant'})).toEqual({email,name:'Saved Name',joinUrl});
 });
 it('records unusable and other valid provider states, preserving absence state and limiting coverage',async()=>{
  const {f,port,observed}=setup();await port.observe(observed('a','pending',{email:'',joinUrl:'unusable'}));await port.observe(observed('b','waitlisted'));
  const outside='https://test.example/outside-occurrence';f.ds.seed(SessionOccurrence,{id:outside,...ctx,session:{id:sessionId},providerOccurrenceId:'outside',state:'scheduled',revision:'r'});
  await port.observe({providerAccountId:'acct',occurrenceId:outside,registrants:[{ref:{connectionId,providerSessionId:'meeting-observed',providerOccurrenceId:'outside',providerRegistrantId:'outside'},email,state:'approved',joinUrl}]});
  const before=await port.list(),b=before.find(x=>x.providerRegistrantId==='b')!;await port.markMissing({providerAccountId:'acct',occurrenceIds:[occurrenceId],seenIds:[b.id]});
  const after=await port.list();expect(after.find(x=>x.providerRegistrantId==='a')).toMatchObject({present:false,state:'pending',usable:false});expect(after.find(x=>x.providerRegistrantId==='b')).toMatchObject({present:true,state:'waitlisted',revision:b.revision});expect(after.find(x=>x.providerRegistrantId==='outside')).toMatchObject({present:true,usable:true});
 });
 it('rejects changed-account same tuple before crypto/write and retains the original ciphertext',async()=>{
  const {f,port,codec,observed}=setup();await port.observe(observed());const before=structuredClone(f.ds.all(SessionProviderRegistrant));
  f.ds.all(SessionConnection).find((x:{id:string})=>x.id===connectionId).providerAccountId='new-account';const seal=vi.spyOn(codec,'seal');
  await expect(port.observe({...observed(),providerAccountId:'new-account'})).rejects.toThrow();expect(seal).not.toHaveBeenCalled();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);
 });
 it('reauthorizes after waiting on shared K and performs no operation on a denied queued caller',async()=>{
  const {f,port,observed,deny}=setup();let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>{entered=r;});const held=f.coordinator.runSchedule([sessionSchedulePath(ctx)],async()=>{entered();await new Promise<void>(r=>{release=r;});});await ready;
  const pending=port.observe(observed());deny();release();await held;await expect(pending).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);
 });
 it.each([undefined,false,0])('rejects unconfirmed multi-row list %s instead of inventing an empty snapshot',async fault=>{
  const {f,port,observed}=setup();await port.observe(observed());const select=f.ds.selectQuery.bind(f.ds);f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>query.toJSON().shape===SessionProviderRegistrant.shape.id?fault:select(query);
  await expect(port.list()).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
 });
});

describe('private projection final admission and finite array failures',()=>{
 it.each([true,false])('rereads current grants after final admission (revoked=%s)',async revoke=>{
  const {f,observed,codec,reauthorize}=setup(),authorize=f.binding.authorize,seal=vi.spyOn(codec,'seal');let hookFired=false;
  f.binding.authorize=async(value:typeof ctx)=>{await authorize(value);if(revoke&&seal.mock.calls.length>0){hookFired=true;f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId).grantedApplicationIds=[];}};
  const port=createProviderRegistrySessionPort({binding:f.binding,codec,coordinator:f.coordinator,context:ctx,sessionId,reauthorize,now:()=>new Date('2026-11-12T00:00:00Z')});
  const result=port.observe(observed());if(revoke){await expect(result).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}else{await expect(result).resolves.toHaveLength(1);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);}expect(hookFired).toBe(revoke);
 });
 it.each([true,false])('copies graph array indices with finite failure handling (poison=%s)',async poison=>{
  const {f,port,codec}=setup(),select=f.ds.selectQuery.bind(f.ds),foreign=Object.assign(new Error('PRIVATE-ARRAY-PROBE'),{cause:'PRIVATE-ARRAY-PROBE'}),open=vi.spyOn(codec,'open');
  f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(poison&&query.toJSON().shape===SessionOccurrence.shape.id&&!query.toJSON().one&&Array.isArray(result)&&result.length)Object.defineProperty(result,0,{get(){throw foreign;}});return result;};
  if(poison){const error=await port.list().then(()=>undefined,(value:unknown)=>value);expect(error).toBeInstanceOf(Error);expect(error).not.toBe(foreign);expect((error as Error).message).not.toContain('PRIVATE-ARRAY-PROBE');expect(Reflect.get(error as object,'cause')).toBeUndefined();}else await expect(port.list()).resolves.toEqual([]);
  expect(open).not.toHaveBeenCalled();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);
 });
});

describe('private observation through the actual owned host boundary',()=>{
 it.each([false,true])('uses the real native frame and refuses an expired final lookup (expire=%s)',async expire=>{
  const {f,codec,observed}=setup(),ds=f.binding.dataset;ds.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(ds,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));
  const lifetime=new AbortController(),boundary=createExecutionBoundary(f.binding,()=>true,()=>1794441600000),context={...ctx,actorId:'worker'},seal=vi.spyOn(codec,'seal'),select=f.ds.selectQuery.bind(f.ds);let expired=0;
  const port=createProviderRegistrySessionPort({binding:boundary.binding,codec,coordinator:f.coordinator,context,sessionId,reauthorize:()=>boundary.check('read'),now:()=>new Date('2026-11-12T00:00:00Z')});
  f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(expire&&seal.mock.calls.length>0&&query.toJSON().shape===SessionConnection.shape.id){expired++;lifetime.abort();}return result;};
  try{
   await expect(port.observe(observed())).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);expect(seal).not.toHaveBeenCalled();
   const result=boundary.run(context,()=>port.observe(observed()),undefined,lifetime.signal);if(expire){await expect(result).rejects.toThrow();expect(expired).toBeGreaterThan(0);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}else{await expect(result).resolves.toHaveLength(1);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);}
  }finally{boundary.beginStop();await boundary.drain();boundary.release();}
 });
});


describe('private final complete observation witness',()=>{
 it('stamps only completion while preserving encrypted history and all observation revisions',async()=>{
  const {f,port,observed}=setup(),observations=await port.observe(observed()),before=structuredClone(f.ds.all(SessionProviderRegistrant)[0]);expect(before.completedObservationRevision).toBeUndefined();
  await port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations});const row=f.ds.all(SessionProviderRegistrant)[0];expect(row.completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);const {completedObservationRevision,...unchanged}=row;expect(unchanged).toEqual(before);
  const same=structuredClone(row);await port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations});expect(f.ds.all(SessionProviderRegistrant)[0]).toEqual(same);expect(JSON.stringify(await port.list())).not.toContain(email);expect(JSON.stringify(await port.list())).not.toContain(joinUrl);
 });
 it('refuses a stale fetched observation after payload or status changes without stamping the replacement',async()=>{
  for(const change of ['payload','state'] as const){const {f,port,observed}=setup(),first=await port.observe(observed());await port.observe(observed('registrant',change==='state'?'pending':'approved',change==='payload'?{email:'changed.private@example.test'}:{}));const before=structuredClone(f.ds.all(SessionProviderRegistrant));await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations:first})).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);expect(before[0].completedObservationRevision).toBeUndefined();}
 });
 it('does not grant completion to a new member or overwrite intentionally unfetched cancelled history',async()=>{
  const {f,port,observed}=setup(),outside='https://test.example/completed-outside';f.ds.seed(SessionOccurrence,{id:outside,...ctx,session:{id:sessionId},providerOccurrenceId:'outside',state:'scheduled',revision:'r'});
  const historic=await port.observe({providerAccountId:'acct',occurrenceId:outside,registrants:[{ref:{connectionId,providerSessionId:'meeting-observed',providerOccurrenceId:'outside',providerRegistrantId:'historic'},email,state:'approved',joinUrl}]});await port.complete({providerAccountId:'acct',occurrenceIds:[outside],observations:historic});const prior=structuredClone(f.ds.all(SessionProviderRegistrant)[0]);f.ds.all(SessionOccurrence).find((row:{id:string})=>row.id===outside).state='cancelled';
  const current=await port.observe(observed());await port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations:current});expect(f.ds.all(SessionProviderRegistrant).find((row:{id:string})=>row.id===prior.id)).toEqual(prior);
  await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations:historic})).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant).find((row:{id:string})=>row.id===prior.id)).toEqual(prior);
 });
 it('allows confirmed empty coverage without inventing rows and refuses unconfirmed row lookup',async()=>{
  const {f,port,observed}=setup();await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations:[]})).resolves.toBeUndefined();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);const observations=await port.observe(observed()),before=structuredClone(f.ds.all(SessionProviderRegistrant)),select=f.ds.selectQuery.bind(f.ds);f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().one?undefined:select(query);await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations})).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);
 });
 it('retains honest partial-stamp uncertainty when a later stamp fails',async()=>{
  const {f,port,observed}=setup(),first=await port.observe(observed('one')),second=await port.observe(observed('two')),update=f.ds.updateQuery.bind(f.ds);let stamps=0;f.ds.updateQuery=async(query:Parameters<typeof update>[0])=>{if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().data?.completedObservationRevision!==undefined&&++stamps===2)throw new Error('synthetic stamp failure');return update(query);};
  await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations:[...first,...second]})).rejects.toThrow();expect(stamps).toBe(2);expect(f.ds.all(SessionProviderRegistrant).filter((row:{completedObservationRevision?:string})=>row.completedObservationRevision!==undefined)).toHaveLength(1);
 });
 it('catches first argument getters with fresh finite refusal and preserves a valid neighbor',async()=>{
  const {port,observed}=setup(),observations=await port.observe(observed()),privateError=Object.assign(new Error('PRIVATE-COMPLETION-PROBE'),{cause:'PRIVATE-COMPLETION-PROBE'}),input={get providerAccountId():string{throw privateError;},occurrenceIds:[occurrenceId],observations};let error:unknown;try{await port.complete(input);}catch(value){error=value;}expect(error).toBeInstanceOf(Error);expect(error).not.toBe(privateError);expect((error as Error).message).not.toContain('PRIVATE-COMPLETION-PROBE');expect(Reflect.get(error as object,'cause')).toBeUndefined();await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations})).resolves.toBeUndefined();
 });
});


describe('completion binds actual fetched provider references',()=>{
 it.each(['unchanged','meeting','occurrence'] as const)('checks same-local provider mapping in the real native frame (%s)',async remap=>{
  const {f,codec,observed}=setup(),dataset=f.binding.dataset;dataset.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(dataset,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));const boundary=createExecutionBoundary(f.binding,()=>true,()=>1794441600000),context={...ctx,actorId:'worker'};
  const port=createProviderRegistrySessionPort({binding:boundary.binding,codec,coordinator:f.coordinator,context,sessionId,reauthorize:()=>boundary.check('read'),now:()=>new Date('2026-11-12T00:00:00Z')});
  try{await boundary.run(context,async()=>{const observations=await port.observe(observed());expect(observations[0]).toMatchObject({providerSessionId:'meeting-observed',providerOccurrenceId:'occ-observed'});const before=structuredClone(f.ds.all(SessionProviderRegistrant));if(remap==='meeting')await Session.update({providerSessionId:'different-meeting'}).where(p=>p.equals({id:sessionId})).exec(dataset);if(remap==='occurrence')await SessionOccurrence.update({providerOccurrenceId:'different-occurrence'}).where(p=>p.equals({id:occurrenceId})).exec(dataset);
   const result=port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations});if(remap==='unchanged'){await expect(result).resolves.toBeUndefined();expect(f.ds.all(SessionProviderRegistrant)[0].completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);}else{await expect(result).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);}
  });}finally{boundary.beginStop();await boundary.drain();boundary.release();}
 });
 it('preserves genuine scheduled omission and retained cancelled single identity without a new stamp',async()=>{
  const {f,port,observed}=setup(),session=f.ds.all(Session).find((row:{id:string})=>row.id===sessionId),occurrence=f.ds.all(SessionOccurrence).find((row:{id:string})=>row.id===occurrenceId);session.providerRegistrationMode='zoom:scheduled:v1';occurrence.providerOccurrenceId='single';const input=observed();Reflect.deleteProperty(input.registrants[0]!.ref,'providerOccurrenceId');const observations=await port.observe(input);expect(observations[0]!.providerSessionId).toBe('meeting-observed');expect(observations[0]!.providerOccurrenceId).toBeUndefined();await port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations});const before=structuredClone(f.ds.all(SessionProviderRegistrant));occurrence.state='cancelled';session.providerRegistrationMode='unsupported:v1';expect((await port.list())[0]).toMatchObject({id:observations[0]!.id,completedObservationRevision:before[0].completedObservationRevision});await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations})).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);
 });
 it.each(['missing','unsupported','ambiguous'] as const)('refuses unproven current single completion (%s)',async fault=>{
  const {f,port,observed}=setup(),session=f.ds.all(Session).find((row:{id:string})=>row.id===sessionId),occurrence=f.ds.all(SessionOccurrence).find((row:{id:string})=>row.id===occurrenceId);session.providerRegistrationMode='zoom:scheduled:v1';occurrence.providerOccurrenceId='single';const input=observed();Reflect.deleteProperty(input.registrants[0]!.ref,'providerOccurrenceId');const observations=await port.observe(input),before=structuredClone(f.ds.all(SessionProviderRegistrant));if(fault==='missing')Reflect.deleteProperty(session,'providerRegistrationMode');if(fault==='unsupported')session.providerRegistrationMode='unsupported:v1';if(fault==='ambiguous')f.ds.seed(SessionOccurrence,{...occurrence,id:'https://test.example/ambiguous-single'});await expect(port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations})).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toEqual(before);
 });
 it('refuses a recurring fetched reference that omits its exact occurrence',async()=>{const {f,port,observed}=setup(),input=observed();Reflect.deleteProperty(input.registrants[0]!.ref,'providerOccurrenceId');await expect(port.observe(input)).rejects.toThrow();expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);});
});


describe('actual grant check after owned occurrence snapshots',()=>{
 it.each([false,true])('observes only while current grant survives the post-seal occurrence lookup (revoke=%s)',async revoke=>{
  const {f,codec,observed}=setup(),dataset=f.binding.dataset;dataset.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(dataset,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));const boundary=createExecutionBoundary(f.binding,()=>true,()=>1794441600000),context={...ctx,actorId:'worker'},seal=vi.spyOn(codec,'seal'),select=f.ds.selectQuery.bind(f.ds);let revoked=false;const port=createProviderRegistrySessionPort({binding:boundary.binding,codec,coordinator:f.coordinator,context,sessionId,reauthorize:()=>boundary.check('read'),now:()=>new Date('2026-11-12T00:00:00Z')});f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(revoke&&seal.mock.calls.length&&query.toJSON().shape===SessionOccurrence.shape.id&&!query.toJSON().one){revoked=true;f.ds.all(SessionConnection)[0].grantedApplicationIds=[];}return result;};try{const result=boundary.run(context,()=>port.observe(observed()));if(revoke){await expect(result).rejects.toThrow();expect(revoked).toBe(true);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}else{await expect(result).resolves.toHaveLength(1);expect(f.ds.all(SessionProviderRegistrant)).toHaveLength(1);}}finally{boundary.beginStop();await boundary.drain();boundary.release();}
 });
 it.each([false,true])('completes only while current grant survives the added occurrence lookup (revoke=%s)',async revoke=>{
  const {f,codec,observed}=setup(),dataset=f.binding.dataset;dataset.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(dataset,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));const boundary=createExecutionBoundary(f.binding,()=>true,()=>1794441600000),context={...ctx,actorId:'worker'},select=f.ds.selectQuery.bind(f.ds);const port=createProviderRegistrySessionPort({binding:boundary.binding,codec,coordinator:f.coordinator,context,sessionId,reauthorize:()=>boundary.check('read'),now:()=>new Date('2026-11-12T00:00:00Z')});try{await boundary.run(context,async()=>{const observations=await port.observe(observed());let maps=0,revoked=false;f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(query.toJSON().shape===SessionOccurrence.shape.id&&!query.toJSON().one&&++maps>=2&&revoke){revoked=true;f.ds.all(SessionConnection)[0].grantedApplicationIds=[];}return result;};const result=port.complete({providerAccountId:'acct',occurrenceIds:[occurrenceId],observations});if(revoke){await expect(result).rejects.toThrow();expect(revoked).toBe(true);expect(f.ds.all(SessionProviderRegistrant)[0].completedObservationRevision).toBeUndefined();}else{await expect(result).resolves.toBeUndefined();expect(f.ds.all(SessionProviderRegistrant)[0].completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);}});}finally{boundary.beginStop();await boundary.drain();boundary.release();}
 });
});
