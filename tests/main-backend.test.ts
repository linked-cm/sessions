import {afterEach,describe,expect,it,vi} from 'vitest';
import {createHmac} from 'node:crypto';
import {MainSessionStore,SessionProcessCoordinator} from '../src/backend/main/context.js';
import {MainGraphZoomGrantStore} from '../src/backend/main/grants.js';
import {MainZoomOAuth} from '../src/backend/main/oauth.js';
import {MainZoomCommandService} from '../src/backend/main/commands.js';
import {MainSessionSyncService} from '../src/backend/main/sync.js';
import {MainZoomBackendTasks,MainZoomWebhook,type MainZoomTaskOptions} from '../src/backend/main/tasks.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {MainZoomConnector} from '../src/backend/main/provider.js';
import {ZoomApiError} from '../src/backend/providers/zoom/ZoomHttp.js';
import type {AuthorizedMainContext,SessionChangePublisher} from '../src/index.js';
import type {ProviderSnapshot} from '../src/contracts/provider.js';
import {Session,SessionConnection,SessionOccurrence,SessionSyncCheckpoint,SessionCommandResult,ZoomOAuthState} from '../src/shapes/models.js';
import {nonZoomProvider} from './fixtures/provider.js';
import {mainContext as ctx,mainBinding,selectRows,mutations} from './fixtures/main-backend.js';
const now=new Date('2026-11-01T18:00:00Z'),clock=()=>new Date(now);
const codec=new ZoomPrivateCodec({activeKeyId:'test-only',readKey:()=>new Uint8Array(32).fill(7)});
const common={title:'Community',kind:'meeting' as const,startUtc:'2026-11-01T19:00:00.000Z',endUtc:'2026-11-01T20:00:00.000Z',timezone:'UTC'};
const snapshot:ProviderSnapshot={ref:{connectionId:'conn-a',providerSessionId:'90071992547409931234'},common,revision:'r1',cancelled:false,
  occurrences:[{providerOccurrenceId:'one',startUtc:common.startUtc,endUtc:common.endUtc}],settings:{}};
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('main backend admission and direct operations',()=>{
  it('draft-no-io and foreign actor are refused before private queries while authorized main succeeds',async()=>{
    const h=mainBinding(),store=new MainSessionStore(h.binding);
    await expect(store.admit({...ctx,branchId:'draft'} as unknown as AuthorizedMainContext,'read')).rejects.toMatchObject({code:'access-denied'});
    expect(h.authorize).not.toHaveBeenCalled();expect(h.read).not.toHaveBeenCalled();
    await expect(store.admit({...ctx,actorId:'other'},'read')).rejects.toMatchObject({code:'access-denied'});expect(h.read).not.toHaveBeenCalled();
    expect(await store.admit(ctx,'read')).toEqual(ctx);expect(h.verify).toHaveBeenCalledOnce();
  });
  it('caller mutation while authorization waits cannot change the inherited query scope',async()=>{
    const h=mainBinding(),store=new MainSessionStore(h.binding),value={...ctx};let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});h.authorize.mockImplementation(async()=>gate);
    const reading=store.occurrences(value);value.applicationId='foreign-after-call';release();await reading;
    const queries=JSON.stringify(h.read.mock.calls);expect(queries).toContain('app-a');expect(queries).not.toContain('foreign-after-call');
  });
  it('OAuth refresh is serialized in one process and a lost rotation is not resent after reconstruction',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    let grant={accessToken:'old',refreshToken:'old-refresh',expiresAt:'2026-11-01T17:00:00Z',scopes:['meeting:read:meeting'],accountId:'zoom-a',hostUserId:'host-a'},state='ready',version='v1';
    vi.spyOn(store,'read').mockImplementation(async()=>({id:'grant-a',version,state,grant:{...grant}}));
    vi.spyOn(store,'state').mockImplementation(async(_c,_id,next)=>{state=next;});
    vi.spyOn(store,'replace').mockImplementation(async(_c,_id,_expected,next)=>{grant={...next};version='v2';state='ready';return version;});
    const fetcher=vi.fn(async()=>new Response(JSON.stringify({access_token:'new',refresh_token:'new-refresh',expires_in:3600,scope:'meeting:read:meeting'})));
    const options={clientId:'synthetic-client',clientSecret:'synthetic-secret',registeredRedirectUris:['https://example.test/callback'],stateLifetimeMs:600000,fetcher,now:clock};
    const oauth=new MainZoomOAuth(store,options);
    const results=await Promise.all(Array.from({length:10},()=>oauth.token(ctx,'conn-a')));
    expect(fetcher).toHaveBeenCalledOnce();expect(results.every(value=>value.accessToken==='new')).toBe(true);
    grant={...grant,expiresAt:'2026-11-01T17:00:00Z'};fetcher.mockImplementation(async()=>{throw new Error('lost response');});
    await expect(oauth.token(ctx,'conn-a')).rejects.toThrow();expect(state).toBe('uncertain');
    const restarted=new MainZoomOAuth(store,options);await expect(restarted.token(ctx,'conn-a')).rejects.toMatchObject({code:'grant-disconnected'});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('releases queued OAuth reads at the transport deadline without resending an uncertain refresh',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    const grant={accessToken:'old',refreshToken:'old-refresh',expiresAt:'2026-11-01T17:00:00Z',scopes:[],accountId:'zoom-a',hostUserId:'host-a'};
    let state:'ready'|'uncertain'|'disconnected'='ready';
    vi.spyOn(store,'read').mockImplementation(async()=>({id:'grant-a',version:'v1',state,grant}));
    vi.spyOn(store,'state').mockImplementation(async(_ctx,_id,next)=>{state=next;});
    const replace=vi.spyOn(store,'replace').mockResolvedValue('v2');
    const deadline=new AbortController();
    let resolveStarted!:(signal:AbortSignal|null|undefined)=>void;
    const started=new Promise<AbortSignal|null|undefined>(resolve=>{resolveStarted=resolve;});
    const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValue(deadline.signal);
    const fetcher=vi.fn((_url:RequestInfo|URL,options?:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
      const signal=options?.signal;
      signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
      resolveStarted(signal);
    }));
    const oauth=new MainZoomOAuth(store,{clientId:'synthetic-client',clientSecret:'synthetic-secret',
      registeredRedirectUris:[],stateLifetimeMs:60_000,fetcher,now:clock});

    const first=expect(oauth.token(ctx,'conn-a')).rejects.toMatchObject({name:'ZoomTransportUncertain'});
    expect(await started).toBe(deadline.signal);
    const queued=expect(oauth.token(ctx,'conn-a')).rejects.toMatchObject({code:'grant-disconnected'});
    deadline.abort(new DOMException('Synthetic timeout','TimeoutError'));
    await Promise.all([first,queued]);

    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(state).toBe('uncertain');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
  });
  it.each(['accountId','hostUserId'] as const)('refuses a rejected read from the previous Zoom %s before rotating the new grant',async(field)=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    const saved={accessToken:'current',refreshToken:'current-refresh',expiresAt:'2026-11-01T17:00:00Z',scopes:[],accountId:'account-a',hostUserId:'host-a'};
    vi.spyOn(store,'read').mockResolvedValue({id:'g',version:'v1',state:'ready',grant:saved});
    const state=vi.spyOn(store,'state').mockResolvedValue(),replace=vi.spyOn(store,'replace').mockResolvedValue('v2');
    const fetcher=vi.fn(async()=>Response.json({access_token:'new',refresh_token:'new-refresh',expires_in:3600,scope:'meeting:read:meeting'}));
    const oauth=new MainZoomOAuth(store,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher,now:clock});
    const rejected={accessToken:'previous',accountId:saved.accountId,hostUserId:saved.hostUserId};
    await expect(oauth.token(ctx,'conn-a',{...rejected,[field]:'previous-binding'})).rejects.toMatchObject({code:'grant-disconnected'});
    expect(fetcher).not.toHaveBeenCalled();expect(state).not.toHaveBeenCalled();expect(replace).not.toHaveBeenCalled();
    expect((await oauth.token(ctx,'conn-a',rejected)).accessToken).toBe('new');
    expect(fetcher).toHaveBeenCalledOnce();expect(replace).toHaveBeenCalledOnce();
  });
  it('OAuth one-use state expires/refuses replay and valid main consumption works exactly once',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    const row={used:false,expiresAt:new Date(now.getTime()+10000),connectionId:'conn-a',redirectUri:'https://example.test/callback',encryptedVerifier:''};
    const id=store.id(ctx,'zoom-oauth-state','state-a');row.encryptedVerifier=codec.seal('verifier',id);
    selectRows(ZoomOAuthState,()=>[row]);mutations(ZoomOAuthState,async(kind,value)=>{if(kind==='update')Object.assign(row,value);});
    const outcomes=await Promise.allSettled([store.consumeOAuthState(ctx,'state-a'),store.consumeOAuthState(ctx,'state-a')]);
    expect(outcomes.filter(value=>value.status==='fulfilled')).toHaveLength(1);expect(row.used).toBe(true);
    row.used=false;row.expiresAt=new Date(now.getTime()-1);await expect(store.consumeOAuthState(ctx,'state-a')).rejects.toThrow('expired');
    expect(row.used).toBe(false);
  });
  it('a definite OAuth 429 preserves the existing grant and honors the provider backoff before retry',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    let instant=now.getTime(),state='ready',version='v1',grant={accessToken:'old',refreshToken:'old-refresh',expiresAt:'2026-11-01T17:00:00Z',scopes:['meeting:read:meeting'],accountId:'zoom-a',hostUserId:'host-a'};
    vi.spyOn(store,'read').mockImplementation(async()=>({id:'grant-a',version,state,grant:{...grant}}));vi.spyOn(store,'state').mockImplementation(async(_c,_id,next)=>{state=next;});
    vi.spyOn(store,'replace').mockImplementation(async(_c,_id,_version,next)=>{grant={...next};version='v2';state='ready';return version;});
    const fetcher=vi.fn(async()=>new Response('{}',{status:429,headers:{'retry-after':'30'}}));
    const oauth=new MainZoomOAuth(store,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher,now:()=>new Date(instant)});
    await expect(oauth.token(ctx,'conn-a')).rejects.toMatchObject({status:429});expect(state).toBe('ready');expect(grant.refreshToken).toBe('old-refresh');
    await expect(oauth.token(ctx,'conn-a')).rejects.toMatchObject({status:429});expect(fetcher).toHaveBeenCalledOnce();
    instant+=30001;fetcher.mockResolvedValueOnce(new Response(JSON.stringify({access_token:'new',refresh_token:'new-refresh',expires_in:3600,scope:'meeting:read:meeting'})));
    expect((await oauth.token(ctx,'conn-a')).accessToken).toBe('new');expect(fetcher).toHaveBeenCalledTimes(2);expect(grant.refreshToken).toBe('new-refresh');
  });
  it('provider admission happens before HTTP and again before a write after token lookup',async()=>{
    const h=mainBinding(),admit=vi.fn(async()=>{}),fetcher=vi.fn(async()=>new Response('{}'));
    selectRows(SessionConnection,()=>[{id:'conn-a',providerKind:'zoom',providerAccountId:'account-a',health:'connected'}]);
    const grants=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock),oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher});
    vi.spyOn(oauth,'token').mockImplementation(async()=>{admit.mockRejectedValue(new Error('revoked'));return{accessToken:'synthetic',hostUserId:'host-a',accountId:'account-a'};});
    const provider=new MainZoomConnector({binding:h.binding,oauth,fetcher,authorize:admit});
    await expect(provider.create(ctx,{connectionId:'conn-a',common,providerSettings:{version:1,hostUserId:'host-a'}})).rejects.toThrow('revoked');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(provider.read({...ctx,branchId:'draft'} as unknown as AuthorizedMainContext,snapshot.ref)).rejects.toMatchObject({code:'access-denied'});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([true,false])('rechecks meeting access after rejected-token recovery, revoked=%s',async(revoked)=>{
    const h=mainBinding();
    const ref={...snapshot.ref,providerSessionId:'12345678901'};
    const fetcher=vi.fn(async()=>Response.json({id:ref.providerSessionId,type:2,topic:'Synthetic meeting',
      start_time:'2026-11-01T19:00:00Z',timezone:'UTC',duration:60,settings:{}}));
    fetcher.mockResolvedValueOnce(Response.json({code:124},{status:401}));
    const initial={accessToken:'synthetic',hostUserId:'host-a',accountId:'account-a'};
    const admit=vi.fn(async()=>{});
    selectRows(SessionConnection,()=>[{id:ref.connectionId,providerKind:'zoom',providerAccountId:initial.accountId,health:'connected'}]);
    const grants=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    const oauth=new MainZoomOAuth(grants,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher});
    vi.spyOn(oauth,'token').mockImplementation(async(_context,_connection,rejected)=>{
      if(!rejected)return initial;
      if(revoked)admit.mockRejectedValue(new Error('revoked'));
      return {...initial,accessToken:'synthetic-rotated'};
    });
    const provider=new MainZoomConnector({binding:h.binding,oauth,fetcher,authorize:admit});
    if(revoked)await expect(provider.read(ctx,ref)).rejects.toThrow('revoked');
    else await expect(provider.read(ctx,ref)).resolves.toMatchObject({ref,common:{title:'Synthetic meeting'}});
    expect(fetcher).toHaveBeenCalledTimes(revoked?1:2);
  });
  it('confirmed-write-gap repairs projection without a second provider create, including a new service instance',async()=>{
    const h=mainBinding(),coordinator=new SessionProcessCoordinator(),rows:Record<string,unknown>[]=[];
    selectRows(SessionCommandResult,()=>rows);mutations(SessionCommandResult,async(kind,value,id)=>{
      if(kind==='create'){if(!rows.length)rows.push({id,...value as object});}else Object.assign(rows[0]!,value);
    });
    const provider={...nonZoomProvider(),update:vi.fn(async()=>({state:'confirmed' as const,value:structuredClone(snapshot)})),create:vi.fn(async()=>({state:'confirmed' as const,value:structuredClone(snapshot)}))};
    const sync={applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),reconcile:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'}))};
    sync.reconcile.mockRejectedValueOnce(new Error('projection failed'));
    const service=new MainZoomCommandService(h.binding,provider,sync,codec,coordinator,{publisher:{publish:async()=>{}},now:clock});
    vi.spyOn(service,'connection').mockResolvedValue({id:'conn-a'} as never);
    const command={kind:'create' as const,draft:{connectionId:'conn-a',common,providerSettings:{version:1 as const,hostUserId:'host-a'}}};
    expect((await service.execute(ctx,'op-a',command)).state).toBe('uncertain');expect(provider.create).toHaveBeenCalledOnce();
    expect(JSON.stringify(rows)).not.toContain('host-a');
    const restarted=new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),{publisher:{publish:async()=>{}},now:clock});
    expect(await restarted.execute(ctx,'op-a',command)).toMatchObject({state:'confirmed',sessionId:'session-a',actorId:ctx.actorId});
    expect(provider.create).toHaveBeenCalledOnce();expect(sync.reconcile).toHaveBeenCalledTimes(2);
    expect((await restarted.execute(ctx,'op-a',command)).state).toBe('confirmed');expect(sync.reconcile).toHaveBeenCalledTimes(2);
  });
  it('provider Retry-After is honored without an invented application delay',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    selectRows(SessionConnection,()=>[{id:'conn-a',providerKind:'zoom',providerAccountId:'account-a',health:'connected'}]);
    let instant=now.getTime();const fetcher=vi.fn(async()=>new Response('{}',{status:429,headers:{'retry-after':'30'}}));
    const oauth=new MainZoomOAuth(store,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher});
    vi.spyOn(oauth,'token').mockResolvedValue({accessToken:'synthetic',hostUserId:'host-a',accountId:'account-a'});
    const provider=new MainZoomConnector({binding:h.binding,oauth,fetcher,authorize:async()=>{},now:()=>new Date(instant)});
    await expect(provider.read(ctx,snapshot.ref)).rejects.toMatchObject({status:429});
    await expect(provider.read(ctx,snapshot.ref)).rejects.toMatchObject({status:429,code:'provider-backoff'});expect(fetcher).toHaveBeenCalledOnce();
    instant+=30001;fetcher.mockResolvedValueOnce(new Response(JSON.stringify({id:snapshot.ref.providerSessionId,type:2,topic:'Call',start_time:common.startUtc,duration:60,timezone:'UTC',settings:{}})));
    expect((await provider.read(ctx,snapshot.ref)).common.title).toBe('Call');expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('replays a stored occurrence edit when the organizer supplies its projected revision scope',async()=>{
    const h=mainBinding(),rows:Record<string,unknown>[]=[];
    selectRows(SessionConnection,()=>[{id:snapshot.ref.connectionId,providerKind:'zoom',health:'connected'}]);
    selectRows(SessionCommandResult,()=>rows);
    mutations(SessionCommandResult,async(kind,value,id)=>{
      if(kind==='create'){if(!rows.length)rows.push({id,...value as object});}
      else Object.assign(rows[0]!,value);
    });
    const provider={...nonZoomProvider(),update:vi.fn(async()=>({state:'confirmed' as const,value:snapshot})),
      create:vi.fn(async()=>({state:'confirmed' as const,value:snapshot}))};
    const sync={
      applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),
      reconcile:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),
    };
    const service=()=>new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),{publisher:{publish:async()=>{}},now:clock});
    const original=service();
    const command={kind:'update',ref:{...snapshot.ref,providerOccurrenceId:'occ-a'},
      edit:{scope:'occurrence',expectedRevision:'r0',common:{startUtc:common.startUtc}}} as const;
    const result=await original.execute(ctx,'op-a',command);
    expect(result.state).toBe('confirmed');
    const restarted=service();
    expect(await restarted.execute(ctx,'op-a',command,'series')).toEqual(result);
    const different={...command,edit:{...command.edit,common:{startUtc:'2026-11-02T18:00:00Z'}}};
    await expect(restarted.execute(ctx,'op-a',different,'series')).rejects.toThrow('Operation ID already used');
    expect(provider.update).toHaveBeenCalledExactlyOnceWith(ctx,command.ref,command.edit);
  });
  it.each(['matching','different-meeting','different-connection'] as const)
  ('projects only a correctly bound edit result, including after restart (%s)',async variant=>{
    const h=mainBinding(),rows:Record<string,unknown>[]=[];
    selectRows(SessionConnection,()=>[{id:snapshot.ref.connectionId,providerKind:'zoom',health:'connected'}]);
    selectRows(SessionCommandResult,()=>rows);
    mutations(SessionCommandResult,async(kind,value,id)=>{
      if(kind==='create'){if(!rows.length)rows.push({id,...value as object});}
      else Object.assign(rows[0]!,value);
    });
    const responseRef={...snapshot.ref,
      ...(variant==='different-meeting'?{providerSessionId:'12345678901'}:{}),
      ...(variant==='different-connection'?{connectionId:'conn-other'}:{})};
    const provider={...nonZoomProvider(),create:vi.fn(async()=>({state:'confirmed' as const,value:snapshot})),update:vi.fn(async()=>({
      state:'confirmed' as const,value:{...snapshot,ref:responseRef},
    }))};
    const sync={applyCancellation:vi.fn(),reconcile:vi.fn(async()=>({
      state:'synced' as const,sessionId:'session-a',revision:'r1',
    }))};
    const service=()=>new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),
      {publisher:{publish:async()=>{}},now:clock});
    const command={kind:'update',ref:snapshot.ref,
      edit:{scope:'series',expectedRevision:'r0',common:{title:'Renamed'}}} as const;
    const result=await service().execute(ctx,'edit-op',command);
    if(variant==='matching'){
      expect(result.state).toBe('confirmed');
      expect(sync.reconcile).toHaveBeenCalledExactlyOnceWith(ctx,snapshot.ref);
    }else{
      expect(result).toMatchObject({state:'uncertain',reason:'provider-outcome-unknown'});
      expect(sync.reconcile).not.toHaveBeenCalled();
    }
    expect(await service().execute(ctx,'edit-op',command)).toEqual(result);
    expect(provider.update).toHaveBeenCalledOnce();
    expect(sync.reconcile).toHaveBeenCalledExactlyOnceWith(ctx,snapshot.ref);
  });
  it('provider failure retains last-known schedule and records retry health with actual backoff',async()=>{
    const h=mainBinding(),publisher={publish:vi.fn(async()=>{})};
    const occurrence={id:'old',startUtc:new Date(common.startUtc),endUtc:new Date(common.endUtc),state:'scheduled'};
    selectRows(SessionOccurrence,()=>[occurrence]);const occurrenceWrites=mutations(SessionOccurrence,async()=>{}),sessionWrites=mutations(Session,async()=>{}),checkpoint=mutations(SessionSyncCheckpoint,async()=>{});
    const provider={...nonZoomProvider(),read:vi.fn(async()=>{throw new ZoomApiError(429,'provider-error','120');})};
    const sync=new MainSessionSyncService(h.binding,provider,new SessionProcessCoordinator(),{auditMs:60000,publisher,now:clock});vi.spyOn(sync,'connection').mockResolvedValue({id:'conn-a'} as never);
    await expect(sync.reconcile(ctx,snapshot.ref)).rejects.toMatchObject({status:429});
    expect(occurrence.state).toBe('scheduled');expect(occurrenceWrites.update).not.toHaveBeenCalled();expect(sessionWrites.update).not.toHaveBeenCalled();
    expect(checkpoint.update).toHaveBeenCalledWith({state:'retry-needed',nextAuditAt:new Date(now.getTime()+120000)});expect(publisher.publish).toHaveBeenCalledOnce();
  });
  it('failed command evidence writes make zero provider calls, and unfinished create is uncertain without replay',async()=>{
    const h=mainBinding(),rows:Record<string,unknown>[]=[];selectRows(SessionCommandResult,()=>rows);
    const write=mutations(SessionCommandResult,async(kind,value,id)=>{if(kind==='create')rows.push({id,...value as object});else Object.assign(rows[0]!,value);});
    write.create.mockImplementationOnce(()=>{throw new Error('write denied');});
    const provider={...nonZoomProvider(),update:vi.fn(async()=>({state:'confirmed' as const,value:structuredClone(snapshot)})),create:vi.fn(async()=>({state:'uncertain' as const,operationId:'unknown'}))},sync={applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),reconcile:vi.fn()};
    const service=new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),{publisher:{publish:async()=>{}},now:clock});vi.spyOn(service,'connection').mockResolvedValue({id:'conn-a'} as never);
    const command={kind:'create' as const,draft:{connectionId:'conn-a',common,providerSettings:{version:1 as const,hostUserId:'host-a'}}};
    await expect(service.execute(ctx,'op-a',command)).rejects.toThrow('write denied');expect(provider.create).not.toHaveBeenCalled();
    expect((await service.execute(ctx,'op-a',command)).state).toBe('uncertain');expect(provider.create).toHaveBeenCalledOnce();
    expect((await service.execute(ctx,'op-a',command)).state).toBe('uncertain');expect(provider.create).toHaveBeenCalledOnce();
  });
  it('the authenticated processor repairs human-attributed outcomes without impersonating or recreating',async()=>{
    const h=mainBinding(),rows:Record<string,unknown>[]=[];h.binding.automationActorId='automation-a';let principal=ctx.actorId;
    h.authorize.mockImplementation(async candidate=>{if(candidate.actorId!==principal)throw new Error('principal mismatch');});
    selectRows(SessionCommandResult,()=>rows);mutations(SessionCommandResult,async(kind,value,id)=>{if(kind==='create'){if(!rows.length)rows.push({id,...value as object});}else Object.assign(rows[0]!,value);});
    const provider={...nonZoomProvider(),update:vi.fn(async()=>({state:'confirmed' as const,value:structuredClone(snapshot)})),create:vi.fn(async()=>({state:'confirmed' as const,value:structuredClone(snapshot)}))},
      sync={applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),reconcile:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r2'}))};
    sync.reconcile.mockRejectedValueOnce(new Error('projection unavailable'));
    const service=new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),{publisher:{publish:async()=>{}},now:clock});vi.spyOn(service,'connection').mockResolvedValue({id:'conn-a'} as never);
    const command={kind:'create' as const,draft:{connectionId:'conn-a',common,providerSettings:{version:1 as const,hostUserId:'host-a'}}};
    expect((await service.execute(ctx,'op-a',command)).state).toBe('uncertain');
    await expect(service.repair(ctx)).rejects.toThrow('background processor');expect(sync.reconcile).toHaveBeenCalledOnce();
    principal='automation-a';const worker={...ctx,actorId:principal};expect(await service.repair(worker)).toBe(1);
    expect(sync.reconcile).toHaveBeenLastCalledWith(worker,snapshot.ref);expect(provider.create).toHaveBeenCalledOnce();expect(rows[0]!.actorId).toBe(ctx.actorId);
    principal=ctx.actorId;expect(await service.status(ctx,'op-a')).toMatchObject({state:'confirmed',actorId:ctx.actorId,revision:'r2'});
  });
  it('event-after-write emits nothing while a projection write is pending or rejected',async()=>{
    const h=mainBinding(),publisher={publish:vi.fn(async()=>{})},provider={...nonZoomProvider(),read:vi.fn(async()=>structuredClone(snapshot))};
    selectRows(SessionOccurrence,()=>[]);selectRows(SessionSyncCheckpoint,()=>[]);
    mutations(SessionSyncCheckpoint,async()=>{});mutations(Session,async()=>{});
    let reject!:(error:Error)=>void;const pending=new Promise<void>((_resolve,fail)=>{reject=fail;});
    mutations(SessionOccurrence,async kind=>{if(kind==='update')await pending;});
    const sync=new MainSessionSyncService(h.binding,provider,new SessionProcessCoordinator(),{auditMs:60000,publisher,now:clock});
    vi.spyOn(sync,'connection').mockResolvedValue({id:'conn-a'} as never);
    const run=sync.reconcile(ctx,snapshot.ref);await vi.waitFor(()=>expect(provider.read).toHaveBeenCalledOnce());
    expect(publisher.publish).not.toHaveBeenCalled();reject(new Error('synthetic graph failure'));await expect(run).rejects.toThrow('synthetic graph failure');
    expect(publisher.publish).not.toHaveBeenCalled();
    vi.restoreAllMocks();selectRows(SessionOccurrence,()=>[]);mutations(SessionSyncCheckpoint,async()=>{});mutations(SessionOccurrence,async()=>{});
    // The positive control persists the Session projection for the new confirmed-mode readback.
    const projected:Record<string,unknown>[]=[];selectRows(Session,()=>projected);
    mutations(Session,async(kind,value,id)=>{if(kind==='create'){if(!projected.length)projected.push({id,...value as object});}else Object.assign(projected[0]!,value);});
    vi.spyOn(sync,'connection').mockResolvedValue({id:'conn-a'} as never);
    expect((await sync.reconcile(ctx,snapshot.ref)).state).toBe('synced');expect(publisher.publish).toHaveBeenCalledOnce();
  });
  it('ambiguous occurrence remapping retains stable IDs and reports mapping review',async()=>{
    const h=mainBinding(),publisher:SessionChangePublisher={publish:vi.fn(async()=>{})};
    const old={id:'existing-occurrence',providerOccurrenceId:'old-id',state:'scheduled'};selectRows(SessionOccurrence,()=>[old]);
    const checkpoint=mutations(SessionSyncCheckpoint,async()=>{}),session=mutations(Session,async()=>{});
    const provider={...nonZoomProvider(),read:vi.fn(async()=>({...structuredClone(snapshot),occurrences:[{providerOccurrenceId:'new-id',startUtc:common.startUtc,endUtc:common.endUtc}]}))};
    const sync=new MainSessionSyncService(h.binding,provider,new SessionProcessCoordinator(),{auditMs:60000,publisher,now:clock});vi.spyOn(sync,'connection').mockResolvedValue({id:'conn-a'} as never);
    expect(await sync.reconcile(ctx,snapshot.ref)).toMatchObject({state:'mapping-review',missingProviderOccurrenceIds:['old-id']});
    expect(old).toEqual({id:'existing-occurrence',providerOccurrenceId:'old-id',state:'scheduled'});expect(session.update).not.toHaveBeenCalled();
    expect(checkpoint.update).toHaveBeenCalledWith(expect.objectContaining({state:'mapping-review'}));
  });
  it('confirmed cancellation does not turn a later 404 into an unknown create or replay DELETE',async()=>{
    const h=mainBinding(),rows:Record<string,unknown>[]=[];selectRows(SessionCommandResult,()=>rows);
    mutations(SessionCommandResult,async(kind,value,id)=>{if(kind==='create'){if(!rows.length)rows.push({id,...value as object});}else Object.assign(rows[0]!,value);});
    const provider={...nonZoomProvider(),create:vi.fn(),update:vi.fn(),cancel:vi.fn(async()=>({state:'confirmed' as const,value:{...structuredClone(snapshot),cancelled:true}}))},
      sync={reconcile:vi.fn(async()=>{throw new ZoomApiError(404,'provider-error');}),applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'cancelled-r1'}))};
    const service=new MainZoomCommandService(h.binding,provider,sync,codec,new SessionProcessCoordinator(),{publisher:{publish:async()=>{}},now:clock});vi.spyOn(service,'connection').mockResolvedValue({id:'conn-a'} as never);
    const command={kind:'cancel' as const,ref:snapshot.ref,scope:'series' as const};
    expect((await service.execute(ctx,'cancel-a',command)).state).toBe('confirmed');expect(sync.reconcile).not.toHaveBeenCalled();
    expect((await service.execute(ctx,'cancel-a',command)).state).toBe('confirmed');expect(provider.cancel).toHaveBeenCalledOnce();
  });
  it('confirmed occurrence cancellation preserves the other occurrence and schedules a series audit',async()=>{
    const h=mainBinding(),target={id:'target-local',providerOccurrenceId:'one',state:'scheduled'},peer={id:'peer-local',providerOccurrenceId:'two',state:'scheduled'};
    selectRows(SessionOccurrence,()=>[target,peer]);mutations(Session,async()=>{});const checkpoint=mutations(SessionSyncCheckpoint,async()=>{});
    const updates=mutations(SessionOccurrence,async(kind,value)=>{if(kind==='update')Object.assign(target,value);});
    const provider={...nonZoomProvider(),read:vi.fn()},publisher={publish:vi.fn(async()=>{})};
    const sync=new MainSessionSyncService(h.binding,provider,new SessionProcessCoordinator(),{auditMs:60000,publisher,now:clock});vi.spyOn(sync,'connection').mockResolvedValue({id:'conn-a'} as never);
    expect((await sync.applyCancellation(ctx,{...snapshot.ref,providerOccurrenceId:'one'},'occurrence',{...structuredClone(snapshot),ref:{...snapshot.ref,providerOccurrenceId:'one'},cancelled:true})).state).toBe('synced');
    expect(target.state).toBe('cancelled');expect(peer.state).toBe('scheduled');expect(updates.update).toHaveBeenCalledOnce();
    expect(provider.read).not.toHaveBeenCalled();expect(checkpoint.update).toHaveBeenCalledWith({state:'retry-needed',pendingSnapshot:'',nextAuditAt:now});
  });
});

