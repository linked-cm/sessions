import {describe,it,expect,vi} from 'vitest';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {SimpleChannelRepository} from '@linked.cm/notifications/channels';
import {NotificationDestination,NotificationPreference} from '@linked.cm/notifications/models';
import {Session,SessionOccurrence,SessionConnection,SessionProviderRegistrant,SessionReminderAudience,SessionReminderPolicy,SessionSyncCheckpoint,sessionsModelShapes} from '../src/shapes/models.js';
import {MainProviderRegistryStore} from '../src/backend/main/registry.js';
import {MainReminderPolicyStore} from '../src/backend/main/reminderPolicies.js';
import {SessionMainAccessError} from '../src/backend/main/context.js';
import {MainProviderRegistrantCollector} from '../src/backend/main/collectProviderRegistrants.js';
import {ZoomApiError} from '../src/backend/providers/zoom/ZoomHttp.js';
import {createMainProviderRegistry,type ProviderRegistryDiagnostic,type ProviderRegistryDiagnosticObserver} from '../src/backend/main/registryReconciliation.js';
import {createProviderRegistryRouting} from '../src/backend/main/registryRouting.js';
import {providerRegistryPrivateAad} from '../src/backend/main/registryIdentity.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {createExecutionBoundary} from '../src/backend/host/boundary.js';
import {ctx,connectionId,fixture} from './fixtures/main-dsl.js';
const instant=new Date('2026-11-12T00:00:00Z'),email='private.sweep@example.test',joinUrl='https://zoom.us/j/123?tk=synthetic-private';
const policy={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known' as const};
async function setup(enabled=true, earlierDates=0, laterDate=false){
 const f=fixture();
 if(earlierDates>0){
  f.raw.occurrences.unshift(...Array.from({length:earlierDates},(_,index)=>({
   occurrence_id:'earlier-'+(index+1),start_time:'2026-11-0'+(index+1)+'T01:00:00Z',duration:60,
  })));
 }
 if(laterDate)f.raw.occurrences.push({occurrence_id:'later',start_time:'2026-12-08T01:00:00Z',duration:60});
 f.raw.settings.approval_type=0;f.raw.settings.registration_type=2;const synced=await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id}),sessionId=synced.sessionId,occurrenceId=f.ds.all(SessionOccurrence)[0].id;
 const settings=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>true);await settings.setSeries(ctx,{sessionId,expectedRevision:null,policy});await settings.setProviderAudience(ctx,{sessionId,expectedRevision:null,enabled});
 const ds=f.binding.dataset;ds.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(ds,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));const boundary=createExecutionBoundary(f.binding,()=>true,()=>instant.getTime()),binding=boundary.binding;
 const codec=new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32).fill(7)}),ordinaryAuthorizePerson=vi.fn(async()=>{}),ordinaryPrivateValue=vi.fn(async()=>({kind:'email' as const,address:'ordinary@example.test'}));let routing!:ReturnType<typeof createProviderRegistryRouting>;const channels=new SimpleChannelRepository({binding,authorizePerson:(...args)=>{if(!routing)throw new Error('Routing unavailable');return routing.authorizePerson(...args);},privateValue:(...args)=>{if(!routing)throw new Error('Routing unavailable');return routing.privateValue(...args);}});const registerDestination=vi.fn(channels.registerDestination.bind(channels));routing=createProviderRegistryRouting({binding,registerDestination,ordinaryAuthorizePerson,ordinaryPrivateValue,locale:'en'});
 const provider={read:vi.fn(f.provider.read.bind(f.provider)),listRegistrants:vi.fn(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string},_cursor?:string)=>({items:[{ref:{...ref,providerRegistrantId:'registrant'},email,state:'approved' as const,joinUrl}]}))};let allowed=true;
 const authorizeOrganizer=vi.fn(async()=>{if(!allowed)throw new Error('Denied');});const options=(configured=true)=>({binding,codec,coordinator:f.coordinator,provider,routing,publisher:f.publisher,...(configured?{configuration:{locale:'en'}}:{}),managementEnabled:()=>allowed,authorizeOrganizer,now:()=>new Date(instant)});const make=(configured=true,onProviderRegistryDiagnostic?:ProviderRegistryDiagnosticObserver)=>createMainProviderRegistry({...options(configured),...(onProviderRegistryDiagnostic?{onProviderRegistryDiagnostic}:{})});
 return {f,boundary,codec,provider,routing,registerDestination,options,make,sessionId,occurrenceId,deny:()=>{allowed=false;},run:<T>(work:()=>Promise<T>)=>boundary.run(ctx,work),stop:async()=>{boundary.beginStop();await boundary.drain();boundary.release();}};
}
describe('series-wide reminder audience',()=>{
 it('includes earlier and later registrations once per date and removes anyone no longer approved for the series',async()=>{
  const s=await setup(true,6,true);
  try{
   const prior='early@example.test',shared='overlap@example.test',current='current@example.test',later='later@example.test';
   const zoom=(token:string)=>'https://zoom.us/w/'+s.f.raw.id+'?tk='+token;
   let removed=false;
   s.provider.listRegistrants.mockImplementation(async(_ctx,ref)=>{
    const entries=ref.providerOccurrenceId==='earlier-6'?
     [...(removed?[]:[[prior,'earlier-only']]),[shared.toUpperCase(),'earlier-shared']]:
     ref.providerOccurrenceId==='o1'?[[shared,'target-shared'],[current,'target-only']]:
     ref.providerOccurrenceId==='later'?[[later,'later-only']]:[];
    return {items:entries.map(([email,token])=>({ref:{...ref,providerRegistrantId:token!},email:email!,state:'approved',joinUrl:zoom(token!)}))};
   });
   const options=s.options(),service=createMainProviderRegistry({...options,configuration:{locale:'en',allSeriesRegistrants:true}});
   const reconcile=()=>s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));
   expect(await reconcile()).toMatchObject({state:'synced',counts:{approved:8}});
   expect(s.provider.listRegistrants.mock.calls.map(call=>call[1].providerOccurrenceId).sort()).toEqual([
    ...Array.from({length:6},(_,index)=>'earlier-'+(index+1)),'later','o1',
   ]);
   const occurrenceIds=new Map(s.f.ds.all(SessionOccurrence).map(row=>[row.providerOccurrenceId,row.id]));
   const records=s.f.ds.all(SessionProviderRegistrant);
   expect(records).toHaveLength(8);
   const opened=records.map(row=>[row.id,row.occurrence.id,s.codec.open<{email:string;joinUrl:string}>(row.encryptedRegistrant,
    providerRegistryPrivateAad(ctx,{connectionId,providerAccountId:'acct',sessionId:s.sessionId,
     occurrenceId:row.occurrence.id,providerRegistrantId:row.providerRegistrantId,personId:row.personId,aliasId:row.aliasId}))] as const);
   const rosterFor=(date:string)=>Object.fromEntries(opened
    .filter(([,id])=>id===occurrenceIds.get(date)).map(([,,row])=>[row.email,row.joinUrl]));
   const common={
    [prior]:zoom('earlier-only'),[current]:zoom('target-only'),[later]:zoom('later-only'),
   };
   expect(rosterFor('o1')).toEqual({...common,[shared]:zoom('target-shared')});
   expect(rosterFor('later')).toEqual({...common,[shared]:zoom('earlier-shared')});
   expect(JSON.stringify(records)).not.toContain(prior);
   removed=true;
   expect(await reconcile()).toMatchObject({state:'synced',counts:{approved:6}});
   const activeIds=s.f.ds.all(SessionProviderRegistrant).filter(row=>row.present).map(row=>row.id);
   expect(activeIds.sort()).toEqual(opened.filter(([,,row])=>row.email!==prior).map(([id])=>id).sort());
  }finally{await s.stop();}
 });

 it('refuses a copied personal link across two registrants',async()=>{
  const s=await setup(true,1);
  try{
   s.provider.listRegistrants.mockImplementation(async(_ctx,ref)=>({items:[{
    ref:{...ref,providerRegistrantId:'registrant'},email:ref.providerOccurrenceId+'@example.test',
    state:'approved',joinUrl:'https://zoom.us/j/'+s.f.raw.id+'?tk=same-link',
   }]}));
   const service=createMainProviderRegistry({...s.options(),configuration:{locale:'en',allSeriesRegistrants:true}});
   const result=await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));
   expect(result.state).not.toBe('synced');
   expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);
  }finally{await s.stop();}
 });
});

