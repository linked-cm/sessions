import {describe,it,expect,vi} from 'vitest';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {SimpleChannelRepository} from '@linked.cm/notifications/channels';
import {NotificationDestination,NotificationPreference} from '@linked.cm/notifications/models';
import {Session,SessionOccurrence,SessionProviderRegistrant,SessionConnection,sessionsModelShapes} from '../src/shapes/models.js';
import {createProviderRegistrySessionPort} from '../src/backend/main/registry.js';
import {createProviderRegistryRouting} from '../src/backend/main/registryRouting.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {createExecutionBoundary} from '../src/backend/host/boundary.js';
import {connectionId,ctx,fixture} from './fixtures/main-dsl.js';
const sessionId='https://test.example/routing-session',occurrenceId='https://test.example/routing-occurrence',email='private.route@example.test',joinUrl='https://join.example/route',prefix='urn:linked:sessions:provider-registry:';
async function setup(owned=false){
 const f=fixture();f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting-route',revision:'r'});f.ds.seed(SessionOccurrence,{id:occurrenceId,...ctx,session:{id:sessionId},providerOccurrenceId:'occ-route',revision:'r',state:'scheduled'});
 if(owned){const ds=f.binding.dataset;ds.dataRoot=()=>f.binding.dataRoot;setShapeGraphs(ds,Object.fromEntries(sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions'])));}
 const boundary=owned?createExecutionBoundary(f.binding,()=>true,()=>1794441600000):undefined,binding=boundary?.binding??f.binding;
 const codec=new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32).fill(7)});let allowed=true;const reauthorize=vi.fn(async()=>{if(!allowed)throw new Error('Denied');});
 const port=createProviderRegistrySessionPort({binding,codec,coordinator:f.coordinator,context:ctx,sessionId,reauthorize,now:()=>new Date('2026-11-12T00:00:00Z')});
 const observe=()=>port.observe({providerAccountId:'acct',occurrenceId,registrants:[{ref:{connectionId,providerSessionId:'meeting-route',providerOccurrenceId:'occ-route',providerRegistrantId:'registrant'},email,state:'approved' as const,joinUrl}]});
 const observations=await(boundary?boundary.run(ctx,observe):observe());
 const ordinaryAuthorizePerson=vi.fn(async()=>{}),ordinaryPrivateValue=vi.fn(async()=>({kind:'email' as const,address:'ordinary@example.test'}));let channels!:SimpleChannelRepository;let beforeRegister:undefined|(()=>void),afterRegister:undefined|(()=>void);
 const registerDestination=vi.fn(async(...args:Parameters<SimpleChannelRepository['registerDestination']>)=>{beforeRegister?.();const result=await channels.registerDestination(...args);afterRegister?.();return result;});
 const routing=createProviderRegistryRouting({binding,registerDestination,ordinaryAuthorizePerson,ordinaryPrivateValue,locale:'en'});
 channels=new SimpleChannelRepository({binding,authorizePerson:routing.authorizePerson,privateValue:routing.privateValue});
 return {f,boundary,codec,port,observations,routing,registerDestination,reauthorize,ordinaryAuthorizePerson,ordinaryPrivateValue,deny:()=>{allowed=false;},allow:()=>{allowed=true;},before:(fn:()=>void)=>{beforeRegister=fn;},after:(fn:()=>void)=>{afterRegister=fn;}};
}
describe('provider registry operational destination routing',()=>{
 it('registers stable typed email metadata through actual N without decrypting or exposing contacts',async()=>{
  const s=await setup();const open=vi.spyOn(s.codec,'open');await s.routing.ensure(ctx,s.observations,s.reauthorize);expect(open).not.toHaveBeenCalled();
  const rows=s.f.ds.all(NotificationDestination);expect(rows).toHaveLength(1);const row=rows[0];expect(row).toMatchObject({personId:s.observations[0]!.personId,channel:'email',privateDestinationReference:prefix+'email:v1:'+s.observations[0]!.aliasId,verified:true,enabled:true,permission:'granted',locale:'en'});
  expect(JSON.stringify(rows)).not.toContain(email);expect(JSON.stringify(rows)).not.toContain(joinUrl);
  await expect(s.routing.privateValue(ctx,row.privateDestinationReference)).rejects.toThrow();await expect(s.routing.authorizePerson(ctx,row.personId,'read')).rejects.toThrow();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();expect(s.ordinaryAuthorizePerson).not.toHaveBeenCalled();
 });
 it('preserves existing disabled, denied, revoked destination and preference bytes on refresh',async()=>{
  const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);const row=s.f.ds.all(NotificationDestination)[0];row.enabled=false;row.verified=false;row.permission='denied';row.locale='fr';row.revokedAt=new Date('2026-11-12T00:00:00Z');
  s.f.ds.seed(NotificationPreference,{id:'https://test.example/preference',...ctx,personId:row.personId,channel:'email',enabled:false,language:'es',permissionReference:'existing'});const destinations=structuredClone(s.f.ds.all(NotificationDestination)),preferences=structuredClone(s.f.ds.all(NotificationPreference));s.registerDestination.mockClear();
  await s.routing.ensure(ctx,s.observations,s.reauthorize);expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(NotificationDestination)).toEqual(destinations);expect(s.f.ds.all(NotificationPreference)).toEqual(preferences);
 });
 it('never delegates reserved unknown or missing registry references while ordinary identities remain ordinary',async()=>{
  const s=await setup();for(const reference of [prefix+'email:v2:'+s.observations[0]!.aliasId,prefix+'broken',prefix+'email:v1:not-a-digest'])await expect(s.routing.privateValue(ctx,reference)).rejects.toThrow();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();
  await s.routing.authorizePerson(ctx,'f'.repeat(64),'read');expect(s.ordinaryAuthorizePerson).toHaveBeenCalledTimes(1);expect(await s.routing.privateValue(ctx,'ordinary-reference')).toEqual({kind:'email',address:'ordinary@example.test'});
  await s.routing.ensure(ctx,s.observations,s.reauthorize);s.f.ds.all(SessionProviderRegistrant).splice(0);await expect(s.routing.authorizePerson(ctx,s.observations[0]!.personId,'write')).rejects.toThrow();expect(s.ordinaryAuthorizePerson).toHaveBeenCalledTimes(1);
 });
 it('fails closed on a legacy reference without rekeying an existing destination',async()=>{
  const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);const row=s.f.ds.all(NotificationDestination)[0];row.privateDestinationReference='legacy-private-reference';const before=structuredClone(row);s.registerDestination.mockClear();
  await expect(s.routing.ensure(ctx,s.observations,s.reauthorize)).rejects.toThrow();expect(s.f.ds.all(NotificationDestination)).toEqual([before]);expect(s.registerDestination).not.toHaveBeenCalled();await expect(s.routing.privateValue(ctx,'legacy-private-reference')).rejects.toThrow();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();
 });
 it('accepts a confirmed coherent registration race by typed reread rather than foreign error text',async()=>{
  const s=await setup();s.after(()=>{throw Object.assign(new Error('PRIVATE-RACE'),{cause:'PRIVATE-RACE'});});await s.routing.ensure(ctx,s.observations,s.reauthorize);expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);
 });
 it('rechecks exact setup authorization inside N before its write',async()=>{
  const s=await setup();s.before(s.deny);await expect(s.routing.ensure(ctx,s.observations,s.reauthorize)).rejects.toThrow();expect(s.f.ds.all(NotificationDestination)).toHaveLength(0);s.before(()=>{});s.allow();await s.routing.ensure(ctx,s.observations,s.reauthorize);expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);
 });
});

