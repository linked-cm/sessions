import {afterEach,describe,expect,it,vi} from 'vitest';
import {MainSessionOrganizerService,type MainOrganizerOptions} from '../src/backend/main/organizer.js';
import {createMainZoomServices} from '../src/backend/main/composition.js';
import {inputDto} from '../src/backend/host/dto.js';
import {MainReminderPolicyStore,ReminderSettingsConflictError,ReminderSettingsUnavailableError,type ReminderPolicyWrite} from '../src/backend/main/reminderPolicies.js';
import {Session,SessionConnection,SessionOccurrence,SessionRegistration,SessionReminderAudience,SessionReminderPolicy,SessionSyncCheckpoint,ZoomGrantRecord} from '../src/shapes/models.js';
import type {AuthorizedMainContext,SessionOperationStatus} from '../src/index.js';
import {mainContext as ctx,mainBinding,selectRows} from './fixtures/main-backend.js';
import {nonZoomProvider} from './fixtures/provider.js';
import {clock as dslClock,connectionId as dslConnectionId,ctx as dslCtx,fixture as mainDsl} from './fixtures/main-dsl.js';
import {MainGraphZoomGrantStore} from '../src/backend/main/grants.js';
import {MainZoomOAuth} from '../src/backend/main/oauth.js';
import {MainZoomConnector} from '../src/backend/main/provider.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
const secret='PRIVATE-SENTINEL',now=new Date('2026-11-01T18:00:00Z');
const common={title:'Call',kind:'meeting' as const,startUtc:'2026-11-01T19:00:00Z',endUtc:'2026-11-01T20:00:00Z',timezone:'UTC'};
const connection={id:'conn-a',providerKind:'zoom',providerAccountId:'account-a',health:'connected',grantedApplicationIds:['app-a'],credentialReference:secret};
const status:SessionOperationStatus={actorId:ctx.actorId,operationId:'op-a',requestedAt:now.toISOString(),state:'confirmed',sessionId:'session-a',revision:'r1'};
function fixture(){
  const h=mainBinding();let enabled=true;
  const provider={...nonZoomProvider(),create:vi.fn(),update:vi.fn(),cancel:vi.fn(),listImportable:vi.fn(async()=>({items:[{ref:{connectionId:'conn-a',providerSessionId:'123'},title:'Call',kind:'meeting' as const,joinUrl:secret}]}))};
  const oauth={begin:vi.fn(async()=> 'https://zoom.us/oauth/authorize'),complete:vi.fn(async()=>({connectionId:'conn-a',accessToken:secret})),options:{registeredRedirectUris:['https://example.test/callback']}};
  const grants={connectionId:vi.fn((_ctx:AuthorizedMainContext,key:string)=>'https://example.test/scoped-connection/'+key),read:vi.fn(async()=>({grant:{hostUserId:'trusted-host'},accessToken:secret}))};
  const commands={execute:vi.fn(async()=>({...status,raw:{token:secret}})),status:vi.fn(async()=>({...status,privateUrl:secret}))},
    sync={reconcile:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'}))};
  const authorize=vi.fn(async()=>{}),preview=vi.fn(async()=>({total:2,recipients:1,byChannel:{email:2},staleOccurrenceIds:[]}));
  const reminderPolicies={setConnection:vi.fn(async()=>({revision:'policy-r',private:secret})),setProviderAudience:vi.fn(async()=>({revision:'audience-r',private:secret})),getConnection:vi.fn<MainOrganizerOptions['reminderPolicies']['getConnection']>(async()=>({policy:null})),getProviderAudience:vi.fn<MainOrganizerOptions['reminderPolicies']['getProviderAudience']>(async()=>({audience:null}))};
  const options={binding:h.binding,publisher:{publish:async()=>{}},managementEnabled:()=>enabled,authorizeOrganizer:authorize,provider,oauth,grants,commands,sync,worker:()=>({enabled:false,running:false}),preview,reminderPolicies,now:()=>now} as unknown as MainOrganizerOptions;
  return {h,provider,oauth,grants,commands,sync,authorize,preview,reminderPolicies,service:new MainSessionOrganizerService(options),enabled:(value:boolean)=>{enabled=value;}};
}
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('main-only organizer DTO methods',()=>{
  it('positive-whitelist overview retains counts/mapping health and excludes private record fields',async()=>{
    const f=fixture();selectRows(SessionConnection,()=>[connection]);
    selectRows(Session,()=>[{id:'session-a',title:'Call',providerSessionId:'123',connection:{id:'conn-a'},revision:'r1',encrypted:secret}]);
    selectRows(SessionOccurrence,()=>[{id:'occ-a',session:{id:'session-a'},startUtc:new Date(common.startUtc),endUtc:new Date(common.endUtc),timezone:'UTC',state:'scheduled',revision:'r1',joinUrl:secret}]);
    selectRows(SessionRegistration,()=>[{session:{id:'session-a'},state:'approved',personId:secret,privateJoinReference:secret}]);
    selectRows(SessionSyncCheckpoint,()=>[{session:{id:'session-a'},state:'mapping-review',pendingSnapshot:secret}]);
    const result=await f.service.overview(ctx);expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.sessions[0]!.registrationCounts).toEqual({approved:1});expect(result.sessions[0]!.syncState).toBe('mapping-review');
    expect(result.worker).toEqual({enabled:false,running:false});expect(result).not.toHaveProperty('deliveryOwner');expect(result.scope.branchId).toBe('main');
  });
  it('shows a rejected or uncertain Zoom grant on the bound connection only',async()=>{
    const {ds,binding,coordinator}=mainDsl();
    const [stored]=ds.all(SessionConnection);
    const codec=new ZoomPrivateCodec({activeKeyId:'fixture',readKey:()=>new Uint8Array(32)});
    const grants=new MainGraphZoomGrantStore(binding,codec,coordinator);
    const id=grants.id(dslCtx,'zoom-grant',dslConnectionId);
    const encryptedGrant=codec.seal({accessToken:secret,refreshToken:'fixture',expiresAt:'2026-12-01T00:00:00Z',
      scopes:[],accountId:'acct',hostUserId:'host'},id+'|version-1');
    const linkedGrant={...dslCtx,id,connection:{id:dslConnectionId},version:'version-1',encryptedGrant};
    stored.credentialReference=linkedGrant.id;
    ds.seed(ZoomGrantRecord,{...linkedGrant,state:'ready'});
    ds.seed(ZoomGrantRecord,{...linkedGrant,id:'https://test.example/unbound-grant',state:'disconnected'});
    const foreignGrant={...linkedGrant,id:'https://test.example/foreign-grant',applicationId:'other-app',state:'disconnected'};
    ds.seed(ZoomGrantRecord,foreignGrant);
    const service=new MainSessionOrganizerService({...fixture().service.options,binding,grants});
    const health=async()=>{
      const overview=await service.overview(dslCtx);
      expect(JSON.stringify(overview)).not.toContain(secret);
      return overview.connections[0]?.health;
    };
    stored.credentialReference=foreignGrant.id;
    expect(await health()).toBe('unavailable');
    stored.credentialReference='https://test.example/missing-grant';
    expect(await health()).toBe('unavailable');
    stored.credentialReference=linkedGrant.id;
    expect(await health()).toBe('connected');
    ds.all(ZoomGrantRecord)[0].state='disconnected';
    expect(await health()).toBe('disconnected');
    ds.all(ZoomGrantRecord)[0].state='uncertain';
    expect(await health()).toBe('unavailable');
    expect(stored.health).toBe('connected');
    ds.all(ZoomGrantRecord)[0].state='ready';
    expect(await health()).toBe('connected');
  });
  it.each(['backlink','connection reference','noncanonical ID','account','version','encrypted grant'] as const)
  ('blocks discovery when the grant has a missing or mismatched %s',async mismatch=>{
    const {ds,binding,coordinator}=mainDsl();
    const codec=new ZoomPrivateCodec({activeKeyId:'fixture',readKey:()=>new Uint8Array(32)});
    const grants=new MainGraphZoomGrantStore(binding,codec,coordinator,dslClock);
    const grant={accessToken:'synthetic-token',refreshToken:'synthetic-refresh',expiresAt:'2026-11-07T00:00:00Z',
      scopes:['read'],hostUserId:'host',accountId:'acct'};
    await grants.connect(dslCtx,dslConnectionId,grant);
    const storedConnection=ds.all(SessionConnection)[0]!;
    const storedGrant=ds.all(ZoomGrantRecord)[0]!;
    const previousConnection=structuredClone(storedConnection),previousGrant=structuredClone(storedGrant);
    const other='https://test.example/other';
    if(mismatch==='backlink')storedGrant.connection={id:other};
    if(mismatch==='connection reference')storedConnection.credentialReference=other;
    if(mismatch==='noncanonical ID')storedGrant.id=storedConnection.credentialReference=other;
    if(mismatch==='account')storedConnection.providerAccountId='other-account';
    if(mismatch==='version')storedGrant.version='';
    if(mismatch==='encrypted grant')storedGrant.encryptedGrant='';
    const fetcher=vi.fn(async()=>Response.json({meetings:[{id:'2345',topic:'Fixture',type:2}]}));
    const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],
      stateLifetimeMs:60_000,now:dslClock,fetcher});
    const provider=new MainZoomConnector({binding,oauth,authorize:async()=>{},now:dslClock});
    const organizer=new MainSessionOrganizerService({...fixture().service.options,binding,oauth,grants,provider});
    expect((await organizer.overview(dslCtx)).connections[0]?.health).toBe('unavailable');
    await expect(organizer.listImportable(dslCtx,{connectionId:dslConnectionId})).rejects.toThrow('Zoom grant unavailable');
    expect(fetcher).not.toHaveBeenCalled();

    Object.assign(storedConnection,previousConnection);
    Object.assign(storedGrant,previousGrant);
    expect((await organizer.overview(dslCtx)).connections[0]?.health).toBe('connected');
    expect((await organizer.listImportable(dslCtx,{connectionId:dslConnectionId})).items).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(['rejected','reauthorized','healthy'] as const)('handles a retried Zoom read when the replacement is %s',async mode=>{
    const {binding,coordinator}=mainDsl();
    const codec=new ZoomPrivateCodec({activeKeyId:'fixture',readKey:()=>new Uint8Array(32)});
    const grants=new MainGraphZoomGrantStore(binding,codec,coordinator,dslClock);
    const initial={accessToken:'old',refreshToken:'old-refresh',expiresAt:'2026-11-07T00:00:00Z',
      scopes:['read'],hostUserId:'host',accountId:'acct'};
    await grants.connect(dslCtx,dslConnectionId,initial);
    let reads=0,rotations=0;
    const fetcher=vi.fn(async (url:RequestInfo|URL)=>{
      if(String(url).endsWith('/oauth/token')){
        rotations++;
        return Response.json({access_token:'fresh',refresh_token:'fresh-refresh',expires_in:3600,scope:'read'});
      }
      reads++;
      if(reads===1)return Response.json({code:124},{status:401});
      if(reads===2&&mode!=='healthy'){
        if(mode==='reauthorized')await grants.connect(dslCtx,dslConnectionId,{...initial,accessToken:'fresh',refreshToken:'consent-refresh'});
        return Response.json({code:124},{status:401});
      }
      return Response.json({meetings:[{id:'2345',topic:'Fixture',type:2}]});
    });
    const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],
      stateLifetimeMs:60_000,now:dslClock,fetcher});
    const provider=new MainZoomConnector({binding,oauth,authorize:async()=>{},now:dslClock});
    const organizer=new MainSessionOrganizerService({...fixture().service.options,binding,oauth,grants,provider});
    const list=()=>organizer.listImportable(dslCtx,{connectionId:dslConnectionId});
    if(mode==='healthy')expect((await list()).items).toHaveLength(1);
    else await expect(list()).rejects.toMatchObject({code:'grant-disconnected'});

    const view=await organizer.overview(dslCtx);
    expect(view.connections[0]?.health).toBe(mode==='rejected'?'disconnected':'connected');
    if(mode==='rejected'){
      await expect(list()).rejects.toMatchObject({code:'grant-disconnected'});
      expect(reads).toBe(2);
    }else{
      expect((await list()).items).toHaveLength(1);
      expect(reads).toBe(3);
    }
    expect(rotations).toBe(1);
  });
  it('off/draft/foreign actor refuse before any graph or provider calls and enabled main control works',async()=>{
    const f=fixture(),query=selectRows(SessionConnection,()=>[connection]);f.enabled(false);
    await expect(f.service.listImportable(ctx,{connectionId:'conn-a'})).rejects.toThrow('disabled');
    f.enabled(true);await expect(f.service.listImportable({...ctx,branchId:'draft'} as unknown as AuthorizedMainContext,{connectionId:'conn-a'})).rejects.toMatchObject({code:'access-denied'});
    await expect(f.service.listImportable({...ctx,actorId:'foreign'},{connectionId:'conn-a'})).rejects.toMatchObject({code:'access-denied'});
    expect(query).not.toHaveBeenCalled();expect(f.provider.listImportable).not.toHaveBeenCalled();
    expect((await f.service.listImportable(ctx,{connectionId:'conn-a'})).items).toEqual([{ref:{connectionId:'conn-a',providerSessionId:'123'},title:'Call',kind:'meeting'}]);
  });
  it('resource disablement during pending organizer admission refuses private access',async()=>{
    const f=fixture(),query=selectRows(SessionConnection,()=>[connection]);let done!:()=>void;
    f.authorize.mockImplementation(()=>new Promise<void>(resolve=>{done=resolve;}));const request=f.service.listImportable(ctx,{connectionId:'conn-a'});
    await vi.waitFor(()=>expect(f.authorize).toHaveBeenCalled());f.enabled(false);done();await expect(request).rejects.toThrow('disabled');expect(query).not.toHaveBeenCalled();
  });
  it('create uses server host only and no durable job status; invalid host selection reads no grant',async()=>{
    const f=fixture();selectRows(SessionConnection,()=>[connection]);
    await expect(f.service.createSession(ctx,{operationId:'op-a',connectionId:'conn-a',common,providerSettings:{version:1,hostUserId:'evil'} as never})).rejects.toThrow('Host');
    expect(f.grants.read).not.toHaveBeenCalled();expect(f.commands.execute).not.toHaveBeenCalled();
    expect(await f.service.createSession(ctx,{operationId:'op-a',connectionId:'conn-a',common,providerSettings:{version:1,type:2}})).toEqual(status);
    expect(f.commands.execute).toHaveBeenCalledWith(ctx,'op-a',expect.objectContaining({draft:expect.objectContaining({providerSettings:{version:1,type:2,hostUserId:'trusted-host'}})}));
    expect(f.provider.create).not.toHaveBeenCalled();
  });
  it('uncertain and mapping-review survive safe status without raw provider objects',async()=>{
    const f=fixture();f.commands.status.mockResolvedValueOnce({...status,state:'uncertain',reason:'persistence-unconfirmed',token:secret} as never);
    expect(await f.service.commandStatus(ctx,{operationId:'op-a'})).toEqual({operationId:'op-a',actorId:ctx.actorId,requestedAt:now.toISOString(),state:'uncertain',reason:'persistence-unconfirmed'});
    selectRows(SessionConnection,()=>[connection]);f.sync.reconcile.mockResolvedValueOnce({state:'mapping-review',sessionId:'session-a',missingProviderOccurrenceIds:['old-id'],raw:secret} as never);
    const result=await f.service.importSession(ctx,{operationId:'op-a',connectionId:'conn-a',providerSessionId:'123'});
    expect(result).toMatchObject({state:'mapping-review',missingProviderOccurrenceIds:['old-id']});expect(JSON.stringify(result)).not.toContain(secret);
  });
  it('registered callback choices and connection grant edits remain app-scoped',async()=>{
    const f=fixture(),query=selectRows(SessionConnection,()=>[]);
    await expect(f.service.beginConnection(ctx,{connectionId:'new',redirectUri:'https://evil.example/callback'})).rejects.toThrow('registered');
    expect(f.oauth.begin).not.toHaveBeenCalled();expect(await f.service.beginConnection(ctx,{connectionId:'new'})).toMatchObject({authorizationUrl:'https://zoom.us/oauth/authorize'});
    query.mockRestore();selectRows(SessionConnection,()=>[connection]);await expect(f.service.connectionGrants(ctx,{connectionId:'conn-a',grantedApplicationIds:['foreign']})).rejects.toThrow('app-scoped');
    expect(await f.service.completeConnection(ctx,{state:'state',code:'code'})).toEqual({connectionId:'conn-a'});
  });
  it('reconnecting an existing connection preserves its stored ID and preview strips adapter extras',async()=>{
    const f=fixture();selectRows(SessionConnection,()=>[connection]);
    expect((await f.service.beginConnection(ctx,{connectionId:'conn-a'})).connectionId).toBe('conn-a');expect(f.grants.connectionId).not.toHaveBeenCalled();
    f.preview.mockResolvedValueOnce({total:2,recipients:1,byChannel:{email:2},staleOccurrenceIds:['occ-a'],privateJoin:secret} as never);
    expect(await f.service.preview(ctx,{occurrenceId:'occ-a'})).toEqual({total:2,recipients:1,byChannel:{email:2},staleOccurrenceIds:['occ-a']});
    f.commands.status.mockResolvedValueOnce({...status,actorId:'someone-else'} as never);
    await expect(f.service.commandStatus(ctx,{operationId:'op-a'})).rejects.toThrow('attribution');
  });
  it('composition is inert, has no queue/ownership object and requires explicit private/actor ports',()=>{
    vi.useFakeTimers();const h=mainBinding(),fetcher=vi.fn(),readKey=vi.fn(()=>new Uint8Array(32));
    const services=createMainZoomServices({binding:h.binding,keyring:{activeKeyId:'synthetic',readKey},
      oauth:{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:['https://example.test/callback'],stateLifetimeMs:60000,fetcher},
      publisher:{publish:vi.fn()},managementEnabled:()=>false,authorizeOrganizer:vi.fn(),authorizeProvider:vi.fn(),
      preview:async()=>({total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]}),automation:{context:ctx,auditLoopMs:60000},
      registration:{accounts:{current:async()=>({accountId:'a',personId:'p',displayName:'User'})},generatedAddresses:{ensure:async()=>({mappingId:'m',address:'opaque@example.test'})},audience:{authorize:async()=>{}},previewMs:60000}});
    expect(services.tasks.started).toBe(false);expect(services.tasks.enabled).toBe(false);expect(services).not.toHaveProperty('jobs');
    expect(h.read).not.toHaveBeenCalled();expect(h.authorize).not.toHaveBeenCalled();expect(fetcher).not.toHaveBeenCalled();expect(readKey).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  });
});


