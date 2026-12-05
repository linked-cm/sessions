import {describe,it,expect,vi} from 'vitest';
import {fixture,ctx,connectionId,clock} from './fixtures/main-dsl.js';
import {zoomSnapshot} from '../src/backend/providers/zoom/ZoomConnector.js';
import {MainSessionOrganizerService} from '../src/backend/main/organizer.js';
import {MainZoomConnector} from '../src/backend/main/provider.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {SessionConnection,Session,SessionOccurrence} from '../src/shapes/models.js';
describe('fresh independent Core DSL probes',()=>{
 it('series and occurrence edits project current series truth without repeated PATCH',async()=>{for(const scope of ['series','occurrence'] as const){const f=fixture(),ref={connectionId,providerSessionId:f.raw.id,...(scope==='occurrence'?{providerOccurrenceId:'o1'}:{})};const revision=zoomSnapshot(ref,f.raw).revision;
 const command={kind:'update' as const,ref,edit:{scope,expectedRevision:revision,common:scope==='series'?{title:'Edited'}:{startUtc:'2026-12-01T02:00:00Z',endUtc:'2026-12-01T03:00:00Z'}}};
 const result=await f.commands.execute(ctx,'op-'+scope,command);
 expect(f.calls.filter(c=>c.method==='PATCH')).toHaveLength(1);
 expect(result.state).toBe('confirmed');expect(f.ds.all(SessionOccurrence)).toHaveLength(1);
 expect(await f.commands.repair({...ctx,actorId:'worker'})).toBe(0);
 expect((await f.commands.status(ctx,'op-'+scope)).state).toBe('confirmed');
 expect(f.calls.filter(c=>c.method==='PATCH')).toHaveLength(1);
 }});
 it('draft and foreign scopes have zero actual query/provider effects, main positive projects exact IDs',async()=>{const f=fixture();for(const bad of [{...ctx,branchId:'draft'},{...ctx,actorId:'alien'},{...ctx,applicationId:'other'},{...ctx,environmentId:'prod'},{...ctx,organizationId:'other'}])await expect(f.sync.reconcile(bad as any,{connectionId,providerSessionId:f.raw.id})).rejects.toThrow();expect(f.ds.queries).toHaveLength(0);expect(f.calls).toHaveLength(0);expect(f.events).toHaveLength(0);
 expect((await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id})).state).toBe('synced');expect(f.ds.all(Session)[0].providerSessionId).toBe('90071992547409931234');expect(f.ds.all(SessionOccurrence)[0].timezone).toBe('Asia/Makassar');});
});
import {MainGraphZoomGrantStore} from '../src/backend/main/grants.js';
import {MainZoomOAuth} from '../src/backend/main/oauth.js';
import {ZoomGrantRecord} from '../src/shapes/models.js';
it('connection grant revocation during private token read prevents DELETE; valid nearby control succeeds',async()=>{for(const revoked of [false,true]){const f=fixture(),codec=new ZoomPrivateCodec({activeKeyId:'k',readKey:()=>new Uint8Array(32)}),grants=new MainGraphZoomGrantStore(f.binding,codec,f.coordinator,clock);await grants.connect(ctx,connectionId,{accessToken:'synthetic',refreshToken:'synthetic',accountId:'acct',hostUserId:'h',expiresAt:'2027-01-01T00:00:00Z',scopes:[]});
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>entered=r);const select=f.ds.selectQuery.bind(f.ds);let block=true;f.ds.selectQuery=async(q:any)=>{const rows=await select(q);if(block&&q.toJSON().shape===ZoomGrantRecord.shape.id){block=false;entered();await gate;}return rows;};
 let deletes=0;const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,now:clock,fetcher:async()=>{deletes++;return new Response(null,{status:204});}});const provider=new MainZoomConnector({binding:f.binding,oauth,authorize:async()=>{},now:clock});
 const run=provider.cancelRegistration(ctx,{connectionId,providerSessionId:'123',providerRegistrantId:'private-r'});await waiting;if(revoked)await SessionConnection.update({grantedApplicationIds:[]}).where(p=>p.equals({id:connectionId})).exec(f.ds as any);release();if(revoked){await expect(run).rejects.toThrow('grant changed');expect(deletes).toBe(0);}else{expect((await run).state).toBe('confirmed');expect(deletes).toBe(1);}
 }});