describe('actual organizer registry reconciliation pipeline',()=>{
 it('preserves the real provider receiver for its captured registrant method',async()=>{const s=await setup();try{const original=s.provider.listRegistrants;s.provider.listRegistrants=vi.fn(function(this:typeof s.provider,...args:Parameters<typeof original>){if(this!==s.provider)throw new Error('Synthetic receiver changed');return original(...args);});const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result.state).toBe('synced');expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(1);}finally{await s.stop();}});
 it('finishes coherent private rows, actual N metadata and health while exposing only safe diagnostic counts',async()=>{const s=await setup();try{const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result).toMatchObject({state:'synced',counts:{present:1,approved:1,pending:0,rejected:0,missing:0}});expect(JSON.stringify(result)).not.toContain(email);expect(JSON.stringify(result)).not.toContain(joinUrl);const row=s.f.ds.all(SessionProviderRegistrant)[0],audience=s.f.ds.all(SessionReminderAudience)[0];expect(row.completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);expect(audience).toMatchObject({health:'synced',enabled:true});expect(audience.coverageRevision).toMatch(/^[a-f0-9]{64}$/);expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);expect(JSON.stringify(s.f.ds.all(NotificationDestination))).not.toContain(email);await expect(s.run(()=>s.routing.privateValue(ctx,s.f.ds.all(NotificationDestination)[0].privateDestinationReference))).rejects.toThrow();}finally{await s.stop();}});
 it('preserves payload/domain/witness/selection and existing N preference and revocation history on unchanged refresh',async()=>{const s=await setup();try{const service=s.make();await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));const row=structuredClone(s.f.ds.all(SessionProviderRegistrant)[0]),audience=structuredClone(s.f.ds.all(SessionReminderAudience)[0]),destination=s.f.ds.all(NotificationDestination)[0];destination.enabled=false;destination.verified=false;destination.permission='denied';destination.revokedAt=new Date(instant);destination.locale='fr';s.f.ds.seed(NotificationPreference,{id:'https://test.example/existing-pref',...ctx,personId:destination.personId,channel:'email',enabled:false,language:'es'});const destinations=structuredClone(s.f.ds.all(NotificationDestination)),preferences=structuredClone(s.f.ds.all(NotificationPreference));await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));expect(s.f.ds.all(SessionProviderRegistrant)[0]).toEqual(row);expect(s.f.ds.all(SessionReminderAudience)[0].revision).toBe(audience.revision);expect(s.f.ds.all(NotificationDestination)).toEqual(destinations);expect(s.f.ds.all(NotificationPreference)).toEqual(preferences);}finally{await s.stop();}});
 it.each(['missing-config','disabled'] as const)('does not project or call provider/N when %s',async kind=>{const s=await setup(kind!=='disabled');try{const before=structuredClone(s.f.ds.all(SessionReminderAudience)),open=vi.spyOn(s.codec,'open');const result=s.run(()=>s.make(kind!=='missing-config').reconcile(ctx,{sessionId:s.sessionId}));if(kind==='missing-config')await expect(result).rejects.toMatchObject({code:'setup-required'});else await expect(result).resolves.toMatchObject({state:'setup-required',counts:{present:0,missing:0}});expect(s.provider.read).not.toHaveBeenCalled();expect(s.provider.listRegistrants).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);expect(s.f.ds.all(SessionReminderAudience)).toEqual(before);}finally{await s.stop();}});
 it('treats a fresh provider revision change as stale without inventing remapping or rows',async()=>{const s=await setup();try{s.f.raw.topic='Changed upstream';const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result.state).toBe('stale');expect(s.provider.listRegistrants).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}finally{await s.stop();}});
 it('leaves ended coverage untouched and never manufactures a complete empty fetch',async()=>{const s=await setup();try{const occurrence=s.f.ds.all(SessionOccurrence)[0];occurrence.startUtc=new Date('2026-10-01T01:00:00Z');occurrence.endUtc=new Date('2026-10-01T02:00:00Z');const before=structuredClone(s.f.ds.all(SessionReminderAudience));const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result.state).toBe('setup-required');expect(s.provider.listRegistrants).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(SessionReminderAudience)).toEqual(before);}finally{await s.stop();}});
 it('preserves incomplete projection across reconstruction and a later provider outage',async()=>{const s=await setup();try{const list=s.provider.listRegistrants.getMockImplementation()!;s.provider.listRegistrants.mockImplementation(async(...args)=>{const page=await list(...args),first=page.items[0];if(!first)throw new Error('Synthetic missing registrant');return {items:[...page.items,{...first,ref:{...first.ref,providerRegistrantId:'second'}}]};});const update=s.f.ds.updateQuery.bind(s.f.ds);let stamps=0;s.f.ds.updateQuery=async(query:Parameters<typeof update>[0])=>{if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().data?.completedObservationRevision!==undefined&&++stamps===2)throw new Error('PRIVATE-PARTIAL-STAMP');return update(query);};const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result.state).toBe('repair-required');expect(s.f.ds.all(SessionProviderRegistrant).filter((row:{completedObservationRevision?:string})=>row.completedObservationRevision)).toHaveLength(1);expect(['projecting','repair-required']).toContain(s.f.ds.all(SessionReminderAudience)[0].health);s.f.ds.updateQuery=update;s.provider.read.mockRejectedValue(new Error('PRIVATE-OUTAGE'));const retried=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(retried.state).toBe('repair-required');expect(['projecting','repair-required']).toContain(s.f.ds.all(SessionReminderAudience)[0].health);expect(JSON.stringify(retried)).not.toContain('PRIVATE-');}finally{await s.stop();}});
 it('does not claim synced after grant revocation in the real N-owned post-admission lookup',async()=>{const s=await setup();try{const select=s.f.ds.selectQuery.bind(s.f.ds);let revoked=false;s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(query.toJSON().shape===NotificationDestination.shape.id&&query.toJSON().one){revoked=true;s.f.ds.all(SessionConnection)[0].grantedApplicationIds=[];}return result;};await expect(s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow();expect(revoked).toBe(true);expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);expect(s.f.ds.all(SessionReminderAudience)[0].health).not.toBe('synced');expect(s.f.ds.all(SessionProviderRegistrant).some((row:{completedObservationRevision?:string})=>row.completedObservationRevision)).toBe(false);}finally{await s.stop();}});
});


