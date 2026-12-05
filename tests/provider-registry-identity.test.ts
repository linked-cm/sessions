import {createHash} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import {providerRegistryPrivateAad,providerRegistryCompletedObservationRevision} from '../src/backend/main/registryIdentity.js';
import {providerRosterWitness} from '../src/backend/main/registry.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
const scope={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main' as const};
const identity={connectionId:'https://test.example/connection',providerAccountId:'account-a',sessionId:'https://test.example/session',occurrenceId:'https://test.example/occurrence',providerRegistrantId:'registrant-a',personId:'person-a',aliasId:'alias-a'};
const observation={...identity,id:'https://test.example/row',dataRevision:'payload-v1',revision:'domain-v1',state:'approved',present:true as const,providerSessionId:'90071992547409931234',providerOccurrenceId:'zoom-occurrence-a'};
// Independent PRE-EXTRACTION literal formats, not calls to another product helper.
const oldAad=(s=scope,i=identity)=>JSON.stringify(['provider-registrant-private',s.organizationId,s.applicationId,s.environmentId,'main',i.connectionId,i.providerAccountId,i.sessionId,i.occurrenceId,i.personId,i.aliasId,i.providerRegistrantId,'email-name-join']);
const oldWitness=(o:Omit<typeof observation,'providerOccurrenceId'>&{providerOccurrenceId?:string}=observation)=>createHash('sha256').update(JSON.stringify(['provider-registry-completed-observation:v1',o.id,scope.organizationId,scope.applicationId,scope.environmentId,'main',o.connectionId,o.sessionId,o.occurrenceId,o.providerAccountId,o.providerRegistrantId,o.personId,o.aliasId,o.dataRevision,o.revision,o.state,true,o.providerSessionId,o.providerOccurrenceId===undefined?null:o.providerOccurrenceId])).digest('hex');
function finite(action:()=>unknown){let result:unknown;try{action();}catch(error){result=error;}expect(result).toBeInstanceOf(Error);expect((result as Error).message).toBe('Provider registry identity unavailable');expect((result as Error).cause).toBeUndefined();expect((result as Error).message).not.toContain('PRIVATE');}
describe('byte-identical private provider registry identity helpers',()=>{
 it('retains exact old AAD bytes and decrypts old ciphertext without migration or normalization',()=>{const i={...identity,providerRegistrantId:' registrant/with \"quotes\" and unicode Î± '},codec=new ZoomPrivateCodec({activeKeyId:'test-only',readKey:()=>new Uint8Array(32).fill(7)}),secret={email:'private.identity@example.test',name:'Synthetic',joinUrl:'https://zoom.us/j/123?tk=private-test'},old=oldAad(scope,i),ciphertext=codec.seal(secret,old);expect(providerRegistryPrivateAad(scope,i)).toBe(old);expect(codec.open(ciphertext,providerRegistryPrivateAad(scope,i))).toEqual(secret);expect(()=>codec.open(ciphertext,providerRegistryPrivateAad(scope,{...i,providerAccountId:'other'}))).toThrow();});
 it('retains exact recurring witness bytes with no key/history/version change',()=>{expect(providerRegistryCompletedObservationRevision(scope,observation)).toBe(oldWitness());expect(providerRegistryCompletedObservationRevision(scope,observation)).toMatch(/^[a-f0-9]{64}$/);});
 it('encodes genuine scheduled omission as null, distinct from every explicit provider reference',()=>{const {providerOccurrenceId,...single}=observation;expect(providerRegistryCompletedObservationRevision(scope,single)).toBe(oldWitness(single));expect(providerRegistryCompletedObservationRevision(scope,single)).not.toBe(providerRegistryCompletedObservationRevision(scope,{...single,providerOccurrenceId:'single'}));expect(providerRegistryCompletedObservationRevision(scope,single)).not.toBe(providerRegistryCompletedObservationRevision(scope,observation));});
 it('retains prior cancellation identity independently of current mode/cancellation/time/title',()=>{const {providerOccurrenceId,...single}=observation,prior=providerRegistryCompletedObservationRevision(scope,single),current={...single,providerRegistrationMode:'unsupported:v1',cancelled:true,title:'new title',recordedAt:new Date('2026-11-12T01:00:00Z'),startUtc:'2027-01-01T00:00:00Z',completedObservationRevision:'not-a-hash-input'};expect(providerRegistryCompletedObservationRevision(scope,current)).toBe(prior);});
 it('changes proof for each bound account/placement/mapping/row/data/domain/status field but not source metadata',()=>{const original=providerRegistryCompletedObservationRevision(scope,observation);for(const key of ['connectionId','providerAccountId','sessionId','occurrenceId','providerRegistrantId','personId','aliasId','id','dataRevision','revision','state','providerSessionId','providerOccurrenceId'] as const)expect(providerRegistryCompletedObservationRevision(scope,{...observation,[key]:observation[key]+'-changed'}),key).not.toBe(original);for(const key of ['organizationId','applicationId','environmentId'] as const)expect(providerRegistryCompletedObservationRevision({...scope,[key]:scope[key]+'-changed'},observation),key).not.toBe(original);});
 it.each(['aad','witness'] as const)('reads every known %s input exactly once and ignores unknown private getters',kind=>{const counts=new Map<string,number>(),source=kind==='aad'?identity:observation,copy=Object.fromEntries(Object.entries(source).map(([key,value])=>[key,undefined]));for(const [key,value]of Object.entries(source))Object.defineProperty(copy,key,{enumerable:true,get(){const count=(counts.get(key)??0)+1;counts.set(key,count);if(count>1)throw new Error('PRIVATE-SECOND-READ');return value;}});Object.defineProperty(copy,'privateExtra',{get(){throw new Error('PRIVATE-UNKNOWN');}});const scopeCounts=new Map<string,number>(),scoped=Object.fromEntries(Object.entries(scope).map(([key,value])=>[key,undefined]));for(const [key,value]of Object.entries(scope))Object.defineProperty(scoped,key,{get(){const count=(scopeCounts.get(key)??0)+1;scopeCounts.set(key,count);if(count>1)throw new Error('PRIVATE-SCOPE-SECOND');return value;}});const result=kind==='aad'?providerRegistryPrivateAad(scoped as never,copy as never):providerRegistryCompletedObservationRevision(scoped as never,copy as never);expect(result).toBe(kind==='aad'?oldAad():oldWitness());for(const count of counts.values())expect(count).toBe(1);expect(counts.size).toBe(Object.keys(source).length);for(const count of scopeCounts.values())expect(count).toBe(1);expect(scopeCounts.size).toBe(4);});
 it.each(['aad','witness'] as const)('canonicalizes malformed and throwing %s inputs into fresh finite errors',kind=>{const run=(s:unknown,i:unknown)=>kind==='aad'?providerRegistryPrivateAad(s as never,i as never):providerRegistryCompletedObservationRevision(s as never,i as never),source=kind==='aad'?identity:observation;for(const invalid of [undefined,null,false,0,{},'wrong'])finite(()=>run(invalid,source));for(const invalid of [undefined,null,false,0,{},'wrong'])finite(()=>run(scope,invalid));for(const key of Object.keys(scope))finite(()=>run({...scope,[key]:key==='branchId'?'draft':''},source));for(const key of Object.keys(source))finite(()=>run(scope,{...source,[key]:key==='present'?false:''}));for(const key of ['organizationId','connectionId']){const poison=Object.assign(new Error('PRIVATE-GETTER'),{cause:'PRIVATE-CAUSE'}),s={...scope},i={...source};Object.defineProperty(key==='organizationId'?s:i,key,{get(){throw poison;}});let result:unknown;try{run(s,i);}catch(error){result=error;}expect(result).not.toBe(poison);finite(()=>run(s,i));}});
});

describe('private complete-roster witness',()=>{
 const ctx={...scope,actorId:'owner'};
 const codec=new ZoomPrivateCodec({activeKeyId:'current',readKey:(id)=>new Uint8Array(32).fill(id==='current'?7:9)});
 const first={ref:{connectionId:identity.connectionId,providerSessionId:observation.providerSessionId,
   providerOccurrenceId:observation.providerOccurrenceId,providerRegistrantId:identity.providerRegistrantId},
   state:'approved' as const,email:'one@example.test',joinUrl:'https://zoom.us/j/123?tk=first'};
 const second={...first,ref:{...first.ref,providerRegistrantId:'registrant-b'},email:'two@example.test'};
 const roster={connectionId:identity.connectionId,sessionId:identity.sessionId,providerSessionId:observation.providerSessionId,
   providerAccountId:identity.providerAccountId,occurrenceId:identity.occurrenceId,
   occurrenceRevision:'schedule-1',audienceRevision:'audience-1',coverageRevision:'a'.repeat(64),registrants:[first,second]};
 it('keeps the witness stable across order, duplicate identical rows, actor and restart',()=>{
  const saved=providerRosterWitness(ctx,codec,roster);
  const restarted=new ZoomPrivateCodec(codec.keyring);
  expect(providerRosterWitness({...ctx,actorId:'worker'},restarted,{...roster,registrants:[second,first,second]})).toEqual(saved);
  expect(saved).toEqual({scheme:'zoom-roster-hmac-v1',keyId:'current',digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(JSON.stringify(saved)).not.toMatch(/@|zoom\.us|tk=|registrant-a/);
  expect(providerRosterWitness(ctx,restarted,roster,'retained').digest).not.toBe(saved.digest);
 });
 it('changes evidence for withdrawal, new registration, email, link and approval state',()=>{
  const original=providerRosterWitness(ctx,codec,roster).digest;
  const {joinUrl:omitted,...withoutLink}=first;
  expect(omitted).toContain('tk=');
  for(const registrants of [
   [first], [first,second,{...second,ref:{...second.ref,providerRegistrantId:'registrant-c'}}],
   [{...first,email:'different@example.test'},second], [withoutLink,second],
   [{...first,joinUrl:'https://zoom.us/j/123?tk=changed'},second], [{...first,state:'cancelled' as const},second],
  ])expect(providerRosterWitness(ctx,codec,{...roster,registrants}).digest).not.toBe(original);
  expect(()=>providerRosterWitness(ctx,codec,{...roster,registrants:[first,{...first,email:'conflict@example.test'}]}))
    .toThrow('Provider registrant binding refused');
 });
 it('binds placement and schedule even for an empty roster, and rejects foreign provider rows',()=>{
  const empty={...roster,registrants:[]};
  const original=providerRosterWitness(ctx,codec,empty).digest;
  for(const key of ['connectionId','sessionId','providerSessionId','providerAccountId','occurrenceId','occurrenceRevision','audienceRevision','coverageRevision'] as const){
   expect(providerRosterWitness(ctx,codec,{...empty,[key]:'other'}).digest,key).not.toBe(original);
  }
  expect(providerRosterWitness({...ctx,applicationId:'another-app'},codec,empty).digest).not.toBe(original);
  expect(()=>providerRosterWitness(ctx,codec,{...roster,providerSessionId:'another-meeting'})).toThrow('Provider registrant binding refused');
 });
});