describe('routing finite snapshots',()=>{
 it.each(['array','date','context','observation','normal'] as const)('copies producer metadata without private error echo (%s)',async fault=>{
  const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);const before=structuredClone(s.f.ds.all(NotificationDestination)),select=s.f.ds.selectQuery.bind(s.f.ds),foreign=Object.assign(new Error('PRIVATE-ROUTING-PROBE'),{cause:'PRIVATE-ROUTING-PROBE'});
  s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(query.toJSON().shape===NotificationDestination.shape.id&&Array.isArray(result)&&result.length){if(fault==='array')Object.defineProperty(result,0,{get(){throw foreign;}});if(fault==='date'){const date=new Date('2026-11-12T00:00:00Z');Object.defineProperty(date,'getTime',{value(){throw foreign;}});result[0].revokedAt=date;}}return result;};
  const context={...ctx},observation={...s.observations[0]!};if(fault==='context')Object.defineProperty(context,'actorId',{get(){throw foreign;}});if(fault==='observation')Object.defineProperty(observation,'revision',{get(){throw foreign;}});
  const result=s.routing.ensure(context,[observation],s.reauthorize);if(fault==='normal')await expect(result).resolves.toBeUndefined();else{const error=await result.then(()=>undefined,(value:unknown)=>value);expect(error).toBeInstanceOf(Error);expect(error).not.toBe(foreign);expect((error as Error).message).not.toContain('PRIVATE-ROUTING-PROBE');expect(Reflect.get(error as object,'cause')).toBeUndefined();}
  expect(s.f.ds.all(NotificationDestination)).toEqual(before);
 });
});