function taskFixture(enabled?:true,runAutomation?:MainZoomTaskOptions['runAutomation']){
  const h=mainBinding(),sync={applyCancellation:vi.fn(async()=>({state:'synced' as const,sessionId:'session-a',revision:'r1'})),reconcile:vi.fn(async(_context:AuthorizedMainContext,_reference:{connectionId:string;providerSessionId:string})=>({state:'synced' as const,sessionId:'s',revision:'r'})),audit:vi.fn(async()=>0)},commands={repair:vi.fn(async()=>0)},
    grants={disconnect:vi.fn(async()=>{}),connection:vi.fn(async()=>({providerAccountId:'account-a',health:'connected'}))};
  const registryAudit=vi.fn(async(_sessionId?:string)=>{});
  const tasks=new MainZoomBackendTasks({binding:h.binding,context:ctx,enabled,sync,commands,grants,registryAudit,registryRefresh:registryAudit,runAutomation,publisher:{publish:async()=>{}},auditLoopMs:1000} as unknown as MainZoomTaskOptions);
  return {h,tasks,sync,commands,grants,registryAudit};
}
describe('main Zoom webhook and process lifecycle',()=>{
  it('is default-off, repeated concurrent start owns one timer, and stop prevents more work',async()=>{
    vi.useFakeTimers();const off=taskFixture();await off.tasks.start();expect(vi.getTimerCount()).toBe(0);expect(off.h.authorize).not.toHaveBeenCalled();
    const h=taskFixture(true);await Promise.all([h.tasks.start(),h.tasks.start()]);expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);expect(h.sync.audit).toHaveBeenCalledOnce();await h.tasks.stop();expect(vi.getTimerCount()).toBe(0);
    expect(await h.tasks.enqueue(ctx,{connectionId:'c',accountId:'account-a',providerSessionId:'1',deauthorize:false})).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);expect(h.sync.audit).toHaveBeenCalledOnce();
  });
  it('does not overlap a slow audit and cannot restart after stop completes',async()=>{
    vi.useFakeTimers();const h=taskFixture(true);let complete!:(value:number)=>void;
    h.sync.audit.mockImplementation(()=>new Promise<number>(resolve=>{complete=resolve;}));await h.tasks.start();await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10000);expect(h.sync.audit).toHaveBeenCalledOnce();
    const stopped=h.tasks.stop();complete(0);await stopped;await h.tasks.start();await vi.advanceTimersByTimeAsync(10000);
    expect(h.sync.audit).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  });
  it('refreshes only the synced meeting for a webhook and keeps periodic full audits',async()=>{
    vi.useFakeTimers();
    const f=taskFixture(true);
    const event={connectionId:'c',accountId:'account-a',providerSessionId:'1',deauthorize:false};
    try{
      await f.tasks.start();
      await f.tasks.enqueue(ctx,event);
      await f.tasks.reconcileNow('webhook');
      expect(f.registryAudit.mock.calls).toEqual([['s']]);
      expect(f.commands.repair).not.toHaveBeenCalled();
      expect(f.sync.audit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.registryAudit.mock.calls).toEqual([['s'],[]]);
      expect(f.commands.repair).toHaveBeenCalledOnce();
      expect(f.sync.audit).toHaveBeenCalledOnce();
    }finally{await f.tasks.stop();}
  });
  it('keeps a hint that arrives after the drain returns but before native automation settles',async()=>{
    vi.useFakeTimers();
    let drained!:()=>void,release!:()=>void,settled!:()=>void,runs=0;
    const firstDrain=new Promise<void>(resolve=>{drained=resolve;});
    const firstRelease=new Promise<void>(resolve=>{release=resolve;});
    const secondRefresh=new Promise<void>(resolve=>{settled=resolve;});
    const f=taskFixture(true,async work=>{
      const first=++runs===1;
      const result=await work();
      if(first){drained();await firstRelease;}
      return result;
    });
    f.registryAudit.mockImplementation(async()=>{if(f.registryAudit.mock.calls.length===2)settled();});
    const event={connectionId:'c',accountId:'account-a',providerSessionId:'1',deauthorize:false};
    try{
      await f.tasks.start();
      await f.tasks.enqueue(ctx,event);
      await firstDrain;
      await f.tasks.enqueue(ctx,{...event,providerSessionId:'2'});
      expect(f.sync.reconcile).toHaveBeenCalledOnce();
      release();
      await secondRefresh;
      expect(f.sync.reconcile.mock.calls.map(call=>call[1])).toEqual([
        {connectionId:'c',providerSessionId:'1'},{connectionId:'c',providerSessionId:'2'},
      ]);
      expect(f.registryAudit.mock.calls).toEqual([['s'],['s']]);
      expect(f.sync.audit).not.toHaveBeenCalled();
    }finally{release();await f.tasks.stop();}
  });
  it('awaits a full audit requested while the webhook runner is settling',async()=>{
    vi.useFakeTimers();
    let drained!:()=>void,release!:()=>void,auditStarted!:()=>void,finishAudit!:()=>void,runs=0;
    const firstDrain=new Promise<void>(resolve=>{drained=resolve;});
    const firstRelease=new Promise<void>(resolve=>{release=resolve;});
    const inAudit=new Promise<void>(resolve=>{auditStarted=resolve;});
    const auditRelease=new Promise<void>(resolve=>{finishAudit=resolve;});
    const f=taskFixture(true,async work=>{
      const first=++runs===1;
      const result=await work();
      if(first){drained();await firstRelease;}
      return result;
    });
    f.sync.audit.mockImplementation(async()=>{auditStarted();await auditRelease;return 0;});
    try{
      await f.tasks.start();
      await f.tasks.enqueue(ctx,{connectionId:'c',accountId:'account-a',providerSessionId:'1',deauthorize:false});
      await firstDrain;
      let completed=false;
      const manual=f.tasks.reconcileNow().then(()=>{completed=true;});
      release();
      await inAudit;
      expect(completed).toBe(false);
      finishAudit();
      await manual;
      expect(completed).toBe(true);
      expect(f.registryAudit.mock.calls).toEqual([['s'],[]]);
    }finally{release();finishAudit();await f.tasks.stop();}
  });
  it('schedules the next audit when a full audit finishes even with webhook work still running',async()=>{
    vi.useFakeTimers();
    let started!:()=>void,release!:()=>void;
    const inRefresh=new Promise<void>(resolve=>{started=resolve;});
    const pendingRefresh=new Promise<void>(resolve=>{release=resolve;});
    const f=taskFixture(true);
    const event={connectionId:'c',accountId:'account-a',providerSessionId:'1',deauthorize:false};
    f.registryAudit.mockImplementation(async sessionId=>{
      if(sessionId===undefined&&f.sync.audit.mock.calls.length===1)await f.tasks.enqueue(ctx,event);
      if(sessionId!==undefined){started();await pendingRefresh;}
    });
    try{
      await f.tasks.start();
      await vi.advanceTimersByTimeAsync(0);
      await inRefresh;
      expect(f.sync.audit).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.sync.audit).toHaveBeenCalledOnce();
      release();
      await f.tasks.reconcileNow('webhook');
      expect(f.sync.audit).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
    }finally{release();await f.tasks.stop();}
  });
  it('signed partial/duplicate webhook reads current provider truth and malformed signature writes nothing',async()=>{
    vi.useFakeTimers();const h=taskFixture(true);await h.tasks.start();
    const webhook=new MainZoomWebhook(h.tasks,clock),binding={context:ctx,connectionId:'conn-a',accountId:'account-a',secret:'synthetic-secret'};
    const timestamp=String(now.getTime()/1000),raw=JSON.stringify({event:'meeting.updated',event_ts:1,payload:{account_id:'account-a',object:{id:'123',join_url:'private-sentinel'}}});
    const headers={'x-zm-request-timestamp':timestamp,'x-zm-signature':'v0='+createHmac('sha256',binding.secret).update('v0:'+timestamp+':'+raw).digest('hex')};
    expect(await webhook.receive(binding,raw+' ',headers)).toEqual({status:401});expect(h.grants.connection).not.toHaveBeenCalled();
    expect(await webhook.receive(binding,raw,headers)).toEqual({status:204});await h.tasks.reconcileNow();
    expect(h.sync.reconcile).toHaveBeenCalledWith(ctx,{connectionId:'conn-a',providerSessionId:'123'});
    expect(JSON.stringify(h.sync.reconcile.mock.calls)).not.toContain('private-sentinel');
    expect(await webhook.receive(binding,raw,headers)).toEqual({status:204});await h.tasks.reconcileNow();
    await h.tasks.stop();expect(await webhook.receive(binding,raw,headers)).toEqual({status:503});
  });
});


