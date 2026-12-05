import {fixture as mainFixture} from './fixtures/main-dsl.js';
import {currentRead} from './fixtures/current-read.js';
import {describe,expect,it,vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {getPropertyShapes} from '@_linked/core/shapes/SHACL';
import {getShapeGraphs,setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {occurrenceToStorage,occurrenceFromStorage,instanceToStorage,Session,SessionOccurrence,SessionAppPolicy,SessionInstance,SessionProviderRegistrant,SessionReminderAudience,SessionReminderPolicy} from '../src/models.js';
import {SessionModelProvider} from '../src/backend/models.js';
const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'worker-a'};
const value={sessionId:'https://example.test/session/one',providerOccurrenceId:'90071992547409931234',startUtc:'2026-11-01T05:30:00.000Z',endUtc:'2026-11-01T06:30:00.000Z',timezone:'America/New_York',revision:'r2',state:'scheduled'};
describe('session graph models',()=>{
  it('host routing preserves the router table while standalone bindings retain named routes',()=>{
    const dataset={} as IDataset;
    setShapeGraphs(dataset,{'https://example.test/host/Shape':'https://example.test/host/graph/kept'});
    for(const applicationId of ['app-a','app-b'])new SessionModelProvider({dataset,dataRoot:'https://example.test/'+applicationId,
      scope:{...ctx,applicationId},graphRouting:'host',authorize:async()=>{}});
    expect(getShapeGraphs(dataset)).toEqual({'https://example.test/host/Shape':'https://example.test/host/graph/kept'});
    const standalone={} as IDataset;
    new SessionModelProvider({dataset:standalone,dataRoot:'https://example.test/standalone',scope:ctx,authorize:async()=>{}});
    expect(getShapeGraphs(standalone)[SessionOccurrence.shape.id]).toBe('https://example.test/standalone/graph/sessions');
  });
  it('roundTrip preserves UTC native Date, IANA time zone and exact provider ID across DST',()=>{
    const stored=occurrenceToStorage(ctx,value);
    expect(stored.startUtc).toBeInstanceOf(Date);
    expect(occurrenceFromStorage(stored)).toEqual(value);
    expect(stored.providerOccurrenceId).toBe('90071992547409931234');
    expect(()=>occurrenceToStorage(ctx,{...value,timezone:'Invalid/Zone'})).toThrow();
    expect(()=>occurrenceToStorage(ctx,{...value,endUtc:value.startUtc})).toThrow();
  });
  it('instanceMapping keeps separate actual UUIDs and attendance associations',()=>{
    const a=instanceToStorage(ctx,{occurrenceId:'occ-1',providerInstanceId:'uuid/one==',actualStart:value.startUtc});
    const b=instanceToStorage(ctx,{occurrenceId:'occ-1',providerInstanceId:'uuid/two==',actualStart:value.startUtc,actualEnd:value.endUtc});
    expect(a.providerInstanceId).not.toBe(b.providerInstanceId);
    expect(a.occurrence).toEqual(b.occurrence);
    expect(a.state).toBe('active');expect(b.state).toBe('ended');
    expect(getPropertyShapes(SessionInstance.shape).map(p=>p.label)).toContain('providerInstanceId');
  });
  it('policies and relationships are queryable without decoding provider payloads',()=>{
    expect(getPropertyShapes(SessionAppPolicy.shape).map(p=>p.label)).toEqual(expect.arrayContaining(['allowedIdentityRoutes','joinEarlyMinutes','requireRecordingConsent']));
    const query=JSON.stringify(SessionOccurrence.selectAll().where(p=>p.timezone.equals('America/New_York')).toJSON());
    expect(query).toContain('timezone');expect(query).toContain('America/New_York');
  });
  it('tenantBinding scopes every named query and denies a foreign host context before storage',async()=>{
    const selectQuery=vi.fn(async(_query:unknown)=>[]);const authorize=vi.fn(async()=>{});
    const provider=new SessionModelProvider({dataset:{readQuery:currentRead(selectQuery)} as unknown as IDataset,dataRoot:'https://example.test/data',scope:ctx,authorize});
    await provider.occurrences(ctx);await provider.attendance(ctx,'instance-a');
    for(const call of selectQuery.mock.calls){
      const query=JSON.stringify(call[0]);
      for(const field of ['org-a','app-a','test','main'])expect(query).toContain(field);
    }
    await expect(provider.occurrences({...ctx,organizationId:'org-b'})).rejects.toThrow('access denied');
    expect(selectQuery).toHaveBeenCalledTimes(2);
  });
  it('private registrant and audience shapes use the sessions graph and stay out of named reads',async()=>{
    const standalone={} as IDataset;
    new SessionModelProvider({dataset:standalone,dataRoot:'https://example.test/standalone',scope:ctx,authorize:async()=>{}});
    const graphs=getShapeGraphs(standalone);
    expect(graphs[SessionProviderRegistrant.shape.id]).toBe('https://example.test/standalone/graph/sessions');
    expect(graphs[SessionReminderAudience.shape.id]).toBe(graphs[SessionOccurrence.shape.id]);
    expect(getPropertyShapes(SessionReminderPolicy.shape).map(p=>p.label)).toContain('staleData');
    expect(getPropertyShapes(SessionProviderRegistrant.shape).map(p=>p.label)).toEqual(expect.arrayContaining(['encryptedRegistrant','personId','aliasId','dataRevision']));
    const audience=SessionReminderAudience.select(p=>[p.audienceSource]).where(p=>p.audienceSource.equals('provider-registry'));
    expect(audience.toJSON()).toEqual(expect.objectContaining({fields:['audienceSource'],where:{audienceSource:'provider-registry'}}));
    expect(getPropertyShapes(SessionReminderAudience.shape).find(p=>p.label==='audienceSource')?.path).toMatchObject({id:'https://linked.cm/ont/sessions/source'});
    expect(()=>SessionReminderAudience.select(p=>[Reflect.get(p,'source')]).toJSON()).toThrow('SessionReminderAudience.source is accessed in a query, but it does not have a @linkedProperty decorator');
    const selectQuery=vi.fn(async(_query:unknown)=>[]);
    const provider=new SessionModelProvider({dataset:{readQuery:currentRead(selectQuery)} as unknown as IDataset,dataRoot:'https://example.test/data',scope:ctx,authorize:async candidate=>{if(candidate.actorId!==ctx.actorId)throw new Error('access denied');}});
    await provider.occurrences(ctx);await provider.connection(ctx,'https://example.test/connection');await provider.policies(ctx);
    const serialized=selectQuery.mock.calls.map(call=>JSON.stringify(call[0])).join('\n');
    expect(serialized).not.toContain(SessionProviderRegistrant.shape.id);
    expect(serialized).not.toContain(SessionReminderAudience.shape.id);
    expect(serialized).not.toContain('encryptedRegistrant');
    await expect(provider.occurrences({...ctx,actorId:'forged'})).rejects.toThrow('access denied');
    expect(selectQuery).toHaveBeenCalledTimes(3);
  });
});


it('represents explicit true and false presence while leaving old rows unobserved',async()=>{
  const property=getPropertyShapes(SessionProviderRegistrant.shape).find(value=>value.label==='present');
  expect(property?.path).toMatchObject({id:'https://linked.cm/ont/sessions/present'});
  expect(property?.minCount??0).toBe(0);
  expect(Reflect.get(property!,'defaultValue')).toBeUndefined();
  const f=mainFixture();
  for(const [id,presence] of [['legacy',undefined],['there',true],['absent',false]] as const)f.ds.seed(SessionProviderRegistrant,{id:'https://example.test/'+id,...ctx,state:'approved',...(presence===undefined?{}:{present:presence})});
  const rows=await SessionProviderRegistrant.selectAll().exec(f.binding.dataset);
  expect(rows.find(row=>row.id.endsWith('/legacy'))?.present).toBeUndefined();
  expect(rows.find(row=>row.id.endsWith('/there'))?.present).toBe(true);
  expect(rows.find(row=>row.id.endsWith('/absent'))?.present).toBe(false);
  expect(rows.filter(row=>row.present===false).map(row=>row.id)).toEqual(['https://example.test/absent']);
  expect(SessionProviderRegistrant.select(p=>[p.present]).toJSON()).toEqual(expect.objectContaining({fields:['present']}));
});

it('keeps semantic mode and completed coverage optional, separately queryable domain facts',async()=>{
 for(const [shape,label] of [[Session,'providerRegistrationMode'],[SessionReminderAudience,'coverageRevision']] as const){const property=getPropertyShapes(shape.shape).find(value=>value.label===label);expect(property?.path).toMatchObject({id:'https://linked.cm/ont/sessions/'+label});expect(property?.minCount??0).toBe(0);expect(Reflect.get(property!,'defaultValue')).toBeUndefined();}
 const f=mainFixture(),modes=['zoom:scheduled:v1','zoom:recurring:1:v1','zoom:recurring:2:v1','zoom:recurring:3:v1','unsupported:v1'] as const;f.ds.seed(Session,{id:'https://example.test/mode/legacy',...ctx});
 for(let index=0;index<modes.length;index+=1)f.ds.seed(Session,{id:'https://example.test/mode/'+index,...ctx,providerRegistrationMode:modes[index]});
 const rows=await Session.selectAll().exec(f.binding.dataset);expect(rows.find(row=>row.id.endsWith('/legacy'))?.providerRegistrationMode).toBeUndefined();for(let index=0;index<modes.length;index+=1)expect(rows.find(row=>row.id.endsWith('/'+index))?.providerRegistrationMode).toBe(modes[index]);
 f.ds.seed(SessionReminderAudience,{id:'https://example.test/coverage/legacy',...ctx,enabled:false,audienceSource:'provider-registry',revision:'selection'});f.ds.seed(SessionReminderAudience,{id:'https://example.test/coverage/complete',...ctx,enabled:false,audienceSource:'provider-registry',revision:'selection',coverageRevision:'a'.repeat(64)});
 const audiences=await SessionReminderAudience.selectAll().exec(f.binding.dataset);expect(audiences.find(row=>row.id.endsWith('/legacy'))?.coverageRevision).toBeUndefined();expect(audiences.find(row=>row.id.endsWith('/complete'))).toMatchObject({coverageRevision:'a'.repeat(64),revision:'selection',enabled:false});
 expect(Session.select(p=>[p.providerRegistrationMode]).toJSON()).toMatchObject({fields:['providerRegistrationMode']});expect(SessionReminderAudience.select(p=>[p.coverageRevision]).toJSON()).toMatchObject({fields:['coverageRevision']});
});


it('stores optional completed observation witness without inventing legacy completion',async()=>{
 const field=getPropertyShapes(SessionProviderRegistrant.shape).find(value=>value.label==='completedObservationRevision');expect(field?.path).toMatchObject({id:'https://linked.cm/ont/sessions/completedObservationRevision'});expect(field?.minCount??0).toBe(0);expect(Reflect.get(field!,'defaultValue')).toBeUndefined();
 const f=mainFixture();f.ds.seed(SessionProviderRegistrant,{id:'https://example.test/witness/legacy',...ctx,state:'approved',present:true});f.ds.seed(SessionProviderRegistrant,{id:'https://example.test/witness/complete',...ctx,state:'approved',present:true,revision:'domain',dataRevision:'payload',completedObservationRevision:'c'.repeat(64)});
 const rows=await SessionProviderRegistrant.selectAll().exec(f.binding.dataset);expect(rows.find(row=>row.id.endsWith('/legacy'))?.completedObservationRevision).toBeUndefined();expect(rows.find(row=>row.id.endsWith('/complete'))).toMatchObject({revision:'domain',dataRevision:'payload',completedObservationRevision:'c'.repeat(64)});expect(SessionProviderRegistrant.select(p=>[p.completedObservationRevision]).toJSON()).toMatchObject({fields:['completedObservationRevision']});
});