it('organizer rejects unsupported and ill-typed nested Zoom settings before command writes',async()=>{for(const settings of [{waiting_room:true},{waiting_room:'false',alternative_hosts:'unapproved@example.test'}]){const f=fixture();const service=new MainSessionOrganizerService({binding:f.binding,managementEnabled:()=>true,publisher:f.publisher,authorizeOrganizer:async()=>{},provider:f.provider,oauth:{begin:async()=>'',complete:async()=>({connectionId}),options:{registeredRedirectUris:[]}},grants:{connectionId:()=>connectionId,read:async()=>({grant:{hostUserId:'h'}})},commands:f.commands,sync:f.sync,worker:()=>({enabled:false,running:false}),preview:async()=>({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]}),now:clock} as any);
 const common={title:'Probe',kind:'meeting',startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'};
 const run=service.createSession(ctx,{operationId:'create',connectionId,common,providerSettings:{version:1,type:8,settings}} as any);
 if(typeof settings.waiting_room==='boolean'){expect((await run).state).toBe('confirmed');expect(JSON.parse(f.calls.find(c=>c.method==='POST').body).settings).toEqual(settings);}else{await expect(run).rejects.toThrow();expect(f.calls).toHaveLength(0);expect(f.ds.queries.filter(q=>q.op)).toHaveLength(0);}
 }});