describe('actual N metadata admission boundary',()=>{
 it.each([false,true])('uses current grants after the final setup authorization (revoke=%s)',async revoke=>{
  const s=await setup(true),select=s.f.ds.selectQuery.bind(s.f.ds);let inside=false,readConnection=false,revoked=false;s.before(()=>{inside=true;});
  s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(inside&&query.toJSON().shape===SessionConnection.shape.id)readConnection=true;return result;};
  const reauthorize=async()=>{if(revoke&&inside&&readConnection){revoked=true;s.f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId).grantedApplicationIds=[];}};
  try{const result=s.boundary!.run(ctx,()=>s.routing.ensure(ctx,s.observations,reauthorize));if(revoke){await expect(result).rejects.toThrow();expect(revoked).toBe(true);expect(s.f.ds.all(NotificationDestination)).toHaveLength(0);}else{await expect(result).resolves.toBeUndefined();expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);}}finally{s.boundary!.beginStop();await s.boundary!.drain();s.boundary!.release();}
 });
 it('allows admitted opaque metadata when a grant changes in N later lookup, with generic private access still refused',async()=>{
  const s=await setup(true),select=s.f.ds.selectQuery.bind(s.f.ds);let inside=false,revoked=false;s.before(()=>{inside=true;});s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(inside&&query.toJSON().shape===NotificationDestination.shape.id&&query.toJSON().one){revoked=true;s.f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId).grantedApplicationIds=[];}return result;};
  try{await s.boundary!.run(ctx,()=>s.routing.ensure(ctx,s.observations,s.reauthorize));expect(revoked).toBe(true);expect(s.f.ds.all(NotificationDestination)).toHaveLength(1);await expect(s.boundary!.run(ctx,()=>s.routing.privateValue(ctx,prefix+'email:v1:'+s.observations[0]!.aliasId))).rejects.toThrow();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();}finally{s.boundary!.beginStop();await s.boundary!.drain();s.boundary!.release();}
 });
});