describe('S1a retained organizer business boundaries',()=>{
  it('validates and forwards all expected occurrence windows with the selected series scope',async()=>{
    const f=fixture();
    selectRows(SessionConnection,()=>[connection]);
    selectRows(SessionOccurrence,()=>[{id:'occ-a',session:{id:'session-a'},providerOccurrenceId:'provider-occ'}]);
    selectRows(Session,()=>[{id:'session-a',connection:{id:'conn-a'},providerSessionId:'123'}]);
    const expectedOccurrences=[
      {startUtc:'2026-11-01T19:00:00.000Z',endUtc:'2026-11-01T20:00:00.000Z'},
      {startUtc:'2026-11-08T19:00:00.000Z',endUtc:'2026-11-08T20:00:00.000Z'},
    ];
    const request={operationId:'op-a',occurrenceId:'occ-a',expectedRevision:'r1',scope:'series' as const,
      common:{startUtc:expectedOccurrences[0]!.startUtc},expectedOccurrences};
    expect(()=>inputDto('organizer.updateSettings',{...request,expectedOccurrences:[{...expectedOccurrences[0],raw:secret}]},ctx.applicationId)).toThrow();
    expect(f.commands.execute).not.toHaveBeenCalled();
    expect(inputDto('organizer.updateSettings',request,ctx.applicationId).body).toEqual(request);
    await f.service.updateSettings(ctx,request);
    expect(f.commands.execute).toHaveBeenCalledExactlyOnceWith(ctx,'op-a',{
      kind:'update',ref:{connectionId:'conn-a',providerSessionId:'123'},
      edit:{scope:'series',expectedRevision:'r1',common:request.common,expectedOccurrences},
    },'series');
  });
  it('import returns only safe confirmed status and routes exact occurrence versus series edits',async()=>{
    const f=fixture();selectRows(SessionConnection,()=>[connection]);
    f.sync.reconcile.mockResolvedValueOnce({state:'synced',sessionId:'session-a',revision:'r1',privateProvider:secret} as never);
    const result=await f.service.importSession(ctx,{operationId:'op-a',connectionId:'conn-a',providerSessionId:'123'});
    expect(result).toEqual(status);expect(JSON.stringify(result)).not.toContain(secret);
    let providerOccurrenceId='provider-occ';
    selectRows(SessionOccurrence,()=>[{id:'occ-a',session:{id:'session-a'},providerOccurrenceId}]);
    selectRows(Session,()=>[{id:'session-a',connection:{id:'conn-a'},providerSessionId:'123'}]);
    for(const scope of ['occurrence','series'] as const){
      await f.service.updateSettings(ctx,{operationId:'op-a',occurrenceId:'occ-a',expectedRevision:'r1',scope,common:{title:'Updated'}});
      expect(f.commands.execute).toHaveBeenLastCalledWith(ctx,'op-a',{kind:'update',ref:{connectionId:'conn-a',providerSessionId:'123',...(scope==='occurrence'?{providerOccurrenceId:'provider-occ'}:{})},edit:{scope,expectedRevision:'r1',common:{title:'Updated'}}},'series');
    }
    providerOccurrenceId='single';
    f.commands.execute.mockResolvedValueOnce({...status,operationId:'op-single',raw:{token:secret}});
    await f.service.updateSettings(ctx,{operationId:'op-single',occurrenceId:'occ-a',expectedRevision:'r1',scope:'occurrence',common:{title:'Updated'}});
    expect(f.commands.execute).toHaveBeenLastCalledWith(ctx,'op-single',{
      kind:'update',ref:{connectionId:'conn-a',providerSessionId:'123',providerOccurrenceId:'single'},
      edit:{scope:'occurrence',expectedRevision:'r1',common:{title:'Updated'}},
    },'series');
    expect(f.provider.update).not.toHaveBeenCalled();
  });
  it('missing, foreign-provider and ungranted connections refuse effects with a granted positive control',async()=>{
    const f=fixture();let rows:unknown[]=[];selectRows(SessionConnection,()=>rows);
    for(const value of [[],[{...connection,providerKind:'foreign'}],[{...connection,grantedApplicationIds:['foreign-app']}]]){
      rows=value;await expect(f.service.listImportable(ctx,{connectionId:'conn-a'})).rejects.toThrow();
      await expect(f.service.createSession(ctx,{operationId:'op-a',connectionId:'conn-a',common,providerSettings:{version:1}})).rejects.toThrow();
    }
    expect(f.provider.listImportable).not.toHaveBeenCalled();expect(f.commands.execute).not.toHaveBeenCalled();expect(f.grants.read).not.toHaveBeenCalled();
    rows=[connection];expect((await f.service.listImportable(ctx,{connectionId:'conn-a'})).items).toHaveLength(1);
  });
  it('preview remains read-only and fails visibly for a refused scope without invoking any provider or command',async()=>{
    const f=fixture();f.preview.mockRejectedValueOnce(Error('Reminder scope refused'));
    await expect(f.service.preview(ctx,{occurrenceId:'foreign-occurrence'})).rejects.toThrow('scope refused');
    expect(await f.service.preview(ctx,{occurrenceId:'occ-a'})).toEqual({total:2,recipients:1,byChannel:{email:2},staleOccurrenceIds:[]});
    expect(f.preview).toHaveBeenLastCalledWith(ctx,'occ-a');expect(f.commands.execute).not.toHaveBeenCalled();expect(f.grants.read).not.toHaveBeenCalled();expect(f.oauth.begin).not.toHaveBeenCalled();expect(f.provider.listImportable).not.toHaveBeenCalled();
  });
  it('reminder settings delegate the exact context and input and return only revision',async()=>{
    const f=fixture();
    const policy:ReminderPolicyWrite={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'};
    const connectionInput={connectionId:'conn-a',expectedRevision:null,policy};
    const audienceInput={sessionId:'session-a',expectedRevision:'r1' as string|null,enabled:false};
    expect(await f.service.setConnectionReminderPolicy(ctx,connectionInput)).toEqual({revision:'policy-r'});
    expect(f.reminderPolicies.setConnection).toHaveBeenCalledTimes(1);
    expect(f.reminderPolicies.setConnection).toHaveBeenCalledWith(ctx,connectionInput);
    expect(await f.service.setProviderAudience(ctx,audienceInput)).toEqual({revision:'audience-r'});
    expect(f.reminderPolicies.setProviderAudience).toHaveBeenCalledTimes(1);
    expect(f.reminderPolicies.setProviderAudience).toHaveBeenCalledWith(ctx,audienceInput);
    expect(Object.keys(await f.service.setConnectionReminderPolicy(ctx,connectionInput))).toEqual(['revision']);
    expect(JSON.stringify(await f.service.setProviderAudience(ctx,audienceInput))).not.toContain(secret);
  });
  it('disabled management refuses reminder settings before the store while an enabled neighbor still runs',async()=>{
    const f=fixture();
    const policy:ReminderPolicyWrite={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'};
    f.enabled(false);
    await expect(f.service.setConnectionReminderPolicy(ctx,{connectionId:'conn-a',expectedRevision:null,policy})).rejects.toThrow('disabled');
    await expect(f.service.setProviderAudience(ctx,{sessionId:'session-a',expectedRevision:null,enabled:true})).rejects.toThrow('disabled');
    expect(f.reminderPolicies.setConnection).not.toHaveBeenCalled();expect(f.reminderPolicies.setProviderAudience).not.toHaveBeenCalled();
    f.enabled(true);
    expect(await f.service.preview(ctx,{occurrenceId:'occ-a'})).toEqual({total:2,recipients:1,byChannel:{email:2},staleOccurrenceIds:[]});
    expect(f.reminderPolicies.setConnection).not.toHaveBeenCalled();expect(f.reminderPolicies.setProviderAudience).not.toHaveBeenCalled();
    expect(await f.service.setConnectionReminderPolicy(ctx,{connectionId:'conn-a',expectedRevision:null,policy})).toEqual({revision:'policy-r'});
    expect(await f.service.setProviderAudience(ctx,{sessionId:'session-a',expectedRevision:null,enabled:true})).toEqual({revision:'audience-r'});
    expect(f.reminderPolicies.setConnection).toHaveBeenCalledOnce();expect(f.reminderPolicies.setProviderAudience).toHaveBeenCalledOnce();
  });
});


it('an unowned OAuth key yields only an app-scoped Main connection ID and never selects the supplied foreign IRI',async()=>{
 const {MainGraphZoomGrantStore,SessionProcessCoordinator}=await import('../src/mainBackend.js');
 const {ZoomPrivateCodec}=await import('../src/backend/providers/zoom/ZoomPrivateCodec.js');
 const f=fixture(),actual=new MainGraphZoomGrantStore(f.h.binding,new ZoomPrivateCodec({activeKeyId:'test',readKey:()=>new Uint8Array(32)}),new SessionProcessCoordinator());
 selectRows(SessionConnection,()=>[]);f.grants.connectionId.mockImplementation((context,key)=>actual.connectionId(context,key));
 for(const key of ['new-connection','https://foreign.example/connection']){
  const result=await f.service.beginConnection(ctx,{connectionId:key});
  expect(result.connectionId).not.toBe(key);expect(actual.generatedId(ctx,'session-connection',result.connectionId)).toBe(true);
  expect(f.oauth.begin).toHaveBeenLastCalledWith(ctx,result.connectionId,'https://example.test/callback');
 }
 expect(f.grants.read).not.toHaveBeenCalled();expect(f.commands.execute).not.toHaveBeenCalled();
});

const dslSessionId='https://test.example/session';
const dslPolicy:ReminderPolicyWrite={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'};
function dslWrites(f:ReturnType<typeof mainDsl>){return f.ds.queries.filter((query:{data?:unknown;where?:unknown})=>query.data!==undefined);}

it('a denied organizer is access denial for existing stale, absent, and current revisions, and an authorized stale revision conflicts',async()=>{
  const f=mainDsl();
  f.ds.seed(Session,{id:dslSessionId,...dslCtx,connection:{id:dslConnectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
  let allowed=false;
  const store=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{if(!allowed)throw new Error('organizer refused');},()=>true);
  const absent=store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:null,policy:dslPolicy});
  await expect(absent).rejects.toThrow('organizer refused');
  expect(f.ds.all(SessionReminderPolicy)).toHaveLength(0);expect(dslWrites(f)).toHaveLength(0);
  allowed=true;
  const created=await store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:null,policy:dslPolicy});
  const revision=f.ds.all(SessionReminderPolicy)[0].revision;
  expect(revision).toBe(created.revision);
  allowed=false;
  for(const expectedRevision of ['stale-revision',null,created.revision] as const){
    await expect(store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision,policy:dslPolicy})).rejects.toThrow('organizer refused');
    await expect(store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision,enabled:true})).rejects.toThrow('organizer refused');
  }
  expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(created.revision);
  expect(f.ds.all(SessionReminderAudience)).toHaveLength(0);
  const writes=dslWrites(f).length;
  allowed=true;
  await expect(store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:'stale-revision',policy:{...dslPolicy,staleData:'suppress'}})).rejects.toBeInstanceOf(ReminderSettingsConflictError);
  await expect(store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:'stale-revision',enabled:false})).rejects.toBeInstanceOf(ReminderSettingsConflictError);
  expect(dslWrites(f)).toHaveLength(writes);
  expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(created.revision);expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('last-known');
});

