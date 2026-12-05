import {it,expect} from 'vitest';
import {fixture,ctx,connectionId,clock} from './fixtures/main-dsl.js';
import {registrationFixture} from './fixtures/main-registration-dsl.js';
import {SessionAppPolicy,SessionOccurrence,SessionRegistration} from '../src/shapes/models.js';
import {MainSessionOrganizerService} from '../src/backend/main/organizer.js';
const common={title:'Test',kind:'meeting' as const,startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'};
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
const policy='https://test.example/policy';
function organizer(f:ReturnType<typeof fixture>){return new MainSessionOrganizerService({binding:f.binding,managementEnabled:()=>true,publisher:f.publisher,authorizeOrganizer:async()=>{},provider:f.provider,oauth:{begin:async()=>'',complete:async()=>({connectionId}),options:{registeredRedirectUris:[]}},grants:{connectionId:()=>connectionId,read:async()=>({grant:{hostUserId:'h'}})},commands:f.commands,sync:f.sync,worker:()=>({enabled:false,running:false}),preview:async()=>({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]}),now:clock} as any);}
function actualTransport(f:Awaited<ReturnType<typeof registrationFixture>>,pause?:'register'|'cancelRegistration'){
 f.service.options.provider=f.provider;
 const gate=deferred(),entered=deferred(),sent:Array<{method:string;email?:string}>=[];let operation='',once=true,sequence=0;
 f.provider.options.authorize=async(_c,op)=>{operation=op;};
 f.provider.options.oauth.token=async()=>{if(operation===pause&&once){once=false;entered.resolve();await gate.promise;}return {accessToken:'synthetic',hostUserId:'h',accountId:'acct'};};
 f.provider.options.fetcher=async(url,init)=>{
  const path=new URL(String(url)).pathname,method=init?.method??'GET';
  if(method==='POST'){
   const body=JSON.parse(init!.body as string) as {email:string},id='http-'+(++sequence);sent.push({method,email:body.email});
   const row={ref:{connectionId,providerSessionId:f.raw.id,providerRegistrantId:id},email:body.email,state:'approved',joinUrl:'https://zoom.example/'+id};f.providerRows.push(row);return Response.json({id,email:row.email,status:row.state,join_url:row.joinUrl},{status:201});
  }
  if(method==='DELETE'){sent.push({method});const row=f.providerRows.find(r=>path.endsWith('/'+r.ref.providerRegistrantId));if(row)row.state='cancelled';return new Response(null,{status:204});}
  const row=f.providerRows.find(r=>path.endsWith('/'+r.ref.providerRegistrantId));
  if(row)return Response.json({id:row.ref.providerRegistrantId,email:row.email,status:row.state,join_url:row.joinUrl});
  const status=new URL(String(url)).searchParams.get('status');
  return Response.json({registrants:f.providerRows.filter(r=>r.state===status).map(r=>({id:r.ref.providerRegistrantId,email:r.email,status:r.state,join_url:r.joinUrl}))});
 };
 return {gate,entered,sent};
}
async function seedRegistration(f:Awaited<ReturnType<typeof registrationFixture>>){
 const result=await f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'seed'});if(!('registrationId'in result))throw Error('missing');return result.registrationId;
}
it('final HTTP POST guard rejects target, policy and person drift inside credentials; unchanged request sends once',async()=>{
 for(const change of ['none','cancel','policy','person'] as const){
  const f=await registrationFixture(),sentinel=structuredClone(f.account),transport=actualTransport(f,'register');
  const run=f.service.register(ctx,f.ref,{scope:'series',idempotencyKey:'final'});await transport.entered.promise;
  if(change==='cancel')await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);
  if(change==='policy')await SessionAppPolicy.update({allowedIdentityRoutes:['webid-email'],defaultIdentityRoute:'webid-email'}).where(p=>p.equals({id:policy})).exec(f.ds as any);
  if(change==='person')f.account.personId='different';transport.gate.resolve();
  if(change==='none'){expect((await run).state).toBe('approved');expect(transport.sent).toEqual([{method:'POST',email:'old@example.test'}]);}
  else{await expect(run).rejects.toThrow();expect(transport.sent).toHaveLength(0);expect(f.ds.all(SessionRegistration)[0].operationState).toBe('prepared-register');}
  if(change!=='person')expect(f.account).toEqual(sentinel);
 }
});
it('confirmation refreshes policy before consuming preview, cancelling old link or changing same-email provenance',async()=>{
 for(const email of ['new@example.test','old@example.test'])for(const drift of [false,true]){
  const f=await registrationFixture(),id=await seedRegistration(f),before=structuredClone(f.ds.all(SessionRegistration)[0]);
  const preview=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:email}),gate=deferred(),entered=deferred();let once=true;
  f.audience.authorize=async()=>{if(once){once=false;entered.resolve();await gate.promise;}};
  const run=f.service.confirmIdentityChange(ctx,preview.id,'confirm');await entered.promise;
  if(drift)await SessionAppPolicy.update({allowedIdentityRoutes:['account-email']}).where(p=>p.equals({id:policy})).exec(f.ds as any);gate.resolve();
  if(drift){await expect(run).rejects.toThrow();expect(f.ds.all(SessionRegistration)[0]).toEqual(before);expect((await f.repo.readPreview(ctx,preview.id))!.used).toBe(false);expect(f.cancels).toHaveLength(0);expect(f.posts).toHaveLength(1);}
  else{expect((await run).state).toBe('approved');expect(f.cancels).toHaveLength(email==='old@example.test'?0:1);expect(f.posts).toHaveLength(email==='old@example.test'?1:2);expect(f.ds.all(SessionRegistration)[0].identityRoute).toBe('user-provided');}
 }
});
it('replacement DELETE final guard refuses policy, target, person or preview expiry drift without losing old usable link',async()=>{
 for(const change of ['none','policy','target','person','expiry'] as const){
  const f=await registrationFixture(),id=await seedRegistration(f),before=structuredClone(f.ds.all(SessionRegistration)[0]);
  const preview=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'}),transport=actualTransport(f,'cancelRegistration');
  const run=f.service.confirmIdentityChange(ctx,preview.id,'final-cancel');await transport.entered.promise;
  if(change==='policy')await SessionAppPolicy.update({allowedIdentityRoutes:['account-email']}).where(p=>p.equals({id:policy})).exec(f.ds as any);
  if(change==='target')await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);
  if(change==='person')f.account.personId='different';if(change==='expiry')f.setTime(clock().getTime()+60001);transport.gate.resolve();
  if(change==='none'){expect((await run).state).toBe('approved');expect(transport.sent).toEqual([{method:'DELETE'},{method:'POST',email:'new@example.test'}]);}
  else{await expect(run).rejects.toThrow();expect(transport.sent).toHaveLength(0);const current=f.ds.all(SessionRegistration)[0];for(const field of ['state','privateJoinReference','identityRoute','operationId','encryptedOperation'])expect(current[field]).toEqual(before[field]);expect(current.operationState).toBe('ready');expect(f.providerRows[0].state).toBe('approved');}
 }
});
it('refusal of replacement POST after successful DELETE keeps cancellation and explicit repair, never resurrects old join',async()=>{
 for(const change of ['none','policy','target'] as const){
  const f=await registrationFixture(),id=await seedRegistration(f),preview=await f.service.previewIdentityChange(ctx,id,{route:'user-provided',suppliedEmail:'new@example.test'}),transport=actualTransport(f,'register');
  const run=f.service.confirmIdentityChange(ctx,preview.id,'replace');await transport.entered.promise;
  expect(transport.sent).toEqual([{method:'DELETE'}]);
  if(change==='policy')await SessionAppPolicy.update({allowedIdentityRoutes:['account-email']}).where(p=>p.equals({id:policy})).exec(f.ds as any);
  if(change==='target')await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);transport.gate.resolve();
  if(change==='none'){expect((await run).state).toBe('approved');expect(transport.sent).toHaveLength(2);}
  else{expect(await run).toMatchObject({state:'repair-required',code:'replacement_failed'});expect(transport.sent).toEqual([{method:'DELETE'}]);const current=f.ds.all(SessionRegistration)[0];expect(current.state).toBe('cancelled');expect(current.privateJoinReference).toBe('');expect(current.operationState).toBe('replacement-failed');expect(f.providerRows[0].state).toBe('cancelled');}
 }
});
it('explicit cancellation rechecks current person after credentials but route removal alone does not prevent cancelling',async()=>{
 for(const change of ['none','person','policy'] as const){
  const f=await registrationFixture(),id=await seedRegistration(f),before=structuredClone(f.ds.all(SessionRegistration)[0]),transport=actualTransport(f,'cancelRegistration');
  const run=f.service.cancelRegistration(ctx,id);await transport.entered.promise;
  if(change==='person')f.account.personId='other';
  if(change==='policy')await SessionAppPolicy.update({allowedIdentityRoutes:['webid-email'],defaultIdentityRoute:'webid-email'}).where(p=>p.equals({id:policy})).exec(f.ds as any);transport.gate.resolve();
  if(change==='person'){await expect(run).rejects.toThrow();expect(transport.sent).toHaveLength(0);expect(f.ds.all(SessionRegistration)[0].privateJoinReference).toBe(before.privateJoinReference);}
  else{await run;expect(transport.sent).toEqual([{method:'DELETE'}]);expect(f.ds.all(SessionRegistration)[0].state).toBe('cancelled');}
 }
});
it('plain records and null-prototype settings succeed; exotics/accessors/functions/symbol arrays reject without evaluating caller code or I/O',async()=>{
 let getterCalls=0;const accessor={get waiting_room(){getterCalls++;throw Error('must not execute');}};
 const array:any=[];array[Symbol.iterator]=function*(){throw Error('must not iterate');};
 const bad=[new Date(),new Map([['waiting_room',false]]),new Set(),Object.create({waiting_room:false}),accessor,{toJSON(){throw Error('must not serialize');}},new Proxy({waiting_room:false},{}),{breakout_room:{enable:true,rooms:array}},{breakout_room:{enable:true,rooms:[{name:'A',participants:[()=>{}]}]}}];
 for(const value of bad){const f=fixture();await expect(organizer(f).createSession(ctx,{operationId:'bad',connectionId,common,providerSettings:{version:1,settings:value}} as any)).rejects.toThrow();expect(f.calls).toHaveLength(0);expect(f.ds.queries).toHaveLength(0);expect(f.events).toHaveLength(0);}
 expect(getterCalls).toBe(0);
 for(const value of [{waiting_room:false},Object.assign(Object.create(null),{waiting_room:true})]){const f=fixture();expect((await organizer(f).createSession(ctx,{operationId:'valid',connectionId,common,providerSettings:{version:1,settings:value}})).state).toBe('confirmed');expect(JSON.parse(f.calls.find(c=>c.method==='POST').body).settings).toEqual(value);}
});
it('snapshot protects a valid plain request from post-call mutation across organizer admission',async()=>{
 const f=fixture(),service=organizer(f),gate=deferred(),entered=deferred();service.options.authorizeOrganizer=async()=>{entered.resolve();await gate.promise;};
 const payload={operationId:'snap',connectionId,common:{...common},providerSettings:{version:1 as const,settings:{waiting_room:false}}};const run=service.createSession(ctx,payload);await entered.promise;payload.common.title='changed';payload.providerSettings.settings.waiting_room=true;gate.resolve();expect((await run).state).toBe('confirmed');const body=JSON.parse(f.calls.find(c=>c.method==='POST').body);expect(body.topic).toBe('Test');expect(body.settings.waiting_room).toBe(false);
});
it('concurrent people keep their own final boundary closure; cancellation of one target does not block or authorize the other',async()=>{
 const f=await registrationFixture();f.raw.occurrences.push({occurrence_id:'peer',start_time:'2026-12-02T01:00:00Z',duration:60});await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 const peer=f.ds.all(SessionOccurrence).find(row=>row.providerOccurrenceId==='peer'),other={accountId:'b',personId:'person-b',displayName:'Other',storedEmail:'other@example.test'},sentinel=structuredClone(f.account);
 f.service.options.accounts.current=async c=>structuredClone(c.actorId==='worker'?other:f.account);
 const transport=actualTransport(f,'register');
 const first=f.service.register(ctx,f.ref,{scope:'occurrence',idempotencyKey:'person-a'});await transport.entered.promise;
 const second=f.service.register({...ctx,actorId:'worker'},{applicationId:ctx.applicationId,occurrenceId:peer.id},{scope:'occurrence',idempotencyKey:'person-b'});
 await SessionOccurrence.update({state:'cancelled'}).where(p=>p.equals({id:f.ref.occurrenceId})).exec(f.ds as any);transport.gate.resolve();
 const results=await Promise.allSettled([first,second]);expect(results[0]!.status).toBe('rejected');expect(results[1]!.status).toBe('fulfilled');
 expect(transport.sent).toEqual([{method:'POST',email:'other@example.test'}]);expect(f.account).toEqual(sentinel);expect(other.personId).toBe('person-b');
 expect(f.ds.all(SessionRegistration).find(row=>row.personId==='person-b').state).toBe('approved');
});
it('invalid nested recurrence, breakout records and top-level accessors refuse before any admission or command evidence',async()=>{
 let reads=0;const getter=Object.defineProperty({},'settings',{enumerable:true,get(){reads++;return {waiting_room:true};}});
 for(const settings of [getter,new Date(),{version:1,recurrence:new Map()},{version:1,settings:{breakout_room:new Date()}},{version:1,settings:{breakout_room:{enable:true,rooms:[Object.create({name:'room'})]}}}]){
  const f=fixture(),input={operationId:'invalid',connectionId,common,providerSettings:settings};
  await expect(organizer(f).createSession(ctx,input as any)).rejects.toThrow();expect(f.ds.queries).toHaveLength(0);expect(f.calls).toHaveLength(0);
 }
 expect(reads).toBe(0);
});