describe('actual pre-projection expected snapshot fence',()=>{
 it.each(['policy','audience','mapping','checkpoint'] as const)('refuses %s drift after projecting readback before any private observation write',async kind=>{
  const s=await setup();try{const select=s.f.ds.selectQuery.bind(s.f.ds);let changed=false;s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(!changed&&query.toJSON().shape===SessionReminderAudience.shape.id&&query.toJSON().one&&result?.health==='projecting'){changed=true;const ds=s.boundary.binding.dataset;if(kind==='policy')await SessionReminderPolicy.update({revision:'new-policy',enabled:false}).where(p=>p.equals({id:s.f.ds.all(SessionReminderPolicy)[0].id})).exec(ds);if(kind==='audience')await SessionReminderAudience.update({revision:'new-audience',enabled:false}).where(p=>p.equals({id:s.f.ds.all(SessionReminderAudience)[0].id})).exec(ds);if(kind==='mapping')await SessionOccurrence.update({providerOccurrenceId:'new-mapping',revision:'new-mapping'}).where(p=>p.equals({id:s.occurrenceId})).exec(ds);if(kind==='checkpoint')await SessionSyncCheckpoint.update({state:'retry-needed'}).where(p=>p.equals({id:s.f.ds.all(SessionSyncCheckpoint)[0].id})).exec(ds);}return result;};let refused=false,value;try{value=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));}catch{refused=true;}if(!refused)expect(value).toMatchObject({state:'repair-required'});expect(changed).toBe(true);expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);expect(s.f.ds.all(NotificationDestination)).toHaveLength(0);expect(s.f.ds.all(SessionReminderAudience)[0].health).not.toBe('synced');}finally{await s.stop();}
 });
});