it('create persists policy and audience revision and refs in one query, and a later disable leaves that row coherent',async()=>{
  const f=mainDsl();
  f.ds.seed(Session,{id:dslSessionId,...dslCtx,connection:{id:dslConnectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
  let enabled=true;
  const store=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>enabled);
  const create=f.ds.createQuery.bind(f.ds);
  f.ds.createQuery=async(query:Parameters<typeof create>[0])=>{const result=await create(query);enabled=false;return result;};
  const policy=await store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:null,policy:dslPolicy});
  expect(enabled).toBe(false);expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(policy.revision);expect(f.ds.all(SessionReminderPolicy)[0].connection.id).toBe(dslConnectionId);expect(f.ds.all(SessionReminderPolicy)[0].enabled).toBe(true);
  enabled=true;
  const audience=await store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:null,enabled:true});
  expect(enabled).toBe(false);expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(audience.revision);expect(f.ds.all(SessionReminderAudience)[0].session.id).toBe(dslSessionId);expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(true);
  const writes=dslWrites(f);
  expect(writes).toHaveLength(2);expect(writes.every(query=>query.where===undefined)).toBe(true);
  expect(JSON.stringify(writes[0])).toContain(policy.revision);expect(JSON.stringify(writes[0])).toContain(dslConnectionId);
  expect(JSON.stringify(writes[1])).toContain(audience.revision);expect(JSON.stringify(writes[1])).toContain(dslSessionId);
  const policyRow=f.ds.all(SessionReminderPolicy)[0],audienceRow=f.ds.all(SessionReminderAudience)[0];
  expect(policyRow.revision).toBe(policy.revision);expect(policyRow.connection.id).toBe(dslConnectionId);
  expect(audienceRow.revision).toBe(audience.revision);expect(audienceRow.session.id).toBe(dslSessionId);expect(audienceRow.enabled).toBe(true);
  enabled=false;
  await expect(store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:policy.revision,policy:{...dslPolicy,enabled:false}})).rejects.toThrow('disabled');
  await expect(store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:audience.revision,enabled:false})).rejects.toThrow('disabled');
  expect(dslWrites(f)).toHaveLength(2);
  expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(policy.revision);expect(f.ds.all(SessionReminderPolicy)[0].enabled).toBe(true);
  expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(audience.revision);expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(true);
  enabled=true;
  const policyUpdated=await store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:policy.revision,policy:{...dslPolicy,enabled:false}});
  const audienceUpdated=await store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:audience.revision,enabled:false});
  expect(policyUpdated.revision).toBe(f.ds.all(SessionReminderPolicy)[0].revision);expect(f.ds.all(SessionReminderPolicy)[0].enabled).toBe(false);
  expect(audienceUpdated.revision).toBe(f.ds.all(SessionReminderAudience)[0].revision);expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(false);
  expect(dslWrites(f).filter(query=>query.where!==undefined)).toHaveLength(2);
});