describe('S1a retained OAuth and webhook business boundaries',()=>{
  it('PKCE begin keeps verifier private and rejects unregistered callbacks without saving state',async()=>{
    const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
    const save=vi.spyOn(store,'saveOAuthState').mockResolvedValue(),fetcher=vi.fn();
    const oauth=new MainZoomOAuth(store,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:['https://example.test/callback'],stateLifetimeMs:60000,fetcher,now:clock});
    await expect(oauth.begin(ctx,'conn-a','https://foreign.example/callback')).rejects.toThrow('registered');
    expect(save).not.toHaveBeenCalled();
    const url=new URL(await oauth.begin(ctx,'conn-a','https://example.test/callback')),saved=save.mock.calls[0]![1];
    expect(url.origin).toBe('https://zoom.us');expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(saved.state);expect(url.search).not.toContain(saved.verifier);
    expect(saved.expiresAt).toEqual(new Date(now.getTime()+60000));expect(fetcher).not.toHaveBeenCalled();
  });
  it('definitive OAuth rejection disconnects and omits provider body; valid rotation preserves the new refresh token',async()=>{
    for(const rejected of [true,false]){
      const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,codec,new SessionProcessCoordinator(),clock);
      vi.spyOn(store,'read').mockResolvedValue({id:'g',version:'v1',state:'ready',grant:{accessToken:'old',refreshToken:'old-refresh',expiresAt:'2026-11-01T17:00:00Z',scopes:[],accountId:'account-a',hostUserId:'host-a'}});
      const state=vi.spyOn(store,'state').mockResolvedValue(),replace=vi.spyOn(store,'replace').mockResolvedValue('v2');
      const fetcher=vi.fn(async()=>rejected?new Response('PRIVATE-PROVIDER-BODY',{status:400}):Response.json({access_token:'new',refresh_token:'new-refresh',expires_in:3600,scope:'meeting:read:meeting'}));
      const oauth=new MainZoomOAuth(store,{clientId:'synthetic',clientSecret:'synthetic',registeredRedirectUris:[],stateLifetimeMs:60000,fetcher,now:clock});
      if(rejected){await expect(oauth.token(ctx,'conn-a')).rejects.toMatchObject({code:'grant-disconnected',message:expect.not.stringContaining('PRIVATE-PROVIDER-BODY')});expect(state).toHaveBeenLastCalledWith(ctx,'conn-a','disconnected');expect(replace).not.toHaveBeenCalled();}
      else{expect((await oauth.token(ctx,'conn-a')).accessToken).toBe('new');expect(replace).toHaveBeenCalledWith(ctx,'conn-a','v1',expect.objectContaining({refreshToken:'new-refresh'}));}
    }
  });
  it('private codec rejects scope replay and tampering while canonical associated data decrypts',()=>{
    const value={accessToken:'private-access',refreshToken:'private-refresh'},sealed=codec.seal(value,'org-a/grant/v1');
    expect(sealed).not.toContain(value.accessToken);expect(codec.open(sealed,'org-a/grant/v1')).toEqual(value);
    expect(()=>codec.open(sealed,'org-b/grant/v1')).toThrow('Cannot decrypt');
    const damaged=JSON.parse(sealed);damaged.ciphertext='AAAA';expect(()=>codec.open(JSON.stringify(damaged),'org-a/grant/v1')).toThrow('Cannot decrypt');
  });
  it('reads existing v1 private records and requires a full authentication tag',()=>{
    const legacy={v:1,key:'test-only',nonce:'4Q5GUFHORaFDlK0S',
      ciphertext:'lEqdIHe/l63UCDogWJ/inFsOih5+n0lI6c5tQbH9EoJnmCdX',tag:'gqYh0YA7vDQk/9yPV1qzlA=='};
    const value={scope:'synthetic legacy fixture'},aad='fixture/v1';
    expect(codec.open(JSON.stringify(legacy),aad)).toEqual(value);
    for(const bytes of [0,12,17]){
      const malformed={...legacy,tag:Buffer.alloc(bytes).toString('base64')};
      expect(()=>codec.open(JSON.stringify(malformed),aad)).toThrow('Cannot decrypt session private record');
    }
    const sealed=codec.seal(value,aad);
    expect(Buffer.from(JSON.parse(sealed).tag,'base64')).toHaveLength(16);
    expect(codec.open(sealed,aad)).toEqual(value);
  });
  it('webhook wrong account, signature and timestamp do no work; challenge and current account controls succeed',async()=>{
    vi.useFakeTimers();const f=taskFixture(true),webhook=new MainZoomWebhook(f.tasks,clock);
    const binding={context:ctx,connectionId:'conn-a',accountId:'account-a',secret:'synthetic-secret'};
    const sign=(raw:string,timestamp=String(now.getTime()/1000))=>({'x-zm-request-timestamp':timestamp,'x-zm-signature':'v0='+createHmac('sha256',binding.secret).update('v0:'+timestamp+':'+raw).digest('hex')});
    const raw=JSON.stringify({event:'meeting.updated',event_ts:1,payload:{account_id:'account-a',object:{id:'123'}}});
    const foreign=JSON.stringify({event:'meeting.updated',event_ts:1,payload:{account_id:'foreign',object:{id:'123'}}});
    expect(await webhook.receive(binding,foreign,sign(foreign))).toEqual({status:403});
    expect(await webhook.receive(binding,raw+' ',sign(raw))).toEqual({status:401});
    expect(await webhook.receive(binding,raw,sign(raw,'1'))).toEqual({status:401});
    expect(f.h.authorize).not.toHaveBeenCalled();expect(f.grants.connection).not.toHaveBeenCalled();
    const challenge=JSON.stringify({event:'endpoint.url_validation',payload:{plainToken:'challenge'}});
    expect(await webhook.receive(binding,challenge,sign(challenge))).toEqual({status:200,body:{plainToken:'challenge',encryptedToken:createHmac('sha256',binding.secret).update('challenge').digest('hex')}});
    expect(f.h.authorize).not.toHaveBeenCalled();expect(f.sync.reconcile).not.toHaveBeenCalled();
    expect(await webhook.receive(binding,raw,sign(raw))).toEqual({status:503});
    await f.tasks.start();expect(await webhook.receive(binding,raw,sign(raw))).toEqual({status:204});await f.tasks.reconcileNow();
    expect(f.sync.reconcile).toHaveBeenCalledOnce();await f.tasks.stop();
  });
  it('overlapping webhook duplicates coalesce while an audit is pending and acceptance failures remain retryable',async()=>{
    vi.useFakeTimers();const f=taskFixture(true);let finish!:(n:number)=>void;
    f.sync.audit.mockImplementationOnce(()=>new Promise<number>(resolve=>{finish=resolve;}));
    await f.tasks.start();const audit=f.tasks.reconcileNow();await vi.waitFor(()=>expect(f.sync.audit).toHaveBeenCalledOnce());
    const input={connectionId:'conn-a',accountId:'account-a',providerSessionId:'123',deauthorize:false};
    expect(await f.tasks.enqueue(ctx,input)).toBe(true);expect(await f.tasks.enqueue(ctx,input)).toBe(true);
    finish(0);await audit;await f.tasks.reconcileNow();expect(f.sync.reconcile).toHaveBeenCalledOnce();
    f.grants.connection.mockResolvedValueOnce({providerAccountId:'other',health:'connected'});expect(await f.tasks.enqueue(ctx,input)).toBe(false);
    expect(await f.tasks.enqueue(ctx,input)).toBe(true);await f.tasks.reconcileNow();expect(f.sync.reconcile).toHaveBeenCalledTimes(2);await f.tasks.stop();
  });
});