describe('registry guards without configured metadata locale',()=>{
 it('refuses setup and generic registry private access without an implicit locale',async()=>{const s=await setup(),routing=createProviderRegistryRouting({binding:s.f.binding,registerDestination:s.registerDestination,ordinaryAuthorizePerson:s.ordinaryAuthorizePerson,ordinaryPrivateValue:s.ordinaryPrivateValue});await expect(routing.ensure(ctx,s.observations,s.reauthorize)).rejects.toThrow();expect(s.registerDestination).not.toHaveBeenCalled();expect(s.f.ds.all(NotificationDestination)).toHaveLength(0);await expect(routing.authorizePerson(ctx,s.observations[0]!.personId,'read')).rejects.toThrow();for(const ref of [prefix+'email:v1:'+s.observations[0]!.aliasId,prefix+'email:v99:unknown'])await expect(routing.privateValue(ctx,ref)).rejects.toThrow();expect(s.ordinaryAuthorizePerson).not.toHaveBeenCalled();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();});
 it('preserves known typed metadata guards after config removal while ordinary routes still delegate',async()=>{const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);const row=structuredClone(s.f.ds.all(NotificationDestination)[0]);s.f.ds.all(SessionProviderRegistrant).splice(0);const routing=createProviderRegistryRouting({binding:s.f.binding,registerDestination:s.registerDestination,ordinaryAuthorizePerson:s.ordinaryAuthorizePerson,ordinaryPrivateValue:s.ordinaryPrivateValue});await expect(routing.authorizePerson(ctx,row.personId,'write')).rejects.toThrow();await expect(routing.privateValue(ctx,row.privateDestinationReference)).rejects.toThrow();expect(s.ordinaryAuthorizePerson).not.toHaveBeenCalled();expect(s.ordinaryPrivateValue).not.toHaveBeenCalled();await routing.authorizePerson(ctx,'f'.repeat(64),'read');expect(s.ordinaryAuthorizePerson).toHaveBeenCalledTimes(1);await expect(routing.privateValue(ctx,'ordinary-reference')).resolves.toEqual({kind:'email',address:'ordinary@example.test'});expect(s.f.ds.all(NotificationDestination)).toEqual([row]);});
});


describe('native optional destination and registrant projection',()=>{
 it.each([null,undefined])('accepts native absence without changing stored metadata (%s)',async absence=>{
  const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);
  const before=structuredClone([...s.f.ds.rows]),select=s.f.ds.selectQuery.bind(s.f.ds),seen=new Set<string>();s.registerDestination.mockClear();let missingPresent=false;
  s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{
   const result=await select(query),shape=query.toJSON().shape;
   const copy=(value:unknown)=>{if(!value||typeof value!=='object'||Array.isArray(value))return value;const row={...value};for(const key of shape===NotificationDestination.shape.id?['platform','revokedAt']:shape===SessionProviderRegistrant.shape.id&&missingPresent?['present']:[]){Object.defineProperty(row,key,{value:absence,enumerable:true});seen.add(key);}return row;};
   return Array.isArray(result)?result.map(copy):copy(result);
  };
  await s.routing.ensure(ctx,s.observations,s.reauthorize);expect([...seen].sort()).toEqual(['platform','revokedAt']);
  missingPresent=true;await expect(s.routing.ensure(ctx,s.observations,s.reauthorize)).rejects.toThrow('Provider registry metadata refused');expect(seen.has('present')).toBe(true);
  expect(s.registerDestination).not.toHaveBeenCalled();expect([...s.f.ds.rows]).toEqual(before);
 });
 it.each([['platform',false],['revokedAt','bad'],['revokedAt',new Date(NaN)],['present','true']] as const)('rejects malformed present native %s',async(key,value)=>{
  const s=await setup();await s.routing.ensure(ctx,s.observations,s.reauthorize);const before=structuredClone([...s.f.ds.rows]),select=s.f.ds.selectQuery.bind(s.f.ds);s.registerDestination.mockClear();
  s.f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query),target=key==='present'?SessionProviderRegistrant:NotificationDestination;const copy=(row:unknown)=>row&&typeof row==='object'&&!Array.isArray(row)?{...row,[key]:value}:row;return query.toJSON().shape===target.shape.id?(Array.isArray(result)?result.map(copy):copy(result)):result;};
  await expect(s.routing.ensure(ctx,s.observations,s.reauthorize)).rejects.toThrow();expect(s.registerDestination).not.toHaveBeenCalled();expect([...s.f.ds.rows]).toEqual(before);
 });
});