it('a management disable during the last connection read refuses both setters, then the same setter persists',async()=>{
  for(const route of ['policy','audience'] as const){
    const f=mainDsl();
    f.ds.seed(Session,{id:dslSessionId,...dslCtx,connection:{id:dslConnectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
    let enabled=true;
    const store=new MainReminderPolicyStore(f.binding,f.coordinator,async()=>{},()=>enabled);
    const select=f.ds.selectQuery.bind(f.ds);let consumed=false;let release!:()=>void;const entered=new Promise<void>(resolve=>{release=resolve;});let resume!:()=>void;const held=new Promise<void>(resolve=>{resume=resolve;});
    f.ds.selectQuery=async(query:Parameters<typeof select>[0])=>{const result=await select(query);if(!consumed&&query.toJSON().shape===SessionConnection.shape.id){consumed=true;release();await held;}return result;};
    const pending=route==='policy'?store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:null,policy:dslPolicy}):store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:null,enabled:true});
    await entered;enabled=false;resume();
    await expect(pending).rejects.toThrow('disabled');expect(dslWrites(f)).toHaveLength(0);
    enabled=true;
    const saved=route==='policy'?await store.setConnection(dslCtx,{connectionId:dslConnectionId,expectedRevision:null,policy:dslPolicy}):await store.setProviderAudience(dslCtx,{sessionId:dslSessionId,expectedRevision:null,enabled:true});
    const row=route==='policy'?f.ds.all(SessionReminderPolicy)[0]:f.ds.all(SessionReminderAudience)[0];
    expect(saved.revision).toBe(row.revision);expect(consumed).toBe(true);
  }
});