describe('actual captured native registry maintenance',()=>{
 it('is inert at construction and uses the original native runner independently from management UI',async()=>{
  const s=await setup();try{const nativeContext={...ctx,actorId:'worker'},frameContext={...nativeContext},lifetime=new AbortController();let calls=0;const automation={context:nativeContext,async runAutomation<T>(work:()=>Promise<T>):Promise<T>{expect(this).toBe(automation);calls++;return s.boundary.run(frameContext,work,undefined,lifetime.signal);}},organizer=vi.fn(async()=>{throw new Error('Organizer should not grant native maintenance');}),before=s.f.ds.queries.length;const service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider:s.provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:organizer,automation,now:()=>new Date(instant)});expect(calls).toBe(0);expect(s.f.ds.queries).toHaveLength(before);expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();nativeContext.applicationId='changed-after-capture';automation.runAutomation=async()=>{throw new Error('Runner replaced after capture');};await service.audit();expect(calls).toBe(1);expect(organizer).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(1);expect(s.f.ds.all(SessionReminderAudience)[0].health).toBe('synced');}finally{await s.stop();}
 });
 it.each(['missing','fake','expired'] as const)('refuses missing real native authority (%s)',async kind=>{
  const s=await setup();try{const nativeContext={...ctx,actorId:'worker'},lifetime=new AbortController();if(kind==='expired')lifetime.abort();const automation={context:nativeContext,runAutomation:<T>(work:()=>Promise<T>):Promise<T>=>kind==='fake'?work():s.boundary.run(nativeContext,work,undefined,lifetime.signal)},service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider:s.provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:async()=>{throw new Error('Not organizer');},...(kind==='missing'?{}:{automation}),now:()=>new Date(instant)});await expect(service.audit()).rejects.toThrow();expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);expect(s.f.ds.all(SessionReminderAudience)[0].health).toBeUndefined();}finally{await s.stop();}
 });
 it('refuses an unconfirmed native audience scan instead of reporting empty maintenance',async()=>{
  const s=await setup();try{const nativeContext={...ctx,actorId:'worker'},select=s.f.ds.selectQuery.bind(s.f.ds);s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>query.toJSON().shape===SessionReminderAudience.shape.id&&!query.toJSON().one?undefined:select(query);const service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider:s.provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:async()=>{throw new Error('Not organizer');},automation:{context:nativeContext,runAutomation:<T>(work:()=>Promise<T>)=>s.boundary.run(nativeContext,work)},now:()=>new Date(instant)});await expect(service.audit()).rejects.toThrow();expect(s.provider.read).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}finally{await s.stop();}
 });
 it('refreshes an exact enabled session and rejects a foreign audience row before provider work',async()=>{
  const s=await setup();
  try{
   const firstId=s.f.raw.id;
   const first=await s.provider.read(ctx,{connectionId,providerSessionId:firstId});
   s.f.raw.id='90071992547409931235';
   const secondSync=await s.f.sync.reconcile(ctx,{connectionId,providerSessionId:s.f.raw.id});
   const second=await s.provider.read(ctx,{connectionId,providerSessionId:s.f.raw.id});
   const settings=new MainReminderPolicyStore(s.f.binding,s.f.coordinator,async()=>{},()=>true);
   await settings.setProviderAudience(ctx,{sessionId:secondSync.sessionId,expectedRevision:null,enabled:true});
   const provider={read:vi.fn(async(_ctx:typeof ctx,ref:{providerSessionId:string})=>structuredClone(ref.providerSessionId===firstId?first:second)),listRegistrants:s.provider.listRegistrants};
   const context={...ctx,actorId:'worker'};
   const service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:async()=>{throw new Error('Not organizer');},automation:{context,runAutomation:<T>(work:()=>Promise<T>)=>s.boundary.run(context,work)},now:()=>new Date(instant)});
   const select=s.f.ds.selectQuery.bind(s.f.ds);
   const foreign=s.f.ds.all(SessionReminderAudience).find(row=>row.session.id===secondSync.sessionId);
   expect(foreign).toBeDefined();
   s.f.ds.selectQuery=async query=>{
    const request=query.toJSON();
    return request.shape===SessionReminderAudience.shape.id&&!request.one?[foreign]:select(query);
   };
   await expect(service.audit(s.sessionId)).rejects.toThrow('Provider registry unavailable');
   expect(provider.read).not.toHaveBeenCalled();
   s.f.ds.selectQuery=select;
   await service.audit(s.sessionId);
   expect(provider.read.mock.calls.map(call=>call[1].providerSessionId)).toEqual([firstId]);
   expect(s.f.ds.all(SessionReminderAudience).find(row=>row.session.id===secondSync.sessionId)?.health).not.toBe('synced');
   await service.audit();
   expect(provider.read.mock.calls.map(call=>call[1].providerSessionId)).toEqual([firstId,firstId,s.f.raw.id]);
  }finally{await s.stop();}
 });
 it('treats a confirmed empty enabled-audience scan as idle without provider or destination effects',async()=>{
  const s=await setup(false);try{const nativeContext={...ctx,actorId:'worker'},service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider:s.provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:async()=>{throw new Error('Not organizer');},automation:{context:nativeContext,runAutomation:<T>(work:()=>Promise<T>)=>s.boundary.run(nativeContext,work)},now:()=>new Date(instant)});await expect(service.audit()).resolves.toBeUndefined();expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(0);}finally{await s.stop();}
 });
});


describe('native selected-row snapshot boundary',()=>{
 it.each([false,true])('captures selected audience row indices before parsing row getters (poison=%s)',async poison=>{
  const s=await setup();try{const firstId=s.f.raw.id,first=await s.provider.read(ctx,{connectionId,providerSessionId:firstId});s.f.raw.id='90071992547409931235';s.f.raw.topic='Second synthetic session';const secondSync=await s.f.sync.reconcile(ctx,{connectionId,providerSessionId:s.f.raw.id}),second=await s.provider.read(ctx,{connectionId,providerSessionId:s.f.raw.id}),settings=new MainReminderPolicyStore(s.f.binding,s.f.coordinator,async()=>{},()=>true);await settings.setProviderAudience(ctx,{sessionId:secondSync.sessionId,expectedRevision:null,enabled:true});const snapshots=new Map([[firstId,first],[s.f.raw.id,second]]),provider={read:vi.fn(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string})=>{const snapshot=snapshots.get(ref.providerSessionId);if(!snapshot)throw new Error('Synthetic snapshot missing');return structuredClone(snapshot);}),listRegistrants:s.provider.listRegistrants},select=s.f.ds.selectQuery.bind(s.f.ds);let changed=false;
  s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(poison&&query.toJSON().shape===SessionReminderAudience.shape.id&&!query.toJSON().one&&Array.isArray(result)&&result.length===2){const owner=result[0],session=owner.session;Object.defineProperty(owner,'session',{get(){changed=true;result[1]=owner;return session;}});}return result;};
  const context={...ctx,actorId:'worker'},service=createMainProviderRegistry({binding:s.boundary.binding,codec:s.codec,coordinator:s.f.coordinator,provider,routing:s.routing,publisher:s.f.publisher,configuration:{locale:'en'},managementEnabled:()=>false,authorizeOrganizer:async()=>{throw new Error('Not organizer');},automation:{context,runAutomation:<T>(work:()=>Promise<T>)=>s.boundary.run(context,work)},now:()=>new Date(instant)});await service.audit();expect(changed).toBe(poison);expect(provider.read).toHaveBeenCalledTimes(2);expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(2);expect(s.f.ds.all(SessionReminderAudience).every((row:{health?:string})=>row.health==='synced')).toBe(true);
  }finally{await s.stop();}
 });
});


