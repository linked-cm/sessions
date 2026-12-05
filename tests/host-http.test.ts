import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSessionHttpHandler,sessionHostRoutes} from '../src/backend/host/http.js';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {outputDto} from '../src/backend/host/dto.js';
import {connectionId} from './fixtures/main-dsl.js';
import {Session,SessionConnection,SessionReminderAudience,SessionReminderPolicy,ZoomOAuthState} from '../src/shapes/models.js';
import {ReminderSettingsConflictError,ReminderSettingsUnavailableError} from '../src/backend/main/reminderPolicies.js';
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('fixed HTTP host boundary (unit verifier ports)',()=>{
  it('valid configured overview reaches actual Main graph reads with delivery disabled and exact immutable byte correlation',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),raw=' {"connectionId":'+JSON.stringify(connectionId)+',"grantedApplicationIds":["app-a"]} ';
    const response=await handler(new Request('https://app.example/sessions/runtime/organizer/connectionGrants',{method:'POST',headers:{'content-type':'application/json'},body:raw}));
    expect(response.status).toBe(200);expect(await response.json()).toEqual({id:connectionId,grantedApplicationIds:['app-a']});
    const bound=f.authenticate.mock.calls[0]![0];expect(new TextDecoder().decode(Uint8Array.from(bound.bodyBytes))).toBe(raw);expect(Object.isFrozen(bound.bodyBytes)).toBe(true);expect(bound.resources).toEqual([{kind:'connection',id:connectionId}]);expect(f.close).toHaveBeenCalledOnce();
    expect((await handler(f.request())).status).toBe(200);expect(f.fetcher).not.toHaveBeenCalled();expect(runtime.components.worker.running).toBe(false);await runtime.stop();
  });
  it.each(['method','url','hash','instance','dataset','actor','draft','app','expiry','verifier-denial'] as const)('wrong %s binding has zero private I/O; retained verified control succeeds',async field=>{
    const f=hostFixture(),original=f.authenticate.getMockImplementation()!;
    f.authenticate.mockImplementation(async request=>{if(field==='verifier-denial')throw Error('denied');const result=await original(request);
      if(field==='method')return {...result,method:'GET'} as never;if(field==='url')return {...result,url:result.url+'/other'};
      if(field==='hash')return {...result,bodySha256:'0'.repeat(64)};if(field==='instance')return {...result,runtimeInstanceId:'replacement'};
      if(field==='dataset')return {...result,runtime:{...result.runtime,datasetConnectionId:'foreign'}};
      if(field==='actor')return {...result,context:{...ctx,actorId:'forged'}};if(field==='draft')return {...result,context:{...ctx,branchId:'draft'}} as never;
      if(field==='app')return {...result,context:{...ctx,applicationId:'foreign'}};return {...result,expiresAt:Date.now()-1};});
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);expect((await handler(f.request())).status).toBe(403);expect(f.ds.queries).toHaveLength(0);
    f.authenticate.mockImplementation(original);expect((await handler(f.request())).status).toBe(200);await runtime.stop();
  });
  it('unknown paths/methods, posted identity, nested extras and empty exact subscriptions reject before verifier or graph',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const invalid=[f.request('organizer/arbitrary'),new Request('https://app.example/sessions/runtime/organizer/overview',{method:'GET'}),
      f.request('organizer/overview',{actorId:ctx.actorId}),f.request('organizer/overview',{scope:{branchId:'main'}}),
      f.request('events',{mode:'sessions',sessionIds:[]}),f.request('events',{mode:'collection',sessionIds:['x']}),
      f.request('registration/resolveJoin',{ref:{applicationId:'foreign',occurrenceId:'occ'}}),
      f.request('registration/register',{ref:{applicationId:ctx.applicationId,occurrenceId:'occ'},input:{scope:'occurrence',idempotencyKey:'key',personId:'forged'}}),
      f.request('organizer/createSession',{operationId:'op',connectionId,common:{title:'Call',kind:'meeting',startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'},providerSettings:{version:1,settings:{breakout_room:{enable:true,rooms:[{name:'One',participants:['a'],secret:'bad'}]}}}}),
      new Request('https://app.example/sessions/runtime/organizer/overview?other=1',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),
      new Request('https://other.example/sessions/runtime/organizer/overview',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),
      f.request('organizer/overview',JSON.parse('{"__proto__":{}}'))];
    for(const request of invalid)expect((await handler(request)).status).toBeGreaterThanOrEqual(400);
    expect(f.authenticate).not.toHaveBeenCalled();expect(f.ds.queries).toHaveLength(0);expect((await handler(f.request())).status).toBe(200);await runtime.stop();
  });
  it.each(['revoked','expired','replacement'] as const)('%s between physical read and write refuses the write and permits a newly admitted control',async change=>{
    vi.useFakeTimers();const f=hostFixture(),read=f.raw.selectQuery.bind(f.raw);let once=true;
    vi.spyOn(f.raw,'selectQuery').mockImplementation(async query=>{const result=await read(query);if(once){once=false;
      if(change==='revoked')f.resource.mockRejectedValue(Error('revoked'));if(change==='expired')vi.setSystemTime(Date.now()+60001);if(change==='replacement')f.current.mockReturnValue(false);}return result;});
    const write=vi.spyOn(f.raw,'updateQuery'),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    expect((await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:[]}))).status).toBe(403);expect(write).not.toHaveBeenCalled();
    f.resource.mockResolvedValue(undefined);f.current.mockReturnValue(true);expect((await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:['app-a']}))).status).toBe(200);expect(write).toHaveBeenCalledOnce();await runtime.stop();
  });
  it('post-write revocation withholds output without falsely promising rollback',async()=>{
    const f=hostFixture(),write=f.raw.updateQuery.bind(f.raw);vi.spyOn(f.raw,'updateQuery').mockImplementation(async query=>{const result=await write(query);f.resource.mockRejectedValue(Error('revoked after write'));return result;});
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);expect((await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:[]}))).status).toBe(403);
    expect(f.ds.all(SessionConnection)[0].grantedApplicationIds).toEqual([]);f.resource.mockResolvedValue(undefined);await runtime.stop();
  });
  it('stalled graph work returns at deadline, closes retained authority once, and blocks replacement until drain',async()=>{
    vi.useFakeTimers();const f=hostFixture(),entered=deferred<void>(),held=deferred<void>(),read=f.raw.selectQuery.bind(f.raw);let once=true;
    vi.spyOn(f.raw,'selectQuery').mockImplementation(async query=>{if(once){once=false;entered.resolve();await held.promise;}return read(query);});
    const runtime=f.make(),handler=createSessionHttpHandler(runtime),response=handler(f.request());await entered.promise;
    await vi.advanceTimersByTimeAsync(10001);expect((await response).status).toBe(403);expect(f.close).toHaveBeenCalledOnce();
    let stopped=false;const stopping=runtime.stop().then(()=>{stopped=true;});await Promise.resolve();expect(stopped).toBe(false);
    const next=f.make();await expect(next.runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();held.resolve();await stopping;
    expect((await next.runNative(ctx,c=>c.services.organizer.overview(ctx))).connections).toHaveLength(1);await next.stop();expect(f.close).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  });
  it('forwarded graph failures remain failures and errors/invalid outputs reveal no private payload',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),read=vi.spyOn(f.raw,'selectQuery').mockRejectedValueOnce(Error('PRIVATE-SENTINEL'));
    const error=await handler(f.request());expect(error.status).toBe(403);expect(await error.text()).not.toContain('PRIVATE-SENTINEL');read.mockRestore();
    const overview=vi.spyOn(runtime.components.services.organizer,'overview').mockResolvedValue({private:'PRIVATE-SENTINEL'} as never);
    const bad=await handler(f.request());expect(bad.status).toBe(503);expect(await bad.text()).not.toContain('PRIVATE-SENTINEL');overview.mockRestore();
    expect((await handler(f.request())).status).toBe(200);await runtime.stop();
  });
  it('OAuth secret revocation after real one-use consumption never reaches token HTTP and valid literal/resolver exchange is covered separately',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const begun=await handler(f.request('organizer/beginConnection',{connectionId}));expect(begun.status).toBe(200);
    const state=new URL((await begun.json()).authorizationUrl).searchParams.get('state')!;
    f.secret.mockImplementation(async()=>{f.resource.mockRejectedValue(Error('revoked'));return 'fixture-secret';});
    expect((await handler(f.request('organizer/completeConnection',{state,code:'fixture-code'}))).status).toBe(503);
    expect(f.secret).toHaveBeenCalledOnce();expect(f.fetcher).not.toHaveBeenCalled();expect(f.ds.all(ZoomOAuthState)[0].used).toBe(true);
    f.resource.mockResolvedValue(undefined);const replay=await handler(f.request('organizer/completeConnection',{state,code:'fixture-code'}));expect(replay.status).toBe(403);expect(f.fetcher).not.toHaveBeenCalled();await runtime.stop();
  });
  it('all literal organizer and registration routes map to exactly their typed operation; extras are refused',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),organizer=runtime.components.services.organizer,registration=runtime.components.services.registration;
    const status={operationId:'op',actorId:ctx.actorId,requestedAt:new Date().toISOString(),state:'processing' as const};
    const cases:Array<[string,unknown,object,string,unknown]>=[
      ['organizer/beginConnection',{connectionId},organizer,'beginConnection',{connectionId,authorizationUrl:'https://zoom.us/oauth/authorize'}],
      ['organizer/completeConnection',{state:'state',code:'code'},organizer,'completeConnection',{connectionId}],
      ['organizer/listImportable',{connectionId,cursor:'cursor'},organizer,'listImportable',{items:[]}],
      ['organizer/importSession',{operationId:'op',connectionId,providerSessionId:'123'},organizer,'importSession',status],
      ['organizer/createSession',{operationId:'op',connectionId,common:{title:'Call',kind:'meeting',startUtc:'2026-12-01T01:00:00Z',endUtc:'2026-12-01T02:00:00Z',timezone:'UTC'},providerSettings:{version:1}},organizer,'createSession',status],
      ['organizer/updateSettings',{operationId:'op',occurrenceId:'occ',expectedRevision:'r',scope:'series',providerSettings:{settings:{waiting_room:true}}},organizer,'updateSettings',status],
      ['organizer/commandStatus',{operationId:'op'},organizer,'commandStatus',status],
      ['organizer/preview',{occurrenceId:'occ'},organizer,'preview',{total:0,recipients:0,byChannel:{},staleOccurrenceIds:[]}],
      ['organizer/getSeriesReminderPolicy',{sessionId:'https://test.example/series'},organizer,'getSeriesReminderPolicy',{policy:null}],
      ['organizer/setSeriesReminderPolicy',{sessionId:'https://test.example/series',expectedRevision:null,policy:{enabled:true,offsetsMinutes:[60],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:false,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'suppress'}},organizer,'setSeriesReminderPolicy',{revision:'new'}],
      ['registration/register',{ref:{applicationId:ctx.applicationId,occurrenceId:'occ'},input:{scope:'occurrence',idempotencyKey:'key'}},registration,'register',{state:'approved',registrationId:'registration'}],
      ['registration/previewIdentityChange',{registrationId:'registration',input:{route:'account-email'}},registration,'previewIdentityChange',{id:'preview',personId:'person',registrationId:'registration',registrationRevision:'r',policyRevision:'p',oldEmail:'old@example.test',newEmail:'new@example.test',route:'account-email',coveredOccurrenceIds:['occ'],providerLinkMayChange:true,expiresAt:new Date().toISOString()}],
      ['registration/confirmIdentityChange',{previewId:'preview',idempotencyKey:'key'},registration,'confirmIdentityChange',{state:'approved',registrationId:'registration'}],
      ['registration/cancelRegistration',{registrationId:'registration'},registration,'cancelRegistration',undefined],
      ['registration/resolveJoin',{ref:{applicationId:ctx.applicationId,occurrenceId:'occ'}},registration,'resolveJoin',{ok:false,reason:'not-registered'}],
      ['organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy:{enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known'}},organizer,'setConnectionReminderPolicy',{revision:'rev'}],
      ['organizer/setProviderAudience',{sessionId:'https://test.example/session',expectedRevision:null,enabled:true},organizer,'setProviderAudience',{revision:'rev'}],
      ['organizer/getConnectionReminderPolicy',{connectionId},organizer,'getConnectionReminderPolicy',{policy:null}],
      ['organizer/getProviderAudience',{sessionId:'https://test.example/session'},organizer,'getProviderAudience',{audience:null}],
      ['organizer/getOccurrenceReminders',{occurrenceId:'occ'},organizer,'getOccurrenceReminders',{state:'ready',generation:'generation'}],
      ['organizer/setOccurrenceRemindersPaused',{occurrenceId:'occ',expectedGeneration:'generation',paused:true},organizer,'setOccurrenceRemindersPaused',{state:'paused',generation:'paused-generation'}],
      ['organizer/reconcileProviderRegistrants',{sessionId:'https://test.example/session'},organizer,'reconcileProviderRegistrants',{state:'synced',counts:{present:0,approved:0,pending:0,rejected:0,missing:0}}],
    ];
    for(const [route,body,target,method,result] of cases){const spy=vi.spyOn(target as Record<string,(...args:unknown[])=>Promise<unknown>>,method).mockResolvedValue(result);
      expect((await handler(f.request(route,{...body as object,actorId:'forged'}))).status).toBe(400);expect(spy).not.toHaveBeenCalled();
      expect((await handler(f.request(route,body))).status).toBe(200);expect(spy).toHaveBeenCalledOnce();expect(spy.mock.calls[0]![0]).toEqual(ctx);spy.mockRestore();}
    expect(Object.keys(sessionHostRoutes)).toHaveLength(27);await runtime.stop();
  });
  const sessionId='https://test.example/session';
  const siblingSessionId='https://test.example/session-b';
  const siblingConnectionId='https://test.example/connection-b';
  const reminderPolicy={enabled:true,offsetsMinutes:[30,5],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known' as const};
  function seedSessions(f:ReturnType<typeof hostFixture>){
    f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting-synthetic',title:'Synthetic call',revision:'session-r'});
    f.ds.seed(Session,{id:siblingSessionId,...ctx,connection:{id:siblingConnectionId},providerSessionId:'meeting-sibling',title:'Sibling call',revision:'session-b'});
    f.ds.seed(SessionConnection,{id:siblingConnectionId,...ctx,providerKind:'zoom',providerAccountId:'acct-b',grantedApplicationIds:['app-a'],health:'connected'});
  }
  it('reminder settings reject strict input before authenticate and persist revision-only policy and audience',async()=>{
    const f=hostFixture();seedSessions(f);const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const base={connectionId,expectedRevision:null,policy:reminderPolicy};
    const invalid:unknown[]=[
      {connectionId,policy:reminderPolicy},
      {connectionId,expectedRevision:undefined,policy:reminderPolicy},
      {connectionId,expectedRevision:'',policy:reminderPolicy},
      {connectionId,expectedRevision:1,policy:reminderPolicy},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,revision:'posted'}},
      {...base,scope:{branchId:'main'}},
      {...base,actorId:ctx.actorId},
      {...base,email:'person@example.test'},
      {...base,name:'Person'},
      {...base,joinURL:'https://zoom.example/j/1'},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,enabled:'yes'}},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,notifyChanges:1}},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,reminderTemplate:{key:'session.reminder',version:'1',body:'hello'}}},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,channels:[1]}},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,lateGraceMinutes:-1}},
      {connectionId,expectedRevision:null,policy:{...reminderPolicy,staleData:'keep'}},
      {sessionId,enabled:true},
      {sessionId,expectedRevision:'',enabled:true},
      {sessionId,expectedRevision:null,enabled:'true'},
    ];
    for(const body of invalid){
      const route='policy' in (body as object)?'organizer/setConnectionReminderPolicy':'organizer/setProviderAudience';
      expect((await handler(f.request(route,body))).status).toBeGreaterThanOrEqual(400);
    }
    expect(f.authenticate).not.toHaveBeenCalled();expect(f.privateAccess).not.toHaveBeenCalled();expect(f.ds.queries).toHaveLength(0);
    const created=await handler(f.request('organizer/setConnectionReminderPolicy',base));
    expect(created.status).toBe(200);
    const createdBody=await created.json() as {revision:string};
    expect(Object.keys(createdBody)).toEqual(['revision']);
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(1);
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(createdBody.revision);
    expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('last-known');
    expect(f.authenticate.mock.calls.at(-1)![0].resources).toEqual([{kind:'connection',id:connectionId}]);
    const updated=await handler(f.request('organizer/setConnectionReminderPolicy',{...base,expectedRevision:createdBody.revision,policy:{...reminderPolicy,staleData:'suppress'}}));
    expect(updated.status).toBe(200);
    const updatedBody=await updated.json() as {revision:string};
    expect(Object.keys(updatedBody)).toEqual(['revision']);
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(updatedBody.revision);
    expect(f.ds.all(SessionReminderPolicy)[0].staleData).toBe('suppress');
    const stale=await handler(f.request('organizer/setConnectionReminderPolicy',{...base,expectedRevision:'stale-revision'}));
    expect(stale.status).toBe(409);const staleText=await stale.text();
    expect(JSON.parse(staleText)).toEqual({error:{code:'conflict'}});
    expect(staleText).not.toContain('currentRevision');expect(staleText).not.toContain(connectionId);expect(staleText).not.toContain('Synthetic');
    expect(f.ds.all(SessionReminderPolicy)[0].revision).toBe(updatedBody.revision);
    const audience=await handler(f.request('organizer/setProviderAudience',{sessionId,expectedRevision:null,enabled:false}));
    expect(audience.status).toBe(200);
    const audienceBody=await audience.json() as {revision:string};
    expect(Object.keys(audienceBody)).toEqual(['revision']);
    expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(audienceBody.revision);
    expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(false);
    expect(f.authenticate.mock.calls.at(-1)![0].resources).toEqual([{kind:'session',id:sessionId}]);
    const audienceUpdated=await handler(f.request('organizer/setProviderAudience',{sessionId,expectedRevision:audienceBody.revision,enabled:true}));
    expect(audienceUpdated.status).toBe(200);
    expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(true);
    const audienceStale=await handler(f.request('organizer/setProviderAudience',{sessionId,expectedRevision:'stale-revision',enabled:false}));
    expect(audienceStale.status).toBe(409);expect(await audienceStale.json()).toEqual({error:{code:'conflict'}});
    expect(f.ds.all(SessionReminderAudience)[0].enabled).toBe(true);
    await runtime.stop();
  });
  it('rejects reminder output that is not a revision and keeps foreign or misplaced conflicts generic',async()=>{
    const f=hostFixture();seedSessions(f);const runtime=f.make(),handler=createSessionHttpHandler(runtime),organizer=runtime.components.services.organizer;
    const extra=vi.spyOn(organizer,'setConnectionReminderPolicy').mockResolvedValue({revision:'ok',leak:'PRIVATE-SENTINEL'} as never);
    const leaked=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy:reminderPolicy}));
    expect(leaked.status).toBe(503);expect(await leaked.text()).not.toContain('PRIVATE-SENTINEL');extra.mockRestore();
    const empty=vi.spyOn(organizer,'setProviderAudience').mockResolvedValue({revision:''});
    const blank=await handler(f.request('organizer/setProviderAudience',{sessionId,expectedRevision:null,enabled:true}));
    expect(blank.status).toBe(503);expect(await blank.text()).not.toContain('session');empty.mockRestore();
    const foreign=Object.assign(new Error('sessions.reminder.conflict'),{code:'conflict',messageKey:'sessions.reminder.conflict',name:'ReminderSettingsConflictError'});
    vi.spyOn(organizer,'setConnectionReminderPolicy').mockRejectedValue(foreign);
    const forged=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy:reminderPolicy}));
    expect(forged.status).toBe(403);expect(await forged.json()).toEqual({error:{code:'access-denied'}});
    vi.spyOn(organizer,'connectionGrants').mockRejectedValue(new ReminderSettingsConflictError());
    const misplaced=await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:['app-a']}));
    expect(misplaced.status).toBe(403);expect(await misplaced.json()).toEqual({error:{code:'access-denied'}});
    await runtime.stop();
  });
  it('revokes retained authority on the last owned connection read with zero writes, then persists the neighbor audience',async()=>{
    const f=hostFixture();seedSessions(f);const read=f.raw.selectQuery.bind(f.raw);let once=true;
    vi.spyOn(f.raw,'selectQuery').mockImplementation(async query=>{
      const result=await read(query);
      const json=query.toJSON?.() as {shape?:string}|undefined;
      if(once&&json?.shape===SessionConnection.shape.id){once=false;f.resource.mockRejectedValue(Error('revoked'));}
      return result;
    });
    const write=vi.spyOn(f.raw,'updateQuery'),create=vi.spyOn(f.raw,'createQuery'),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    expect((await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy:reminderPolicy}))).status).toBe(403);
    expect(write).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();expect(f.ds.all(SessionReminderPolicy)).toHaveLength(0);
    f.resource.mockResolvedValue(undefined);
    const neighbor=await handler(f.request('organizer/setProviderAudience',{sessionId:siblingSessionId,expectedRevision:null,enabled:true}));
    expect(neighbor.status).toBe(200);
    const body=await neighbor.json() as {revision:string};
    expect(f.ds.all(SessionReminderAudience)).toHaveLength(1);
    expect(f.ds.all(SessionReminderAudience)[0].revision).toBe(body.revision);
    expect(f.ds.all(SessionReminderAudience)[0].session.id).toBe(siblingSessionId);
    expect(f.ds.all(SessionReminderPolicy)).toHaveLength(0);
    await runtime.stop();
  });
});