describe('safe organizer reminder settings reload',()=>{
  it('projects exact saved values and server revisions without aliasing or leaking injected private metadata',async()=>{
    const f=fixture(),policy={...dslPolicy,revision:'saved-r',offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'}};
    const injected=Object.assign({...policy,reminderTemplate:Object.assign({...policy.reminderTemplate},{email:secret})},{private:secret});
    f.reminderPolicies.getConnection.mockResolvedValue(Object.assign({policy:injected},{private:secret}));
    f.reminderPolicies.getProviderAudience.mockResolvedValue({audience:Object.assign({source:'provider-registry' as const,enabled:false,revision:'audience-r'},{health:secret,private:secret})});
    const result=await f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'});
    expect(result).toEqual({policy});expect(JSON.stringify(result)).not.toContain(secret);
    expect(f.reminderPolicies.getConnection).toHaveBeenCalledWith(ctx,{connectionId:'conn-a'});
    Reflect.set(result.policy!.offsetsMinutes,result.policy!.offsetsMinutes.length,99);result.policy!.reminderTemplate.key='changed';
    expect(injected.offsetsMinutes).toEqual([30,5]);expect(injected.reminderTemplate.key).toBe('session.reminder');
    expect(await f.service.getProviderAudience(ctx,{sessionId:'session-a'})).toEqual({audience:{source:'provider-registry',enabled:false,revision:'audience-r'}});
    expect(f.reminderPolicies.getProviderAudience).toHaveBeenCalledWith(ctx,{sessionId:'session-a'});
    f.reminderPolicies.getConnection.mockResolvedValue({policy:null});f.reminderPolicies.getProviderAudience.mockResolvedValue({audience:null});
    expect(await f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'})).toEqual({policy:null});
    expect(await f.service.getProviderAudience(ctx,{sessionId:'session-a'})).toEqual({audience:null});
  });
  it('refuses invalid injected values finitely and rechecks management after the awaited getter',async()=>{
    const f=fixture();
    f.reminderPolicies.getConnection.mockResolvedValue({policy:{...dslPolicy,revision:'saved-r',offsetsMinutes:[-1]}});
    await expect(f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'})).rejects.toBeInstanceOf(ReminderSettingsUnavailableError);
    f.enabled(false);f.reminderPolicies.getConnection.mockClear();
    await expect(f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'})).rejects.toThrow('disabled');expect(f.reminderPolicies.getConnection).not.toHaveBeenCalled();
    f.enabled(true);let resume!:()=>void;const held=new Promise<void>(resolve=>{resume=resolve;});
    f.reminderPolicies.getConnection.mockImplementation(async()=>{await held;return {policy:null};});
    const pending=f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'});f.enabled(false);resume();
    await expect(pending).rejects.toThrow('disabled');
    f.enabled(true);f.reminderPolicies.getConnection.mockResolvedValue({policy:null});
    expect(await f.service.getConnectionReminderPolicy(ctx,{connectionId:'conn-a'})).toEqual({policy:null});
  });
});