import {ZoomOAuthState} from '../src/shapes/models.js';
it('real one-use OAuth records reject actor/app replay and expiry, concurrent valid consume succeeds once',async()=>{const f=fixture(),grants=new MainGraphZoomGrantStore(f.binding,new ZoomPrivateCodec({activeKeyId:'k',readKey:()=>new Uint8Array(32)}),f.coordinator,clock);const state={state:'nonce',connectionId,redirectUri:'https://test.example/callback',verifier:'pkce',expiresAt:new Date(clock().getTime()+10000)};await grants.saveOAuthState(ctx,state);for(const bad of [{...ctx,actorId:'worker'},{...ctx,applicationId:'foreign'},{...ctx,branchId:'draft'}])await expect(grants.consumeOAuthState(bad as any,'nonce')).rejects.toThrow();expect(f.ds.all(ZoomOAuthState)[0].used).toBe(false);const both=await Promise.allSettled([grants.consumeOAuthState(ctx,'nonce'),grants.consumeOAuthState(ctx,'nonce')]);expect(both.filter(x=>x.status==='fulfilled')).toHaveLength(1);await grants.saveOAuthState(ctx,{...state,state:'expired'});f.ds.all(ZoomOAuthState).find(r=>!r.used).expiresAt=new Date(clock().getTime()-1);await expect(grants.consumeOAuthState(ctx,'expired')).rejects.toThrow('expired');expect(f.ds.all(ZoomOAuthState).find(r=>!r.used).used).toBe(false);});
it('final confirmed replay cannot overwrite newer provider projection; unknown create has one POST',async()=>{const f=fixture();const command:any={kind:'create',draft:{connectionId,common:{title:'First',kind:'meeting',startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'},providerSettings:{version:1,hostUserId:'h'}}};const first=await f.commands.execute(ctx,'create-one',command);expect(first.state).toBe('confirmed');f.raw.topic='Later';await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});const requests=f.calls.length;expect((await f.commands.execute(ctx,'create-one',command)).state).toBe('confirmed');expect(f.calls).toHaveLength(requests);expect(f.ds.all(Session)[0].title).toBe('Later');
 const g=fixture();let creates=0;g.provider.create=async()=>{creates++;return {state:'uncertain',operationId:'transport-lost'}};expect((await g.commands.execute(ctx,'unknown',command)).state).toBe('uncertain');expect((await g.commands.execute(ctx,'unknown',command)).state).toBe('uncertain');await g.commands.repair({...ctx,actorId:'worker'});expect(creates).toBe(1);await expect(g.commands.repair(ctx)).rejects.toThrow('background processor');await expect(g.commands.repair({...ctx,actorId:'forged-worker'})).rejects.toThrow();});
it('confirmed provider create/local write gap repairs current truth without another POST and failed graph emits no schedule event',async()=>{const f=fixture();const mutate=f.ds.updateQuery.bind(f.ds);let fail=true;f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===SessionOccurrence.shape.id)throw Error('write-fail');return mutate(q);};const command:any={kind:'create',draft:{connectionId,common:{title:'First',kind:'meeting',startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'},providerSettings:{version:1,hostUserId:'h'}}};expect((await f.commands.execute(ctx,'gap',command)).state).toBe('uncertain');expect(f.events.every(v=>v.event.id.includes('session-command-result'))).toBe(true);fail=false;f.raw.topic='Current provider';expect((await f.commands.execute(ctx,'gap',command)).state).toBe('confirmed');expect(f.ds.all(Session)[0].title).toBe('Current provider');expect(f.calls.filter(x=>x.method==='POST')).toHaveLength(1);expect(f.events.some(v=>v.event.id.includes('/session/'))).toBe(true);});

it('account rebinding or disconnection during credential await refuses both read and mutation HTTP',async()=>{
 for(const method of ['read','cancelRegistration'] as const)for(const patch of [{providerAccountId:'different'},{health:'disconnected'}]){
  const f=fixture();let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>entered=r);
  f.provider.options.oauth.token=async()=>{entered();await gate;return {accessToken:'synthetic',hostUserId:'h',accountId:'acct'};};
  const ref={connectionId,providerSessionId:f.raw.id,providerRegistrantId:'r'};
  const run=f.provider[method](ctx,ref);await waiting;
  await SessionConnection.update(patch).where(p=>p.equals({id:connectionId})).exec(f.ds as any);release();
  await expect(run).rejects.toThrow('grant changed');expect(f.calls).toHaveLength(0);
 }
});

it('occurrence PATCH projection gap repairs newer series truth after restart without repeating PATCH',async()=>{
 const f=fixture(),ref={connectionId,providerSessionId:f.raw.id,providerOccurrenceId:'o1'};
 const command={kind:'update' as const,ref,edit:{scope:'occurrence' as const,expectedRevision:zoomSnapshot(ref,f.raw).revision,
  common:{startUtc:'2026-12-01T02:00:00Z',endUtc:'2026-12-01T03:00:00Z'}}};
 const update=f.ds.updateQuery.bind(f.ds);let fail=true;
 f.ds.updateQuery=async q=>{if(fail&&q.toJSON().shape===SessionOccurrence.shape.id)throw Error('local gap');return update(q);};
 expect((await f.commands.execute(ctx,'occ-gap',command)).state).toBe('uncertain');
 fail=false;f.raw.occurrences[0].start_time='2026-12-01T04:00:00Z';
 const {MainZoomCommandService}=await import('../src/backend/main/commands.js');
 const restarted=new MainZoomCommandService(f.binding,f.provider,f.sync,new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>new Uint8Array(32)}),f.coordinator,{publisher:f.publisher,now:clock});
 expect(await restarted.repair({...ctx,actorId:'worker'})).toBe(1);
 expect((await restarted.status(ctx,'occ-gap')).state).toBe('confirmed');
 expect(f.ds.all(SessionOccurrence)[0].startUtc.toISOString()).toBe('2026-12-01T04:00:00.000Z');
 expect(f.calls.filter(c=>c.method==='PATCH')).toHaveLength(1);expect(f.calls.filter(c=>c.method==='POST')).toHaveLength(0);
});

it('strict nested settings reject malformed booleans, enums, recurrence and unknown keys before evidence or HTTP',async()=>{
 const bad=[...['meeting_authentication','waiting_room','join_before_host','mute_upon_entry','host_video','participant_video','registrants_email_notification','registrants_confirmation_email'].map(key=>({settings:{[key]:'false'}})),
  {settings:{approval_type:3}},{settings:{registration_type:0}},{settings:{auto_recording:'automatic'}},{settings:{authentication_option:42}},
  {settings:{alternative_hosts:'other@example.test'}},{settings:{breakout_room:{enable:'true'}}},{settings:{breakout_room:{enable:true,rooms:[{name:'A',participants:'person@example.test'}]}}},
  {version:undefined},{hostUserId:undefined},{type:7},{recurrence:{type:2,weekly_days:'0,8'}},{recurrence:{type:3,monthly_day:32}},{recurrence:{type:1,repeat_interval:0}},
  {recurrence:{type:1,end_times:2,end_date_time:'2026-12-31T00:00:00Z'}},{recurrence:{type:1,undocumented:true}},{version:2}];
 for(const providerSettings of bad){
  const f=fixture();await expect(f.commands.execute(ctx,'bad',{kind:'create',draft:{connectionId,common:{title:'Test',kind:'meeting',startUtc:'2026-12-01T00:00:00Z',endUtc:'2026-12-01T01:00:00Z',timezone:'UTC'},providerSettings:{version:1,hostUserId:'h',...providerSettings} as any}})).rejects.toThrow();
  expect(f.calls).toHaveLength(0);expect(f.ds.queries.filter(q=>q.op)).toHaveLength(0);expect(f.events).toHaveLength(0);
 }
});

it('valid requested boolean edits preserve provider-only settings and omitted settings stay absent from PATCH',async()=>{
 for(const requested of [undefined,{version:1 as const,settings:{waiting_room:false}}]){
  const f=fixture();f.raw.settings={waiting_room:true,alternative_hosts:'keep@example.test',provider_owned:'keep'};
  const ref={connectionId,providerSessionId:f.raw.id};
  const edit={scope:'series' as const,expectedRevision:zoomSnapshot(ref,f.raw).revision,common:{title:'Changed'},...(requested?{providerSettings:requested}:{})};
  expect((await f.commands.execute(ctx,'keep',{kind:'update',ref,edit})).state).toBe('confirmed');
  const body=JSON.parse(f.calls.find(c=>c.method==='PATCH').body);
  if(requested)expect(body.settings).toEqual({waiting_room:false});else expect(body).not.toHaveProperty('settings');
  expect(f.raw.settings.alternative_hosts).toBe('keep@example.test');expect(f.raw.settings.provider_owned).toBe('keep');
 }
});


it('changed command replay and foreign status are refused without mutation; same command returns its durable safe status',async()=>{
 const f=fixture(),command={kind:'create' as const,draft:{connectionId,common:{title:'First',kind:'meeting' as const,startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'},providerSettings:{version:1 as const,hostUserId:'h'}}};
 const first=await f.commands.execute(ctx,'migration-command',command),before=structuredClone([...f.ds.rows]),calls=f.calls.length;
 await expect(f.commands.execute(ctx,'migration-command',{...command,draft:{...command.draft,common:{...command.draft.common,title:'Different'}}})).rejects.toThrow('already used');
 await expect(f.commands.status({...ctx,actorId:'foreign'},'migration-command')).rejects.toThrow();
 expect([...f.ds.rows]).toEqual(before);expect(f.calls).toHaveLength(calls);
 expect(await f.commands.execute(ctx,'migration-command',command)).toEqual(first);expect(await f.commands.status(ctx,'migration-command')).toEqual(first);expect(f.calls).toHaveLength(calls);
});


it('stale occurrence mapping preserves all business records; current revision keeps the stable local ID',async()=>{
 const f=fixture(),ref={connectionId,providerSessionId:f.raw.id};await f.sync.reconcile(ctx,ref);
 const id=f.ds.all(SessionOccurrence)[0].id;f.raw.occurrences[0].occurrence_id='replacement';await f.sync.reconcile(ctx,ref);
 const {SessionSyncCheckpoint}=await import('../src/shapes/models.js');const checkpoint=f.ds.all(SessionSyncCheckpoint)[0],revision=JSON.parse(checkpoint.pendingSnapshot).revision;
 const before=structuredClone([...f.ds.rows]),calls=f.calls.length;
 await expect(f.sync.resolveOccurrenceMapping(ctx,id,'replacement','stale')).rejects.toThrow();
 expect([...f.ds.rows]).toEqual(before);expect(f.calls).toHaveLength(calls);
 expect((await f.sync.resolveOccurrenceMapping(ctx,id,'replacement',revision)).state).toBe('synced');
 expect(f.ds.all(SessionOccurrence)[0]).toMatchObject({id,providerOccurrenceId:'replacement'});
});
it('foreign deauthorization cannot disconnect a grant; matching account revokes access without exposing tokens',async()=>{
 const f=fixture(),grants=new MainGraphZoomGrantStore(f.binding,new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32)}),f.coordinator,clock);
 await grants.connect(ctx,connectionId,{accessToken:'synthetic-access',refreshToken:'synthetic-refresh',accountId:'acct',hostUserId:'h',expiresAt:'2027-01-01T00:00:00Z',scopes:[]});
 const before=structuredClone([...f.ds.rows]);await expect(grants.disconnect(ctx,connectionId,'foreign-account')).rejects.toThrow();expect([...f.ds.rows]).toEqual(before);
 await grants.disconnect(ctx,connectionId,'acct');
 const purged=await grants.read(ctx,connectionId).then(()=>undefined,(error:unknown)=>error);
 expect(purged).toMatchObject({code:'grant-disconnected',status:409});expect(purged).not.toHaveProperty('grant');
 expect(JSON.stringify(purged)).not.toMatch(/synthetic-access|synthetic-refresh|accessToken/);
 expect((await grants.connection(ctx,connectionId))?.health).toBe('disconnected');expect(f.ds.all(ZoomGrantRecord)).toEqual([]);expect(f.ds.all(SessionConnection)).toHaveLength(1);
 const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,now:clock,fetcher:async()=>{throw Error('Unexpected transport');}});
 await expect(oauth.token(ctx,connectionId)).rejects.toMatchObject({code:'grant-disconnected'});expect(JSON.stringify([...f.ds.rows])).not.toMatch(/synthetic-access|synthetic-refresh/);
 await grants.connect(ctx,connectionId,{accessToken:'restored-access',refreshToken:'restored-refresh',accountId:'acct',hostUserId:'h',expiresAt:'2027-01-01T00:00:00Z',scopes:[]});
 expect((await grants.read(ctx,connectionId)).grant.accessToken).toBe('restored-access');
});
it('an in-flight callback cannot republish a deleted authorization; a fresh begin can',async()=>{
 const f=fixture(),grants=new MainGraphZoomGrantStore(f.binding,new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32)}),f.coordinator,clock);
 const siblingId='https://test.example/connection-sibling',redirectUri='https://test.example/callback';
 await grants.connect(ctx,connectionId,{accessToken:'synthetic-access',refreshToken:'synthetic-refresh',accountId:'acct',hostUserId:'h',expiresAt:'2027-01-01T00:00:00Z',scopes:[]});
 f.ds.seed(SessionConnection,{id:siblingId,...ctx,providerKind:'zoom',providerAccountId:'other-acct',grantedApplicationIds:['app-a'],health:'connected'});
 f.ds.seed(ZoomGrantRecord,{id:'sibling-grant',...ctx,connection:{id:siblingId},version:'sibling-version',encryptedGrant:'sibling-credential',state:'ready'});
 f.ds.seed(ZoomOAuthState,{id:'sibling-oauth',...ctx,actorId:ctx.actorId,connectionId:siblingId,redirectUri,encryptedVerifier:'sibling-verifier',expiresAt:new Date(clock().getTime()+60_000),used:false});
 f.ds.seed(ZoomOAuthState,{id:'foreign-oauth',organizationId:'foreign',applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main',actorId:ctx.actorId,connectionId,redirectUri,encryptedVerifier:'foreign-verifier',expiresAt:new Date(clock().getTime()+60_000),used:false});
 await grants.saveOAuthState(ctx,{state:'stale-nonce',connectionId,redirectUri,verifier:'stale',expiresAt:new Date(clock().getTime()+60_000)});
 let phase:'race'|'fresh'='race';
 const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[redirectUri],stateLifetimeMs:60_000,now:clock,fetcher:async url=>{
  if(String(url).includes('/oauth/token')){
   if(phase==='race')await grants.disconnect(ctx,connectionId,'acct');
   const accessToken=phase==='race'?'reattach-access':'fresh-access';
   return Response.json({access_token:accessToken,refresh_token:accessToken+'-refresh',expires_in:3600,scope:'read'});
  }
  return Response.json({id:'host-user',account_id:'acct'});
 }});
 const started=new URL(await oauth.begin(ctx,connectionId,redirectUri));
 await expect(oauth.complete(ctx,started.searchParams.get('state')??'', 'auth-code')).rejects.toThrow('OAuth state expired, used or unauthorized');
 await expect(oauth.complete(ctx,'stale-nonce','auth-code')).rejects.toThrow();
 await expect(grants.read(ctx,connectionId)).rejects.toMatchObject({code:'grant-disconnected'});
 expect(f.ds.all(ZoomGrantRecord)).toEqual([expect.objectContaining({id:'sibling-grant',encryptedGrant:'sibling-credential'})]);
 expect(f.ds.all(ZoomOAuthState).map(row=>row.id).sort()).toEqual(['foreign-oauth','sibling-oauth']);
 expect((await grants.connection(ctx,connectionId))?.health).toBe('disconnected');
 expect(JSON.stringify([...f.ds.rows])).not.toMatch(/reattach-access|synthetic-access/);
 phase='fresh';
 const failed=new URL(await oauth.begin(ctx,connectionId,redirectUri));
 const update=f.ds.updateQuery.bind(f.ds);
 const dropCredential=vi.spyOn(f.ds,'updateQuery').mockImplementation(query=>{
  const descriptor=query.toJSON();
  return descriptor.shape===ZoomGrantRecord.shape.id&&descriptor.data.encryptedGrant?Promise.resolve([]):update(query);
 });
 await expect(oauth.complete(ctx,failed.searchParams.get('state')??'','fresh-code')).rejects.toThrow('grant persistence unconfirmed');
 expect((await grants.connection(ctx,connectionId))?.health).toBe('disconnected');
 dropCredential.mockRestore();
 const fresh=new URL(await oauth.begin(ctx,connectionId,redirectUri));
 expect((await oauth.complete(ctx,fresh.searchParams.get('state')??'', 'fresh-code')).connectionId).toBe(connectionId);
 expect((await grants.read(ctx,connectionId)).grant.accessToken).toBe('fresh-access');
 expect((await grants.connection(ctx,connectionId))?.health).toBe('connected');
 expect(f.ds.all(ZoomGrantRecord)).toContainEqual(expect.objectContaining({id:'sibling-grant',encryptedGrant:'sibling-credential'}));
 expect(f.ds.all(ZoomOAuthState).some(row=>row.id==='foreign-oauth'&&row.encryptedVerifier==='foreign-verifier')).toBe(true);
 expect(f.ds.all(ZoomOAuthState).some(row=>row.id==='sibling-oauth')).toBe(true);
});