describe('opt-in first registry diagnostic',()=>{
 it('is inert during construction and silent on successful real reconciliation',async()=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   const service=s.make(true,event=>{events.push(event);});expect(events).toEqual([]);
   expect((await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('synced');expect(events).toEqual([]);
  }finally{await s.stop();}
 });
 it.each([[Session,'session-read'],[SessionConnection,'connection-read'],[SessionReminderPolicy,'policy-read'],[SessionReminderAudience,'audience-read'],[SessionOccurrence,'occurrence-read'],[SessionSyncCheckpoint,'checkpoint-read']] as const)('observes the first %s domain query before sanitization',async(shape,site)=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   const select=s.f.ds.selectQuery.bind(s.f.ds);s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{if(query.toJSON().shape===shape.shape.id)throw new Error('PRIVATE-DOMAIN',{cause:'PRIVATE-QUERY'});return select(query);};
   await expect(s.run(()=>s.make(true,event=>{events.push(event);}).reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow('Provider registry unavailable');
   expect(events).toEqual([{site,kind:'unexpected'}]);expect(Object.isFrozen(events[0])).toBe(true);expect(JSON.stringify(events)).not.toContain('PRIVATE');expect(s.provider.read).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it('reports malformed domain decoding with its fixed site and no stored values',async()=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   const select=s.f.ds.selectQuery.bind(s.f.ds);s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);return query.toJSON().shape===SessionReminderAudience.shape.id?{...result,enabled:'PRIVATE-MALFORMED'}:result;};
   await expect(s.run(()=>s.make(true,event=>{events.push(event);}).reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow('Provider registry unavailable');
   expect(events).toEqual([{site:'audience-read',kind:'registry-unavailable'}]);
  }finally{await s.stop();}
 });
 it.each([['read','provider-read',503,'http-5xx'],['listRegistrants','provider-list',403,'http-403']] as const)('preserves %s typed provider failure before collection/outage sanitizers',async(method,site,status,code)=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   s.provider[method].mockRejectedValueOnce(new ZoomApiError(status,'provider-error','PRIVATE-RETRY'));
   const result=await s.run(()=>s.make(true,event=>{events.push(event);}).reconcile(ctx,{sessionId:s.sessionId}));
   expect(result.state).toBe('stale');expect(events).toEqual([{site,kind:'zoom-api',code}]);expect(JSON.stringify(events)).not.toContain('PRIVATE');
  }finally{await s.stop();}
 });
 it('keeps the original provider failure when the outage domain read also fails',async()=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];let outage=false;try{
   const select=s.f.ds.selectQuery.bind(s.f.ds);s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{if(outage)throw new Error('PRIVATE-LATER');return select(query);};
   s.provider.read.mockImplementationOnce(async()=>{outage=true;throw new ZoomApiError(429,'provider-error');});
   await expect(s.run(()=>s.make(true,event=>{events.push(event);}).reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow();
   expect(events).toEqual([{site:'provider-read',kind:'zoom-api',code:'http-429'}]);
  }finally{await s.stop();}
 });
 it('does not inspect error properties with no observer, or unknown error properties with an observer',async()=>{
  const s=await setup();let inspected=0;try{
   const error={};for(const key of ['name','message','cause','stack','code','status'])Object.defineProperty(error,key,{get(){inspected++;throw new Error('PRIVATE-GETTER');}});
   // Inject at the provider boundary: the existing query executor inspects stack independently.
   s.provider.read.mockRejectedValue(error);
   for(const observe of [false,true]){const events:ProviderRegistryDiagnostic[]=[];expect((await s.run(()=>s.make(true,observe?event=>{events.push(event);}:undefined).reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('stale');expect(events).toEqual(observe?[{site:'provider-read',kind:'unexpected'}]:[]);}
   expect(inspected).toBe(0);
  }finally{await s.stop();}
 });
 it.each(['throw','reject','never'] as const)('observer %s cannot change or prolong stale result',async(mode)=>{
  const s=await setup();try{
   const observer=vi.fn(()=>{if(mode==='throw')throw new Error('PRIVATE-OBSERVER');if(mode==='reject')return Promise.reject(new Error('PRIVATE-OBSERVER'));return new Promise<void>(()=>{});});
   s.provider.read.mockRejectedValueOnce(new ZoomApiError(0,'network-unavailable'));
   expect((await s.run(()=>s.make(true,observer).reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('stale');expect(observer).toHaveBeenCalledOnce();await new Promise<void>(resolve=>setImmediate(resolve));
  }finally{await s.stop();}
 });
 it('isolates first events between simultaneous invocations of the same factory',async()=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   s.provider.read.mockRejectedValue(new ZoomApiError(503,'provider-error'));const service=s.make(true,event=>{events.push(event);});
   const results=await Promise.all([s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId})),s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}))]);
   expect(results.map(x=>x.state)).toEqual(['stale','stale']);expect(events).toEqual([{site:'provider-read',kind:'zoom-api',code:'http-5xx'},{site:'provider-read',kind:'zoom-api',code:'http-5xx'}]);
  }finally{await s.stop();}
 });
 it('captures optional observer getter once and its original receiver, containing throwing getters',async()=>{
  const s=await setup();try{
   for(const throws of [false,true]){let reads=0,calls=0;const options={...s.options(),get onProviderRegistryDiagnostic():ProviderRegistryDiagnosticObserver{reads++;if(throws)throw new Error('PRIVATE-GETTER');return function(this:unknown){expect(this).toBe(options);calls++;};}};
    const service=createMainProviderRegistry(options);expect(reads).toBe(1);s.provider.read.mockRejectedValueOnce(new ZoomApiError(0,'network-unavailable'));expect((await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('stale');expect(reads).toBe(1);expect(calls).toBe(throws?0:1);
   }
  }finally{await s.stop();}
 });
});