it('pending token transport drains before replacement and expired output is withheld without replaying the exchange',async()=>{
  vi.useFakeTimers();const f=hostFixture(),held=deferred<Response>(),entered=deferred<void>();f.fetcher.mockImplementation(async()=>{entered.resolve();return held.promise;});
  const runtime=f.make(),handler=createSessionHttpHandler(runtime);const begun=await handler(f.request('organizer/beginConnection',{connectionId}));
  const state=new URL((await begun.json()).authorizationUrl).searchParams.get('state')!;
  const response=handler(f.request('organizer/completeConnection',{state,code:'code'}));await entered.promise;await vi.advanceTimersByTimeAsync(10001);
  expect((await response).status).toBe(403);let stopped=false;const stopping=runtime.stop().then(()=>{stopped=true;});await Promise.resolve();expect(stopped).toBe(false);
  const next=f.make();await expect(next.runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();
  held.resolve(new Response(JSON.stringify({access_token:'fixture',refresh_token:'fixture-refresh',expires_in:3600,scope:'read'})));await stopping;
  expect(f.fetcher).toHaveBeenCalledOnce();expect((await createSessionHttpHandler(next)(f.request('organizer/completeConnection',{state,code:'code'}))).status).toBe(403);
  expect(f.fetcher).toHaveBeenCalledOnce();await next.stop();expect(vi.getTimerCount()).toBe(0);
});


describe('fixed reminder settings read HTTP boundary',()=>{
  const sessionId='https://test.example/reload-session';
  const policy={enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplate:{key:'session.reminder',version:'1'},changeTemplate:{key:'session.changed',version:'1'},notifyChanges:true,lateGraceMinutes:2,expiryMinutesAfterStart:15,staleData:'last-known' as const};
  function seed(f:ReturnType<typeof hostFixture>){f.ds.seed(Session,{id:sessionId,...ctx,connection:{id:connectionId},providerSessionId:'meeting',title:'Synthetic call',revision:'session-r'});}
  it('reloads saved revisions and exact resources without writes or provider calls, distinguishing malformed from revoked',async()=>{
    const f=hostFixture();seed(f);const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    for(const [route,input,empty] of [['getConnectionReminderPolicy',{connectionId},{policy:null}],['getProviderAudience',{sessionId},{audience:null}]] as const){const response=await handler(f.request('organizer/'+route,input));expect(response.status).toBe(200);expect(await response.json()).toEqual(empty);}
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(0);
    const saved=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy}));expect(saved.status).toBe(200);const revision=(await saved.json()).revision;
    const audience=await handler(f.request('organizer/setProviderAudience',{sessionId,expectedRevision:null,enabled:false}));expect(audience.status).toBe(200);const audienceRevision=(await audience.json()).revision;
    const before=f.ds.queries.filter(query=>query.data!==undefined).length;
    const read=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(read.status).toBe(200);expect(await read.json()).toEqual({policy:{...policy,revision}});
    expect(f.authenticate.mock.calls.at(-1)![0].resources).toEqual([{kind:'connection',id:connectionId}]);
    const selected=await handler(f.request('organizer/getProviderAudience',{sessionId}));expect(selected.status).toBe(200);expect(await selected.json()).toEqual({audience:{source:'provider-registry',enabled:false,revision:audienceRevision}});
    expect(f.authenticate.mock.calls.at(-1)![0].resources).toEqual([{kind:'session',id:sessionId}]);expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(before);
    f.ds.all(SessionReminderPolicy)[0].revision='';const malformed=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(malformed.status).toBe(503);expect(await malformed.json()).toEqual({error:{code:'unavailable'}});
    f.ds.all(SessionConnection)[0].health='disconnected';expect((await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}))).status).toBe(403);
    expect(f.fetcher).not.toHaveBeenCalled();expect(runtime.components.worker.running).toBe(false);await runtime.stop();
  });
  it('rejects getter input extras before authentication and malformed or private outputs without disclosure',async()=>{
    const f=hostFixture();seed(f);const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    for(const [route,input] of [['getConnectionReminderPolicy',{connectionId}],['getProviderAudience',{sessionId}]] as const)for(const extra of [{revision:'posted'},{expectedRevision:null},{scope:{branchId:'main'}},{actorId:ctx.actorId},{email:'synthetic@example.test'}])expect((await handler(f.request('organizer/'+route,{...input,...extra}))).status).toBe(400);
    expect(f.authenticate).not.toHaveBeenCalled();expect(f.ds.queries).toHaveLength(0);
    for(const value of [undefined,{}, {policy:false},{policy:undefined},{policy:{...policy,revision:''}},{policy:{...policy,revision:'r',email:'PRIVATE-SYNTHETIC'}},{policy:{...policy,revision:'r',reminderTemplate:{...policy.reminderTemplate,body:'PRIVATE-SYNTHETIC'}}}])expect(()=>outputDto('organizer.getConnectionReminderPolicy',value)).toThrow();
    for(const value of [{audience:undefined},{audience:false},{audience:{source:'other',enabled:true,revision:'r'}},{audience:{source:'provider-registry',enabled:true,revision:'r',health:'PRIVATE-SYNTHETIC'}}])expect(()=>outputDto('organizer.getProviderAudience',value)).toThrow();
    const spy=vi.spyOn(runtime.components.services.organizer,'getConnectionReminderPolicy').mockResolvedValue({policy:Object.assign({...policy,revision:'r'},{email:'PRIVATE-SYNTHETIC'})});
    const bad=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(bad.status).toBe(503);expect(await bad.text()).not.toContain('PRIVATE-SYNTHETIC');spy.mockRestore();
    expect((await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}))).status).toBe(200);await runtime.stop();
  });
  it('maps only authentic getter unavailable errors while preserving old routes and foreign errors',async()=>{
    const f=hostFixture();seed(f);const runtime=f.make(),handler=createSessionHttpHandler(runtime),organizer=runtime.components.services.organizer;
    for(const [method,input] of [['getConnectionReminderPolicy',{connectionId}],['getProviderAudience',{sessionId}]] as const){
      const error=new ReminderSettingsUnavailableError();Object.defineProperty(error,'message',{value:'PRIVATE-SYNTHETIC'});Object.defineProperty(error,'cause',{value:'PRIVATE-SYNTHETIC'});
      const spy=vi.spyOn(organizer,method).mockRejectedValue(error);const response=await handler(f.request('organizer/'+method,input));expect(response.status).toBe(503);expect(await response.json()).toEqual({error:{code:'unavailable'}});
      spy.mockRejectedValue(Object.assign(new Error('PRIVATE-SYNTHETIC'),{code:'unavailable',name:'ReminderSettingsUnavailableError'}));const foreign=await handler(f.request('organizer/'+method,input));expect(foreign.status).toBe(403);expect(await foreign.text()).not.toContain('PRIVATE-SYNTHETIC');spy.mockRestore();
    }
    const old=vi.spyOn(organizer,'overview').mockRejectedValue(new ReminderSettingsUnavailableError());expect((await handler(f.request())).status).toBe(403);old.mockRestore();
    const setter=vi.spyOn(organizer,'setConnectionReminderPolicy').mockRejectedValue(new ReminderSettingsUnavailableError());expect((await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:null,policy}))).status).toBe(403);setter.mockRestore();
    expect((await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}))).status).toBe(200);await runtime.stop();
  });
  it('reads domain-valid conditional empty templates and refuses invalid enabled template output',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),organizer=runtime.components.services.organizer;
    const disabled={...policy,revision:'r',enabled:false,notifyChanges:false,reminderTemplate:{key:'',version:''},changeTemplate:{key:'',version:''}},spy=vi.spyOn(organizer,'getConnectionReminderPolicy');
    for(const valid of [disabled,{...disabled,enabled:true,reminderTemplate:policy.reminderTemplate}]){spy.mockResolvedValue({policy:valid});const response=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(response.status).toBe(200);expect(await response.json()).toEqual({policy:valid});}
    spy.mockResolvedValue({policy:{...disabled,enabled:true}});expect((await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}))).status).toBe(503);
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(0);await runtime.stop();
  });
  it('saves an unchanged reloaded conditional policy and disables it, retaining strict invalid and denied controls',async()=>{
    const f=hostFixture(),authorize=vi.fn(async()=>{});f.options.authorizeOrganizer=authorize;
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const disabled={...policy,enabled:false,notifyChanges:false,reminderTemplate:{key:'',version:''},changeTemplate:{key:'',version:''}};
    let expectedRevision:string|null=null;
    for(const value of [disabled,{...disabled,enabled:true,reminderTemplate:policy.reminderTemplate}]){
      const created=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision,policy:value}));expect(created.status).toBe(200);const first=(await created.json()).revision;
      const response=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(response.status).toBe(200);
      const loaded=(await response.json()).policy;expect(loaded).toEqual({...value,revision:first});
      const {revision,...unchanged}=loaded;
      const saved=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:revision,policy:unchanged}));expect(saved.status).toBe(200);const second=(await saved.json()).revision;
      expect(second).not.toBe(first);expect(second).not.toBe('pending');
      const turnedOff=await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision:second,policy:{...unchanged,enabled:false}}));expect(turnedOff.status).toBe(200);expectedRevision=(await turnedOff.json()).revision;
      const reread=await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}));expect(reread.status).toBe(200);expect(await reread.json()).toEqual({policy:{...unchanged,enabled:false,revision:expectedRevision}});
    }
    const writes=f.ds.queries.filter(query=>query.data!==undefined).length;
    const before=structuredClone(f.ds.all(SessionReminderPolicy));
    for(const invalid of [{...disabled,enabled:true},{...disabled,enabled:true,notifyChanges:true,reminderTemplate:policy.reminderTemplate},{...disabled,revision:'client'},{...disabled,email:'PRIVATE-SYNTHETIC'},{...disabled,scope:'series'},{...disabled,reminderTemplate:{key:1,version:''}}]){
      expect((await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision,policy:invalid}))).status).toBe(400);
    }
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(writes);expect(f.ds.all(SessionReminderPolicy)).toEqual(before);
    authorize.mockRejectedValue(new Error('denied'));
    expect((await handler(f.request('organizer/setConnectionReminderPolicy',{connectionId,expectedRevision,policy:disabled}))).status).toBe(403);
    expect(f.ds.queries.filter(query=>query.data!==undefined)).toHaveLength(writes);expect(f.ds.all(SessionReminderPolicy)).toEqual(before);
    authorize.mockResolvedValue(undefined);
    expect((await handler(f.request('organizer/getConnectionReminderPolicy',{connectionId}))).status).toBe(200);
    expect(f.fetcher).not.toHaveBeenCalled();expect(runtime.components.worker.running).toBe(false);await runtime.stop();
  });

});
