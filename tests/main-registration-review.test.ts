import {it,expect} from 'vitest';
import {fixture,ctx,connectionId,clock} from './fixtures/main-dsl.js';
import {MainGraphRegistrationRepository} from '../src/backend/main/registrationRepository.js';
import {MainRegistrationService} from '../src/backend/main/registration.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {SessionAppPolicy,SessionRegistration,SessionOccurrence} from '../src/shapes/models.js';
import {registrationFixture} from './fixtures/main-registration-dsl.js';
it('all three fresh Main routes use real repository DSL without identity/account writes',async()=>{for(const [route,email]of [['account-email','old@example.test'],['webid-email','opaque@example.test'],['user-provided','other@example.test']]){const f=await registrationFixture(),before=structuredClone(f.account);const result=await f.service.register(ctx,f.ref,{identityRoute:route,registrationEmail:'other@example.test',scope:'series',idempotencyKey:'a'} as any);expect(result.state).toBe('approved');expect(f.posts[0].email).toBe(email);expect(f.account).toEqual(before);expect(f.ds.queries.filter(q=>q.op).every(q=>q.shape.startsWith('https://linked.cm/shape/sessions/'))).toBe(true);}});
it('target cancellation during audience authorization prevents registration POST; scheduled control registers',async()=>{for(const cancelled of [false,true]){const f=await registrationFixture();let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>entered=r);let once=true;f.audience.authorize=async()=>{if(once){once=false;entered();await gate;}};const run=f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'a'});await waiting;if(cancelled)await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);release();if(cancelled){await expect(run).rejects.toThrow();expect(f.posts).toHaveLength(0);}else{expect((await run).state).toBe('approved');expect(f.posts).toHaveLength(1);}}});
it('parallel and sequential same-preview confirmation return the same result with one replacement',async()=>{const f=await registrationFixture();const registered=await f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'a'});if(!('registrationId'in registered))throw Error('missing');const preview=await f.service.previewIdentityChange(ctx,registered.registrationId,{route:'user-provided',suppliedEmail:'new@example.test'});const results=await Promise.allSettled([f.service.confirmIdentityChange(ctx,preview.id,'same'),f.service.confirmIdentityChange(ctx,preview.id,'same')]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(2);expect(results.filter(r=>r.status==='rejected')).toHaveLength(0);expect((await f.service.confirmIdentityChange(ctx,preview.id,'same')).state).toBe('approved');expect(f.posts).toHaveLength(2);expect(f.cancels).toHaveLength(1);});

it('late target, mapping and policy changes after awaited authorization block actual HTTP registration',async()=>{
 for(const change of ['none','cancelled','mapping','policy'] as const){
  const f=await registrationFixture(),sentinel=structuredClone(f.account);let calls=0;
  f.service.options.provider=f.provider;
  f.provider.options.fetcher=async(input,init)=>{
   const url=new URL(String(input));
   const registrant={id:'r',email:'old@example.test',status:'approved',join_url:'https://zoom.example/private'};
   if(init?.method==='POST'){calls++;return Response.json(registrant,{status:201});}
   expect(url.pathname.endsWith('/registrants')).toBe(true);
   const confirmed=calls===1&&url.searchParams.has('occurrence_id')&&url.searchParams.get('status')==='approved';
   return Response.json({registrants:confirmed?[registrant]:[]});
  };
  let authorization=0;
  f.audience.authorize=async()=>{if(++authorization!==3)return;
   if(change==='cancelled')await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);
   if(change==='mapping')await SessionOccurrence.update({providerOccurrenceId:'different'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);
   if(change==='policy')await SessionAppPolicy.update({publication:'changed'}).where(p=>p.equals({id:'https://test.example/policy'})).exec(f.ds as any);
  };
  const run=f.service.register(ctx,f.ref,{scope:'occurrence',idempotencyKey:'late'});
  if(change==='none'){expect((await run).state).toBe('approved');expect(calls).toBe(1);}else{await expect(run).rejects.toThrow();expect(calls).toBe(0);}
  expect(f.account).toEqual(sentinel);
 }
});

it('different confirmation keys and expired or foreign previews cannot replay another confirmed operation',async()=>{
 const f=await registrationFixture(),registered=await f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'a'});
 if(!('registrationId'in registered))throw Error('missing');
 const preview=await f.service.previewIdentityChange(ctx,registered.registrationId,{route:'user-provided',suppliedEmail:'new@example.test'});
 const results=await Promise.allSettled([f.service.confirmIdentityChange(ctx,preview.id,'one'),f.service.confirmIdentityChange(ctx,preview.id,'two')]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
 await expect(f.service.confirmIdentityChange({...ctx,actorId:'worker'},preview.id,'one')).rejects.toThrow();
 const next=await f.service.previewIdentityChange(ctx,registered.registrationId,{route:'user-provided',suppliedEmail:'another@example.test'});
 const {RegistrationIdentityPreview}=await import('../src/shapes/models.js');
 await RegistrationIdentityPreview.update({expiresAt:new Date(clock().getTime()-1)}).where(p=>p.equals({id:next.id})).exec(f.ds as any);
 await expect(f.service.confirmIdentityChange(ctx,next.id,'expired')).rejects.toThrow();
 expect(f.posts).toHaveLength(2);expect(f.cancels).toHaveLength(1);
});


it('Main identity replacement preserves stable ID and encrypted multi-revision history without foreign preview consumption',async()=>{
 const f=await registrationFixture(),registered=await f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'initial'});
 if(!('registrationId'in registered))throw Error('missing');
 const {RegistrationRevision,RegistrationIdentityPreview}=await import('../src/shapes/models.js');
 const first=await f.service.previewIdentityChange(ctx,registered.registrationId,{route:'user-provided',suppliedEmail:'new@example.test'});
 const untouched=structuredClone(f.ds.all(RegistrationIdentityPreview));
 await expect(f.service.confirmIdentityChange({...ctx,actorId:'worker'},first.id,'foreign')).rejects.toThrow();
 expect(f.ds.all(RegistrationIdentityPreview)).toEqual(untouched);expect(f.cancels).toHaveLength(0);
 expect(await f.service.confirmIdentityChange(ctx,first.id,'confirmed')).toMatchObject({registrationId:registered.registrationId,state:'approved'});
 const second=await f.service.previewIdentityChange(ctx,registered.registrationId,{route:'user-provided',suppliedEmail:'third@example.test'});
 expect(await f.service.confirmIdentityChange(ctx,second.id,'confirmed-second')).toMatchObject({registrationId:registered.registrationId,state:'approved'});
 const history=f.ds.all(RegistrationRevision);expect(history.length).toBeGreaterThan(1);
 const codec=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>new Uint8Array(32)});
 const snapshots=history.map(row=>codec.open<{id:string;privateJoinReference:string}>(row.encryptedSnapshot,row.id+'|registration-revision'));
 expect(snapshots.some(row=>row.privateJoinReference&&codec.open<string>(row.privateJoinReference,row.id+'|join')==='https://zoom.example/private-1')).toBe(true);
 expect(JSON.stringify(history)).not.toMatch(/old@example|new@example|third@example|zoom\.example\/private/);
 expect(f.posts).toHaveLength(3);expect(f.cancels).toHaveLength(2);expect((await f.service.resolveJoin(ctx,f.ref)).ok).toBe(true);
});