it('omitted observer never reads even a recognized provider error code or status',async()=>{
 const s=await setup();let inspected=0;try{
  const error=new ZoomApiError(503,'provider-error');for(const key of ['code','status'])Object.defineProperty(error,key,{get(){inspected++;throw new Error('PRIVATE-GETTER');}});
  s.provider.read.mockRejectedValueOnce(error);expect((await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('stale');expect(inspected).toBe(0);
 }finally{await s.stop();}
});


describe('diagnostic attribution before existing fallback',()=>{
 it.each([false,true])('attributes post-provider reauthorization before collector entry (denied=%s)',async denied=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];let afterRead=false;
  const options=s.options(),read=s.provider.read.getMockImplementation()!;
  s.provider.read.mockImplementation(async(...args)=>{const value=await read(...args);afterRead=true;return value;});
  const collect=vi.spyOn(MainProviderRegistrantCollector.prototype,'collect');
  try{
   const service=createMainProviderRegistry({...options,authorizeOrganizer:async()=>{if(denied&&afterRead)throw new SessionMainAccessError();return options.authorizeOrganizer();},onProviderRegistryDiagnostic:event=>{events.push(event);}});
   const result=s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));
   if(denied){await expect(result).rejects.toThrow('access denied');expect(collect).not.toHaveBeenCalled();expect(s.provider.listRegistrants).not.toHaveBeenCalled();expect(events).toEqual([{site:'domain-admission',kind:'access-denied'}]);}
   else{expect((await result).state).toBe('synced');expect(collect).toHaveBeenCalledOnce();expect(s.provider.listRegistrants).toHaveBeenCalledOnce();expect(events).toEqual([]);}
  }finally{collect.mockRestore();await s.stop();}
 });
 it.each(['throw','invalid','normal'] as const)('attributes snapshot clock preparation without changing its outcome (%s)',async mode=>{
  const s=await setup(),options=s.options(),events:ProviderRegistryDiagnostic[]=[];let reads=0;
  try{
   const service=createMainProviderRegistry({...options,now:()=>{reads++;if(mode==='throw')throw new Error('PRIVATE-CLOCK',{cause:'PRIVATE-CAUSE'});return mode==='invalid'?new Date(NaN):options.now();},onProviderRegistryDiagnostic:event=>{events.push(event);}});
   const result=s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}));
   if(mode==='normal'){expect((await result).state).toBe('synced');expect(events).toEqual([]);}
   else{await expect(result).rejects.toThrow('Provider registry unavailable');expect(reads).toBe(1);expect(s.provider.read).not.toHaveBeenCalled();expect(events).toEqual([{site:'snapshot-check',kind:mode==='throw'?'unexpected':'registry-unavailable'}]);expect(JSON.stringify(events)).not.toContain('PRIVATE');}
  }finally{await s.stop();}
 });
});


/** Match native single-valued RDF SELECT projection, without changing persisted rows. */
function projectNativeOptionals(s:Awaited<ReturnType<typeof setup>>,absence:null|undefined){
 const fields=new Map<string,readonly string[]>([
  [Session.shape.id,['syncCheckpoint','providerRegistrationMode']],
  [SessionReminderAudience.shape.id,['health','lastCompleteAt','coverageRevision']],
  [SessionProviderRegistrant.shape.id,['present','completedObservationRevision']],
  [NotificationDestination.shape.id,['platform','revokedAt']],
 ]),seen=new Set<string>(),select=s.f.ds.selectQuery.bind(s.f.ds);
 s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
  const result=await select(query),shape=query.toJSON().shape;
  const project=(row:unknown)=>{
   if(!row||typeof row!=='object'||Array.isArray(row))return row;
   const copied={...row};
   for(const key of fields.get(shape)??[]){if(Reflect.get(row,key)===undefined){Object.defineProperty(copied,key,{value:absence,enumerable:true,writable:true,configurable:true});seen.add(shape+':'+key);}}
   return copied;
  };
  return Array.isArray(result)?result.map(project):project(result);
 };
 return seen;
}

