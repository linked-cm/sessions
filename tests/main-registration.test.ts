import {describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import type {AuthorizedMainContext as RuntimeContext} from '../src/contracts/runtime.js';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {SessionProcessCoordinator} from '../src/backend/main/context.js';
import type {WorkflowRegistrationRepository as RegistrationRepository,WorkflowRegistrationRecord as RegistrationRecord} from '../src/backend/main/registrationTypes.js';
import type {ProviderOperation,ProviderRegistration,ProviderRegistrationInput,ProviderRegistrationRef,SessionProvider} from '../src/contracts/provider.js';
import type {RegistrationIdentityPolicy} from '../src/contracts/identity.js';
import {MainRegistrationService as RegistrationService} from '../src/backend/main/registration.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import type {RegistrationAccount,RegistrationPolicy,RegistrationPreviewRecord,RegistrationTarget} from '../src/backend/registration/types.js';
import {canonicalMeeting,conflict,denied,digest} from '../src/backend/registration/values.js';
import {nonZoomProvider} from './fixtures/provider.js';

const ctx:RuntimeContext={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'account-a'};
const ref={applicationId:'app-a',occurrenceId:'occ-1'};
const clone=<T>(value:T):T=>structuredClone(value);
/** Marker-free unit persistence fixture. Real private graph/process persistence is an IS gate. */
class UnitRepository implements RegistrationRepository {
  rows=new Map<string,RegistrationRecord>();previews=new Map<string,RegistrationPreviewRecord>();
  bindings=new Map<string,string>();
  policyValue:RegistrationPolicy={id:'policy',revision:'policy-1',allowedRoutes:['webid-email','account-email','user-provided'],
    defaultRoute:'account-email',requireRecordingConsent:false,publication:'public'};
  state='scheduled';
  scheduleOffset=0;
  joinHeld=false;
  constructor(readonly now:()=>Date){}
  private check(c:RuntimeContext){if(c.organizationId!==ctx.organizationId||c.applicationId!==ctx.applicationId||c.environmentId!==ctx.environmentId)throw denied();}
  id(c:RuntimeContext,kind:string,key:string){this.check(c);return 'https://example.test/registration/'+kind+'/'+digest(key);}
  async target(c:RuntimeContext,r:typeof ref,coverage:'series'|'occurrence'):Promise<RegistrationTarget>{
    this.check(c);if(r.applicationId!==c.applicationId||!['occ-1','occ-2','alias-1'].includes(r.occurrenceId))throw denied();
    const providerOccurrenceId=r.occurrenceId==='occ-2'?'two':'one';
    const scheduled=(value:string)=>{
      return this.scheduleOffset?new Date(Date.parse(value)+this.scheduleOffset).toISOString():value;
    };
    return {sessionId:r.occurrenceId==='alias-1'?'session-alias':'session-a',occurrenceId:r.occurrenceId,
      ref:{connectionId:'connection-a',providerSessionId:'90071992547409931234',...(coverage==='occurrence'?{providerOccurrenceId}:{})},
      coveredOccurrenceIds:coverage==='series'?['occ-1','occ-2','alias-1']:providerOccurrenceId==='one'?['occ-1','alias-1']:['occ-2'],
      coverageKeys:coverage==='series'?['*']:[providerOccurrenceId],scope:coverage,state:this.state,
      startsAt:scheduled('2026-11-01T19:00:00Z'),endsAt:scheduled('2026-11-01T20:00:00Z')};
  }
  async policy(c:RuntimeContext){this.check(c);return clone(this.policyValue);}
  async joinScheduleHeld(c:RuntimeContext){this.check(c);return this.joinHeld;}
  async read(c:RuntimeContext,id:string){this.check(c);const row=this.rows.get(id);return row?clone(row):null;}
  async list(c:RuntimeContext,_t:RegistrationTarget,person:string){this.check(c);return [...this.rows.values()].filter(r=>r.personId===person).map(clone);}
  async create(_c:RuntimeContext,row:RegistrationRecord){if(this.rows.has(row.id))throw conflict('duplicate');this.rows.set(row.id,clone(row));return clone(row);}
  async save(_c:RuntimeContext,before:RegistrationRecord,next:RegistrationRecord){if(this.rows.get(before.id)?.revision!==before.revision)throw conflict('stale');this.rows.set(next.id,clone(next));return clone(next);}
  async preview(_c:RuntimeContext,p:RegistrationPreviewRecord){this.previews.set(p.id,clone(p));}
  async readPreview(c:RuntimeContext,id:string){this.check(c);const p=this.previews.get(id);return p?.actorId===c.actorId?clone(p):null;}
  async consumePreview(_c:RuntimeContext,p:RegistrationPreviewRecord,op:string){
    const current=this.previews.get(p.id);
    if(!current||current.used||Date.parse(current.expiresAt)<=this.now().getTime()||this.rows.get(p.registrationId)?.revision!==p.registrationRevision)return false;
    this.previews.set(p.id,{...current,used:true,operationId:op});return true;
  }
  async bindProvider(_c:RuntimeContext,t:RegistrationTarget,row:RegistrationRecord,id:string){
    const key=canonicalMeeting(t)+'|'+id,owner=this.bindings.get(key);
    if(owner&&owner!==row.personId)return false;this.bindings.set(key,row.personId);return true;
  }
}
class DefinitiveFailure extends Error{}
function fixture(){
  let clock=new Date('2026-11-01T18:00:00Z');
  let account:RegistrationAccount=Object.freeze({accountId:'account-a',personId:'person-a',displayName:'Example Person',storedEmail:'original@example.test'});
  const now=()=>new Date(clock),repo=new UnitRepository(now);
  const codec=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>new Uint8Array(32).fill(7)});
  let sequence=0,registerMode='normal',cancelMode='normal',forcedProviderId:string|undefined;
  const providerRows:ProviderRegistration[]=[],posts:ProviderRegistrationInput[]=[],cancels:ProviderRegistrationRef[]=[];
  const provider:SessionProvider={...nonZoomProvider(),
    listRegistrants:async(_c,r)=>({items:providerRows.filter(row=>row.state!=='cancelled'&&
      (!r.providerOccurrenceId||!row.ref.providerOccurrenceId||row.ref.providerOccurrenceId===r.providerOccurrenceId)).map(clone)}),
    register:async(_c,input):Promise<ProviderOperation<ProviderRegistration>>=>{
      posts.push(clone(input));if(registerMode==='definitive')throw new DefinitiveFailure();
      if(registerMode==='uncertain-empty')return {state:'uncertain',operationId:'lost-empty'};
      const id=forcedProviderId??'registrant-'+(++sequence),value:ProviderRegistration={ref:{...input.ref,providerRegistrantId:id},
        email:input.email,state:'approved',joinUrl:'https://zoom.example.test/private/'+id};
      providerRows.push(value);
      if(registerMode==='expire-lease')clock=new Date(clock.getTime()+121_000);
      return registerMode==='uncertain-created'?{state:'uncertain',operationId:'lost-created'}:{state:'confirmed',value};
    },
    cancelRegistration:async(_c,r)=>{
      cancels.push(clone(r));if(cancelMode==='definitive')throw new DefinitiveFailure();
      if(cancelMode==='uncertain-active')return {state:'uncertain',operationId:'cancel-active'};
      const row=providerRows.find(x=>x.ref.providerRegistrantId===r.providerRegistrantId);if(row)row.state='cancelled';
      return cancelMode==='uncertain-applied'?{state:'uncertain',operationId:'cancel-lost'}:{state:'confirmed',value:undefined};
    }};
  const generated=vi.fn(async()=>({mappingId:'mapping-a',address:'opaque@id.example.test'}));
  const accounts={current:vi.fn(async()=>account)},audience={authorize:vi.fn(async()=>{})};
  const claimVerifier={verify:vi.fn(async(_c:RuntimeContext,value:{proof:unknown})=>value.proof==='verified'?{evidenceReference:'trusted-evidence'}:null)};
  const coordinator=new SessionProcessCoordinator(),events:unknown[]=[];
  const binding={dataset:{} as IDataset,dataRoot:'https://example.test/data',scope:{organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main' as const},graphRouting:'host' as const,automationActorId:ctx.actorId,mainBranchId:'https://example.test/branches/main',executionBranchId:'https://example.test/branches/main',
    authorize:async(c:RuntimeContext)=>{if(c.actorId!==account.accountId||c.organizationId!==ctx.organizationId||c.applicationId!==ctx.applicationId||c.environmentId!==ctx.environmentId)throw denied();},verifyPrivateAccess:async()=>{}};
  const options={repository:repo,provider,accounts,generatedAddresses:{ensure:generated},codec,audience,coordinator,binding,publisher:{publish:async(_ctx:RuntimeContext,event:unknown)=>{events.push(event);}},previewMs:600_000,now,
    failureDisposition:(error:unknown)=>error instanceof DefinitiveFailure?'definitive' as const:'uncertain' as const,claimVerifier};
  const service=new RegistrationService(options);
  const register=(extra:Partial<Parameters<RegistrationService['register']>[2]>={})=>service.register(ctx,ref,{scope:'occurrence',idempotencyKey:'request-1',...extra});
  return {service,repo,codec,providerRows,posts,cancels,generated,accounts,audience,claimVerifier,options,register,now,
    account:()=>account,setAccount:(value:RegistrationAccount)=>{account=Object.freeze(value);},
    advance:(ms:number)=>{clock=new Date(clock.getTime()+ms);},
    registerMode:(mode:string)=>{registerMode=mode;},cancelMode:(mode:string)=>{cancelMode=mode;},forceProviderId:(id:string)=>{forcedProviderId=id;}};
}
async function approved(f:ReturnType<typeof fixture>){const result=await f.register();expect(result.state).toBe('approved');if(!('registrationId'in result))throw Error('No registration ID');return result.registrationId;}
describe('main-only provider-neutral registration',()=>{
 it.each([
  ['webid-email','opaque@id.example.test'],
  ['account-email','original@example.test'],
  ['user-provided','zoom-login@example.test'],
 ] as const)('threeRoutes: %s registers the same account explicitly',async(route,email)=>{
  const f=fixture(),before=clone(f.account());
  const result=await f.register({identityRoute:route,registrationEmail:'zoom-login@example.test'});
  expect(result.state).toBe('approved');expect(f.posts[0]!.email).toBe(email);
  expect([...f.repo.rows.values()][0]!.personId).toBe('person-a');expect(f.account()).toEqual(before);
  expect(f.generated).toHaveBeenCalledTimes(route==='webid-email'?1:0);
 });
 it('omittedRoute: configured default and sole allowed route work; several without a default require choice',async()=>{
  const a=fixture();a.repo.policyValue.defaultRoute='webid-email';await a.register();expect(a.posts[0]!.email).toBe('opaque@id.example.test');
  const b=fixture();delete b.repo.policyValue.defaultRoute;b.repo.policyValue.allowedRoutes=['user-provided'];
  expect(await b.register()).toEqual({state:'identity_input_required',route:'user-provided'});expect(b.posts).toHaveLength(0);
  const c=fixture();delete c.repo.policyValue.defaultRoute;expect((await c.register()).state).toBe('identity_choice_required');expect(c.posts).toHaveLength(0);
 });
 it('missing input never silently falls back to stored/generated email',async()=>{
  const f=fixture();expect(await f.register({identityRoute:'user-provided'})).toEqual({state:'identity_input_required',route:'user-provided'});
  expect(f.generated).not.toHaveBeenCalled();expect(f.posts).toHaveLength(0);
  f.setAccount({...f.account(),storedEmail:''});expect(await f.register()).toEqual({state:'identity_input_required',route:'account-email'});
  expect(f.posts).toHaveLength(0);
 });
 it('disallowed route fails before provider writes',async()=>{
  const f=fixture();f.repo.policyValue.allowedRoutes=['account-email'];
  await expect(f.register({identityRoute:'webid-email'})).rejects.toMatchObject({code:'access-denied'});
  expect(f.posts).toHaveLength(0);
 });
 it('defaultChanged/profile changes/repeated clicks preserve the persisted identity and join link',async()=>{
  const f=fixture(),id=await approved(f),before=clone(f.repo.rows.get(id)!);
  f.repo.policyValue.defaultRoute='webid-email';f.repo.policyValue.revision='policy-2';f.setAccount({...f.account(),storedEmail:'changed@example.test'});
  const again=await f.register({idempotencyKey:'different-click',identityRoute:'user-provided',registrationEmail:'new@example.test'});
  expect(again).toEqual({state:'approved',registrationId:id});expect(f.posts).toHaveLength(1);expect(f.repo.rows.get(id)).toEqual(before);
  expect(await f.service.resolveJoin(ctx,ref)).toEqual({ok:true,url:'https://zoom.example.test/private/registrant-1'});
 });
 it('withholds the registered owner\'s link during schedule repair and resolves it once the hold clears',async()=>{
  const f=fixture();await approved(f);
  f.repo.joinHeld=true;
  expect(await f.service.resolveJoin(ctx,ref)).toEqual({ok:false,reason:'repair-required'});
  f.repo.joinHeld=false;
  expect(await f.service.resolveJoin(ctx,ref)).toEqual({ok:true,url:'https://zoom.example.test/private/registrant-1'});
  expect(f.posts).toHaveLength(1);
 });
 it.each([
  ['meeting cancelled','cancelled'],
  ['attendee cancelled','not-registered'],
  ['meeting moved later','too-early'],
  ['meeting moved earlier','repair-required'],
  ['policy changed','repair-required'],
 ] as const)('does not disclose a link evaluated before %s',async(change,reason)=>{
  const f=fixture(),id=await approved(f);
  const originalRow=clone(f.repo.rows.get(id)!);
  f.repo.policyValue.joinEarlyMinutes=10;
  f.advance(51*60_000);
  f.audience.authorize.mockResolvedValueOnce(undefined).mockImplementationOnce(async()=>{
   if(change==='meeting cancelled')f.repo.state='cancelled';
   if(change==='attendee cancelled')await f.service.cancelRegistration(ctx,id);
   if(change==='meeting moved later')f.repo.scheduleOffset=2*60*60_000;
   if(change==='meeting moved earlier')f.repo.scheduleOffset=-15*60_000;
   if(change==='policy changed')f.repo.policyValue.revision='policy-2';
  });
  await expect(f.service.resolveJoin(ctx,ref)).resolves.toMatchObject({ok:false,reason});

  f.repo.state='scheduled';
  f.repo.rows.set(id,originalRow);
  if(f.repo.scheduleOffset>0)f.advance(f.repo.scheduleOffset);
  await expect(f.service.resolveJoin(ctx,ref)).resolves.toEqual({ok:true,url:'https://zoom.example.test/private/registrant-1'});
  expect(f.posts).toHaveLength(1);
 });
 it('sameEmail provenance update requires confirmation but recreates no provider registration',async()=>{
  const f=fixture(),id=await approved(f),before=f.repo.rows.get(id)!;
  const p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:' ORIGINAL@EXAMPLE.TEST '});
  expect(p.providerLinkMayChange).toBe(false);expect(f.cancels).toHaveLength(0);expect(f.posts).toHaveLength(1);
  expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm-1')).state).toBe('approved');
  expect(f.repo.rows.get(id)!.identityRoute).toBe('user-provided');
  expect(f.repo.rows.get(id)!.providerRegistrantId).toBe(before.providerRegistrantId);
  expect(f.repo.rows.get(id)!.privateJoinReference).toBe(before.privateJoinReference);
  expect(f.cancels).toHaveLength(0);expect(f.posts).toHaveLength(1);
 });
 it('differentEmail cancels only after confirmation, then keeps the same app registration ID',async()=>{
  const f=fixture(),id=await approved(f);
  const p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  expect(p.providerLinkMayChange).toBe(true);expect(f.cancels).toHaveLength(0);
  const result=await f.service.confirmIdentityChange(ctx,p.id,'confirm-1');
  expect(result).toEqual({state:'approved',registrationId:id});expect(f.cancels).toHaveLength(1);expect(f.posts).toHaveLength(2);
  expect(f.posts[1]!.email).toBe('new@example.test');
  expect((await f.service.resolveJoin(ctx,ref))).toEqual({ok:true,url:'https://zoom.example.test/private/registrant-2'});
  expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm-1')).state).toBe('approved');
  expect(f.posts).toHaveLength(2);expect(f.cancels).toHaveLength(1);
 });
 it('stale policy, registration revision and expiry reject previews before cancellation',async()=>{
  for(const kind of ['policy','revision','expiry']){
   const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
   if(kind==='policy')f.repo.policyValue.revision='policy-changed';
   if(kind==='revision')f.repo.rows.set(id,{...f.repo.rows.get(id)!,revision:'newer'});
   if(kind==='expiry')f.advance(600_001);
   await expect(f.service.confirmIdentityChange(ctx,p.id,'confirm')).rejects.toMatchObject({code:'conflict'});
   expect(f.cancels).toHaveLength(0);expect(f.posts).toHaveLength(1);
  }
 });
 it('definitive cancellation failure creates nothing and leaves the old usable registration',async()=>{
  const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  f.cancelMode('definitive');await expect(f.service.confirmIdentityChange(ctx,p.id,'confirm')).rejects.toMatchObject({code:'conflict'});
  expect(f.posts).toHaveLength(1);expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(true);
 });
 it('replacement failure is repair-required; explicit retry resumes without another cancellation',async()=>{
  const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  f.registerMode('definitive');expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm')).state).toBe('repair-required');
  expect(f.repo.rows.get(id)!.state).toBe('cancelled');expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(false);
  f.registerMode('normal');expect((await f.service.retryDefinitiveFailure(ctx,id)).state).toBe('approved');
  expect(f.cancels).toHaveLength(1);expect(f.posts).toHaveLength(3);
 });
 it('lost create response reconciles its new provider ID before any repeated POST',async()=>{
  const f=fixture();f.registerMode('uncertain-created');const first=await f.register();expect(first.state).toBe('uncertain');
  const second=await f.register();expect(second.state).toBe('approved');expect(f.posts).toHaveLength(1);
 });
 it('absent unknown create outcome stays uncertain and cannot be explicitly retried blindly',async()=>{
  const f=fixture();f.registerMode('uncertain-empty');expect((await f.register()).state).toBe('uncertain');
  expect((await f.register()).state).toBe('uncertain');expect(f.posts).toHaveLength(1);
  const id=[...f.repo.rows.keys()][0]!;await expect(f.service.retryDefinitiveFailure(ctx,id)).rejects.toMatchObject({code:'conflict'});
  expect(f.posts).toHaveLength(1);
 });
 it('lost replacement response after old cancellation cannot be bypassed with a new register key',async()=>{
  const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  f.registerMode('uncertain-created');expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm')).state).toBe('uncertain');
  expect((await f.register({idempotencyKey:'new-click'})).state).toBe('approved');
  expect(f.posts).toHaveLength(2);expect(f.cancels).toHaveLength(1);
 });
 it('lost cancel response reconciles before replacement; active old registration never gets a new parallel one',async()=>{
  const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  f.cancelMode('uncertain-active');expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm')).state).toBe('uncertain');
  expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm')).state).toBe('uncertain');
  expect(f.posts).toHaveLength(1);expect(f.cancels).toHaveLength(1);
  f.providerRows[0]!.state='cancelled';
  expect((await f.service.confirmIdentityChange(ctx,p.id,'confirm')).state).toBe('approved');
  expect(f.posts).toHaveLength(2);expect(f.cancels).toHaveLength(1);
 });
 it('a slow provider response has no graph-lease expiry or repeated POST',async()=>{
  const f=fixture();f.registerMode('expire-lease');
  expect((await f.register()).state).toBe('approved');expect(f.posts).toHaveLength(1);
  f.registerMode('normal');expect((await f.register()).state).toBe('approved');expect(f.posts).toHaveLength(1);
 });
 it('series and occurrence aliases share canonical coverage and do not create overlaps',async()=>{
  const f=fixture(),id=await approved(f);
  expect(await f.service.register(ctx,{...ref,occurrenceId:'alias-1'},{scope:'occurrence',idempotencyKey:'alias'})).toEqual({state:'approved',registrationId:id});
  await expect(f.register({scope:'series',idempotencyKey:'expand'})).rejects.toMatchObject({messageKey:'sessions.registration.scopeOverlapRequiresConfirmation'});
  expect(f.posts).toHaveLength(1);expect(f.cancels).toHaveLength(0);
  const g=fixture();const series=await g.register({scope:'series'});
  expect(await g.service.register(ctx,{...ref,occurrenceId:'occ-2'},{scope:'occurrence',idempotencyKey:'second'})).toEqual(series);
  expect(g.posts).toHaveLength(1);
 });
 it('simultaneous clicks serialize through one shared process coordinator',async()=>{
  const f=fixture(),other=new RegistrationService(f.options);
  const results=await Promise.allSettled([f.register(),other.register(ctx,ref,{scope:'occurrence',idempotencyKey:'other-click'})]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(2);expect(f.posts).toHaveLength(1);
 });
 it('normal cancellation clears private join access; lost cancellation does not issue another delete',async()=>{
  const f=fixture(),id=await approved(f);f.cancelMode('uncertain-applied');
  await expect(f.service.cancelRegistration(ctx,id)).rejects.toMatchObject({code:'uncertain-operation'});
  await f.service.cancelRegistration(ctx,id);expect(f.cancels).toHaveLength(1);
  expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(false);
 });
 it('recipient mismatch cannot read a join URL, change an identity or cancel another person',async()=>{
  const f=fixture(),id=await approved(f),p=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'});
  f.setAccount({...f.account(),accountId:'account-b',personId:'person-b'});
  expect(await f.service.resolveJoin({...ctx,actorId:'account-b'},ref)).toEqual({ok:false,reason:'not-registered'});
  await expect(f.service.confirmIdentityChange({...ctx,actorId:'account-b'},p.id,'x')).rejects.toMatchObject({code:'access-denied'});
  await expect(f.service.cancelRegistration(ctx,id)).rejects.toMatchObject({code:'access-denied'});
  expect(f.cancels).toHaveLength(0);
 });
 it('provider registrant association cannot attach the same private link to a second canonical person',async()=>{
  const f=fixture();f.forceProviderId('same-provider-id');await approved(f);
  f.setAccount({...f.account(),accountId:'account-b',personId:'person-b',storedEmail:'b@example.test'});
  const result=await f.service.register({...ctx,actorId:'account-b'},ref,{scope:'occurrence',idempotencyKey:'b'});
  expect(result.state).toBe('repair-required');expect((await f.service.resolveJoin({...ctx,actorId:'account-b'},ref)).ok).toBe(false);
 });
 it('import claim requires trusted association evidence, not typed email, and performs zero provider writes',async()=>{
  const f=fixture();f.providerRows.push({ref:{connectionId:'connection-a',providerSessionId:'90071992547409931234',providerOccurrenceId:'one',providerRegistrantId:'imported'},
    email:'original@example.test',state:'approved',joinUrl:'https://zoom.example.test/private/imported'});
  const input={scope:'occurrence' as const,providerRegistrantId:'imported',identityRoute:'account-email' as const,idempotencyKey:'claim',proof:'typed-email'};
  await expect(f.service.claimImportedRegistration(ctx,ref,input)).rejects.toMatchObject({code:'access-denied'});
  expect(f.repo.rows.size).toBe(0);
  const claim=await f.service.claimImportedRegistration(ctx,ref,{...input,proof:'verified'});
  expect(claim.state).toBe('approved');expect(f.posts).toHaveLength(0);expect(f.cancels).toHaveLength(0);
  expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(true);
 });
 it('join window is policy-controlled and private graph fields remain encrypted',async()=>{
  const f=fixture(),id=await approved(f);expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(true);
  f.repo.policyValue.joinEarlyMinutes=10;expect((await f.service.resolveJoin(ctx,ref))).toEqual({ok:false,reason:'too-early',startsAtUtc:'2026-11-01T19:00:00Z'});
  f.advance(51*60_000);expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(true);
  const persisted=JSON.stringify(f.repo.rows.get(id));expect(persisted).not.toContain('original@example.test');expect(persisted).not.toContain('zoom.example.test/private');
  f.repo.state='ended';expect(await f.service.resolveJoin(ctx,ref)).toEqual({ok:false,reason:'ended'});
 });
 it('foreign runtime and revoked session audience fail without provider writes',async()=>{
  const f=fixture();await expect(f.service.register({...ctx,organizationId:'foreign'},ref,{scope:'occurrence',idempotencyKey:'x'})).rejects.toMatchObject({code:'access-denied'});
  f.audience.authorize.mockRejectedValueOnce(denied());await expect(f.register()).rejects.toMatchObject({code:'access-denied'});
  expect(f.posts).toHaveLength(0);expect(f.generated).not.toHaveBeenCalled();
 });
 it('draft-no-io and foreign actor refuse before account, graph or provider calls',async()=>{
  const f=fixture();
  await expect(f.service.register({...ctx,branchId:'draft'} as unknown as RuntimeContext,ref,{scope:'occurrence',idempotencyKey:'draft'})).rejects.toMatchObject({code:'access-denied'});
  await expect(f.service.register({...ctx,actorId:'foreign'},ref,{scope:'occurrence',idempotencyKey:'foreign'})).rejects.toMatchObject({code:'access-denied'});
  expect(f.accounts.current).not.toHaveBeenCalled();expect(f.posts).toHaveLength(0);expect(f.repo.rows.size).toBe(0);
  expect((await f.register()).state).toBe('approved');
 });
 it('failed prepared-record persistence makes zero provider sends',async()=>{
  const f=fixture();vi.spyOn(f.repo,'create').mockRejectedValueOnce(new Error('synthetic write failed'));
  await expect(f.register()).rejects.toThrow('synthetic write failed');expect(f.posts).toHaveLength(0);
  expect((await f.register()).state).toBe('approved');
 });
 it('all three routes preserve borrowed Account, Person, currentTeam and membership sentinels',async()=>{
  for(const route of ['webid-email','account-email','user-provided'] as const){
   const f=fixture(),accountWithTeams={...f.account(),webId:'https://identity.example/people/a',currentTeamId:'existing-team',memberships:[{id:'existing-membership',teamId:'existing-team',role:'player'}]};
   f.setAccount(accountWithTeams);const before=structuredClone(accountWithTeams);
   expect((await f.register({identityRoute:route,registrationEmail:'different-zoom@example.test'})).state).toBe('approved');
   expect(accountWithTeams).toEqual(before);expect(f.account()).toEqual(before);
   expect([...f.repo.rows.values()][0]).toMatchObject({accountId:before.accountId,personId:before.personId});
  }
 });
 it('join access is checked again after asynchronous private reads before releasing the bearer link',async()=>{
  const f=fixture();await approved(f);
  f.audience.authorize.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied());
  await expect(f.service.resolveJoin(ctx,ref)).rejects.toMatchObject({code:'access-denied'});
  f.audience.authorize.mockReset().mockResolvedValue(undefined);expect((await f.service.resolveJoin(ctx,ref)).ok).toBe(true);
 });

});