describe('native optional RDF absence',()=>{
 it.each([null,undefined])('reconciles fresh audience and registrant create/confirm with %s projection',async absence=>{
  const s=await setup(),seen=projectNativeOptionals(s,absence),events:ProviderRegistryDiagnostic[]=[];
  try{
   const service=s.make(true,event=>{events.push(event);});
   expect((await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('synced');
   expect(events).toEqual([]);expect(s.provider.listRegistrants).toHaveBeenCalledOnce();
   for(const key of ['health','lastCompleteAt','coverageRevision'])expect(seen.has(SessionReminderAudience.shape.id+':'+key)).toBe(true);
   expect(seen.has(SessionProviderRegistrant.shape.id+':completedObservationRevision')).toBe(true);
   const rows=structuredClone(s.f.ds.all(SessionProviderRegistrant));expect(rows).toHaveLength(1);expect(rows[0].completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);
   expect((await s.run(()=>service.reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('synced');expect(s.f.ds.all(SessionProviderRegistrant)).toEqual(rows);
   expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);
   expect(seen.has(NotificationDestination.shape.id+':revokedAt')).toBe(true);
  }finally{await s.stop();}
 });
 it.each([['syncCheckpoint',null],['syncCheckpoint',undefined],['providerRegistrationMode',null],['providerRegistrationMode',undefined]] as const)('accepts absent optional Session %s (%s) without inventing readiness',async(key,absence)=>{
  const s=await setup(),events:ProviderRegistryDiagnostic[]=[];try{
   s.f.ds.all(Session)[0][key]=absence;projectNativeOptionals(s,absence);
   expect((await s.run(()=>s.make(true,event=>{events.push(event);}).reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('setup-required');
   expect(events).toEqual([]);expect(s.provider.read).not.toHaveBeenCalled();expect(s.provider.listRegistrants).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it.each([
  [Session,'syncCheckpoint',{}],[Session,'providerRegistrationMode','bogus'],
  [SessionReminderAudience,'health',''],[SessionReminderAudience,'lastCompleteAt','not-a-date'],[SessionReminderAudience,'coverageRevision','not-a-digest'],
 ] as const)('rejects malformed non-null %s.%s',async(shape,key,value)=>{
  const s=await setup();try{s.f.ds.all(shape)[0][key]=value;projectNativeOptionals(s,null);await expect(s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow('Provider registry unavailable');expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();}finally{await s.stop();}
 });
 it.each(['id','organizationId','applicationId','environmentId','branchId','session','audienceSource','enabled','revision'] as const)('rejects required audience %s null',async key=>{
  const s=await setup();try{
   projectNativeOptionals(s,null);const select=s.f.ds.selectQuery.bind(s.f.ds);
   s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const row=await select(query);return query.toJSON().shape===SessionReminderAudience.shape.id&&row?{...row,[key]:null}:row;};
   await expect(s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow();expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it('rejects a projected foreign scope even when all optional fields are validly absent',async()=>{
  const s=await setup();try{
   projectNativeOptionals(s,null);const select=s.f.ds.selectQuery.bind(s.f.ds);
   s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const row=await select(query);return query.toJSON().shape===SessionReminderAudience.shape.id&&row?{...row,organizationId:'foreign-synthetic'}:row;};
   await expect(s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow('access denied');expect(s.provider.read).not.toHaveBeenCalled();expect(s.registerDestination).not.toHaveBeenCalled();
  }finally{await s.stop();}
 });
 it.each([['present','yes'],['completedObservationRevision','bad-digest'],['recordedAt',null],['connection',null]] as const)('refuses malformed or required-null registrant %s during create confirmation',async(key,value)=>{
  const s=await setup();try{
   projectNativeOptionals(s,null);const select=s.f.ds.selectQuery.bind(s.f.ds);let injected=false;
   s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const row=await select(query);if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().one&&row){injected=true;return {...row,[key]:value};}return row;};
   const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));expect(result.state).toBe('repair-required');expect(injected).toBe(true);expect(s.f.ds.all(SessionProviderRegistrant)[0].completedObservationRevision).toBeUndefined();expect(s.f.ds.all(SessionReminderAudience)[0].health).not.toBe('synced');
  }finally{await s.stop();}
 });
});


it('preserves legacy registrant optional present absence through actual seal/open readback',async()=>{
 const s=await setup(),seen=projectNativeOptionals(s,null);try{
  const store=new MainProviderRegistryStore(s.boundary.binding,s.codec,s.f.coordinator,async()=>{},()=>instant);
  const input={connectionId,providerAccountId:'acct',sessionId:s.sessionId,occurrenceId:s.occurrenceId,providerRegistrantId:'legacy-synthetic',email,joinUrl};
  const sealed=await s.run(()=>store.seal(ctx,input));
  expect(seen.has(SessionProviderRegistrant.shape.id+':present')).toBe(true);expect(seen.has(SessionProviderRegistrant.shape.id+':completedObservationRevision')).toBe(true);
  expect(s.f.ds.all(SessionProviderRegistrant)[0].present).toBeUndefined();expect(s.f.ds.all(SessionProviderRegistrant)[0].completedObservationRevision).toBeUndefined();
  expect(await s.run(()=>store.open(ctx,{...sealed,connectionId,sessionId:s.sessionId,occurrenceId:s.occurrenceId,providerRegistrantId:input.providerRegistrantId}))).toEqual({email,joinUrl});
  expect(s.provider.listRegistrants).not.toHaveBeenCalled();
 }finally{await s.stop();}
});

async function addSecondOccurrence(s:Awaited<ReturnType<typeof setup>>){
 s.f.raw.occurrences.push({occurrence_id:'o2',start_time:'2026-12-08T01:00:00Z',duration:60});
 await s.f.sync.reconcile(ctx,{connectionId,providerSessionId:s.f.raw.id});
 const rows=s.f.ds.all(SessionOccurrence);
 expect(rows.map((row:{providerOccurrenceId:string})=>row.providerOccurrenceId).sort()).toEqual(['o1','o2']);
 return rows;
}
function page(ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string},providerRegistrantId:string){
 return {items:[{ref:{...ref,providerRegistrantId},email,state:'approved' as const,joinUrl}]};
}

describe('per-occurrence schedule completion',()=>{
 it('releases the schedule lock between two occurrences without repeating the series removal scan',async()=>{
  const s=await setup();try{
   await addSecondOccurrence(s);
   let active=0,maxActive=0;
   s.provider.listRegistrants.mockImplementation(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string})=>{active+=1;maxActive=Math.max(maxActive,active);await Promise.resolve();active-=1;return page(ref,ref.providerOccurrenceId==='o2'?'second':'first');});
   const run=s.f.coordinator.runSchedule.bind(s.f.coordinator);let depth=0,maxDepth=0,stamps=0,releasedBetween=false;
   s.f.coordinator.runSchedule=(paths,fn)=>run(paths,async()=>{depth+=1;maxDepth=Math.max(maxDepth,depth);try{return await fn();}finally{depth-=1;if(stamps===1&&depth===0)releasedBetween=true;}});
   const update=s.f.ds.updateQuery.bind(s.f.ds);
   s.f.ds.updateQuery=async(query:Parameters<typeof update>[0])=>{if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().data?.completedObservationRevision!==undefined){expect(depth).toBe(1);stamps+=1;}return update(query);};
   const select=s.f.ds.selectQuery.bind(s.f.ds);let seriesRegistrantReads=0;
   s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
    const request=query.toJSON();
    if(request.shape===SessionProviderRegistrant.shape.id&&!request.one&&!JSON.stringify(request.where).includes('occurrence'))seriesRegistrantReads+=1;
    return select(query);
   };
   const published=s.f.events.length;
   const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));
   expect(result).toMatchObject({state:'synced',counts:{present:2,approved:2,missing:0}});
   expect(maxActive).toBe(1);expect(stamps).toBe(2);expect(releasedBetween).toBe(true);expect(maxDepth).toBe(1);
   // Match the full-series read count on the original two-occurrence flow.
   expect(seriesRegistrantReads).toBe(8);
   expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(2);
   expect(s.f.ds.all(SessionProviderRegistrant).every((row:{completedObservationRevision?:string})=>row.completedObservationRevision!==undefined&&/^[a-f0-9]{64}$/.test(row.completedObservationRevision))).toBe(true);
   expect(s.f.ds.all(SessionReminderAudience)[0].health).toBe('synced');
   expect(s.f.events.length).toBeGreaterThan(published);
  }finally{await s.stop();}
 });
 it('accepts an empty occurrence and a later removal only after the whole series completes',async()=>{
  const s=await setup();try{
   await addSecondOccurrence(s);
   s.provider.listRegistrants.mockImplementation(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string})=>ref.providerOccurrenceId==='o2'?{items:[]}:page(ref,'first'));
   expect((await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('synced');
   expect(s.f.ds.all(SessionProviderRegistrant)).toHaveLength(1);
   expect(s.provider.listRegistrants.mock.calls.map(call=>call[1]?.providerOccurrenceId).sort()).toEqual(['o1','o2']);
   s.provider.listRegistrants.mockImplementation(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string})=>page(ref,ref.providerOccurrenceId==='o2'?'second':'first'));
   expect((await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).state).toBe('synced');
   const kept=s.f.ds.all(SessionProviderRegistrant).find((row:{providerRegistrantId:string})=>row.providerRegistrantId==='first');
   expect(kept?.completedObservationRevision).toMatch(/^[a-f0-9]{64}$/);
   s.provider.listRegistrants.mockImplementation(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string})=>ref.providerOccurrenceId==='o2'?{items:[]}:page(ref,'first'));
   const result=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));
   expect(result).toMatchObject({state:'synced',counts:{present:1,missing:1}});
   const rows=s.f.ds.all(SessionProviderRegistrant);
   expect(rows.find((row:{providerRegistrantId:string})=>row.providerRegistrantId==='first')).toMatchObject({present:true,completedObservationRevision:kept!.completedObservationRevision});
   expect(rows.find((row:{providerRegistrantId:string})=>row.providerRegistrantId==='second')).toMatchObject({present:false});
   expect(s.f.ds.all(SessionReminderAudience)[0].health).toBe('synced');
  }finally{await s.stop();}
 });
 it('keeps delivery suppressed when the second occurrence fails or the snapshot changes after the first group',async()=>{
  const s=await setup();try{
   await addSecondOccurrence(s);
   s.provider.listRegistrants.mockImplementation(async(_context:typeof ctx,ref:{connectionId:string;providerSessionId:string;providerOccurrenceId?:string})=>page(ref,ref.providerOccurrenceId==='o2'?'second':'first'));
   const update=s.f.ds.updateQuery.bind(s.f.ds);let stamps=0;
   s.f.ds.updateQuery=async(query:Parameters<typeof update>[0])=>{if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().data?.completedObservationRevision!==undefined&&++stamps===2)throw new Error('SECOND-GROUP');return update(query);};
   const published=s.f.events.length;
   const failed=await s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}));
   expect(failed.state).toBe('repair-required');
   expect(s.f.ds.all(SessionProviderRegistrant).filter((row:{completedObservationRevision?:string})=>row.completedObservationRevision)).toHaveLength(1);
   expect(s.f.ds.all(SessionReminderAudience)[0].health).not.toBe('synced');
   expect(s.f.events).toHaveLength(published);
   s.f.ds.updateQuery=update;stamps=0;
   s.f.ds.updateQuery=async(query:Parameters<typeof update>[0])=>{if(query.toJSON().shape===SessionProviderRegistrant.shape.id&&query.toJSON().data?.completedObservationRevision!==undefined&&++stamps===1)await SessionReminderAudience.update({revision:'late-revision'}).where(p=>p.equals({id:s.f.ds.all(SessionReminderAudience)[0].id})).exec(s.boundary.binding.dataset);return update(query);};
   const again=s.f.events.length;
   await expect(s.run(()=>s.make().reconcile(ctx,{sessionId:s.sessionId}))).rejects.toThrow();
   expect(s.f.ds.all(SessionReminderAudience)[0].revision).toBe('late-revision');
   expect(s.f.ds.all(SessionReminderAudience)[0].health).not.toBe('synced');
   expect(s.f.events).toHaveLength(again);
   expect(JSON.stringify(failed)).not.toContain('SECOND-GROUP');
  }finally{await s.stop();}
 });
});
