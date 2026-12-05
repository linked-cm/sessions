import {createHmac} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {sessionSchedulePath} from '../src/backend/main/context.js';
import {SessionConnection,ZoomGrantRecord,ZoomOAuthState} from '../src/shapes/models.js';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {connectionId} from './fixtures/main-dsl.js';
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
function fixture(){
  const f=hostFixture(),worker={...ctx,actorId:'worker'},original=f.authenticate.getMockImplementation()!;
  f.authenticate.mockImplementation(async request=>({...await original(request),context:worker}));
  const webhook=vi.fn(async()=>({context:worker,connectionId,accountId:'acct',secret:'fixture-webhook'}));f.options.verifier.webhook=webhook;
  const request=(body:unknown,path='webhook',signature=true)=>{const raw=JSON.stringify(body),timestamp=String(Math.floor(Date.now()/1000));return new Request('https://app.example/sessions/zoom/'+path,{method:'POST',headers:{'content-type':'application/json','x-zm-request-timestamp':timestamp,
    'x-zm-signature':signature?'v0='+createHmac('sha256','fixture-webhook').update('v0:'+timestamp+':'+raw).digest('hex'):'v0='+'0'.repeat(64)},body:raw});};
  const event={event:'meeting.updated',event_ts:Date.now(),payload:{account_id:'acct',object:{id:'123'}}};
  return {...f,worker,webhook,request,event};
}
describe('fixed provider callback and detached automation admission (unit signed payloads)',()=>{
  it('invalid signature/account and wrong callback route never enqueue; signed validation works without sending activation',async()=>{
    const f=fixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    expect((await handler(f.request(f.event,'webhook',false))).status).toBe(401);
    expect((await handler(f.request({...f.event,payload:{...f.event.payload,account_id:'foreign'}}))).status).toBe(403);
    expect((await handler(f.request(f.event,'deauthorization'))).status).toBe(400);expect(f.ds.queries).toHaveLength(0);
    const validated=await handler(f.request({event:'endpoint.url_validation',payload:{plainToken:'challenge'}}));expect(validated.status).toBe(200);
    expect(await validated.json()).toEqual({plainToken:'challenge',encryptedToken:createHmac('sha256','fixture-webhook').update('challenge').digest('hex')});
    expect((await handler(f.request(f.event))).status).toBe(503);expect(f.fetcher).not.toHaveBeenCalled();await runtime.stop();
  });
  it('acknowledges a signed uninstall only after scoped credential removal and retains that on restart',async()=>{
    vi.useFakeTimers();
    const f=fixture();
    f.options.configuration!.maintenanceActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const uninstall={event:'app_deauthorized',payload:{account_id:'acct',client_id:'fixture-client',
      user_id:'fixture-host',deauthorization_time:new Date().toISOString(),signature:'synthetic-event-id'}};
    const siblingId='https://test.example/connection-sibling';
    const entered=deferred<void>(),release=deferred<void>();
    try{
      await runtime.runNative(ctx,c=>c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',
        refreshToken:'synthetic-refresh',expiresAt:'2027-01-01T00:00:00.000Z',scopes:[],accountId:'acct',hostUserId:'fixture-host'}));
      f.ds.seed(SessionConnection,{id:siblingId,...ctx,providerKind:'zoom',providerAccountId:'other-acct',grantedApplicationIds:['app-a'],health:'connected'});
      f.ds.seed(ZoomGrantRecord,{id:'sibling-grant',...ctx,connection:{id:siblingId},version:'sibling-version',encryptedGrant:'sibling-credential',state:'ready'});
      f.ds.seed(ZoomOAuthState,{id:'sibling-oauth',...ctx,actorId:ctx.actorId,connectionId:siblingId,redirectUri:'https://app.example/callback',encryptedVerifier:'sibling-verifier',expiresAt:new Date(Date.now()+60_000),used:false});
      f.ds.seed(ZoomOAuthState,{id:'primary-oauth',...ctx,actorId:'other-human',connectionId,redirectUri:'https://app.example/callback',encryptedVerifier:'primary-verifier',expiresAt:new Date(Date.now()+60_000),used:false});
      f.ds.seed(ZoomOAuthState,{id:'foreign-oauth',organizationId:'foreign',applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main',actorId:ctx.actorId,connectionId,redirectUri:'https://app.example/callback',encryptedVerifier:'foreign-verifier',expiresAt:new Date(Date.now()+60_000),used:false});
      await runtime.start();
      expect((await handler(f.request(uninstall))).status).toBe(400);
      expect((await handler(f.request(uninstall,'deauthorization',false))).status).toBe(401);
      expect((await runtime.runNative(ctx,c=>c.services.grants.read(ctx,connectionId))).state).toBe('ready');
      const update=f.ds.updateQuery.bind(f.ds);
      vi.spyOn(f.ds,'updateQuery').mockImplementation(async query=>{
        const descriptor=query.toJSON();
        if(descriptor.shape===SessionConnection.shape.id&&descriptor.data.health==='disconnected'){
          entered.resolve();await release.promise;
        }
        return update(query);
      });
      const response=handler(f.request(uninstall,'deauthorization'));
      expect(await Promise.race([entered.promise.then(()=> 'write'),response.then(()=> 'response')])).toBe('write');
      expect((await runtime.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId)))?.health).toBe('connected');
      release.resolve();
      expect((await response).status).toBe(204);
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(204);
      expect(f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId)?.health).toBe('disconnected');
      expect(f.ds.all(ZoomGrantRecord).filter((row:{connection?:{id:string}})=>row.connection?.id===connectionId)).toEqual([]);
      expect(f.ds.all(ZoomOAuthState).filter((row:{id:string;connectionId:string})=>row.connectionId===connectionId&&row.id!=='foreign-oauth')).toEqual([]);
      expect(f.ds.all(ZoomGrantRecord)).toContainEqual(expect.objectContaining({id:'sibling-grant',encryptedGrant:'sibling-credential'}));
      expect(f.ds.all(ZoomOAuthState).map((row:{id:string})=>row.id).sort()).toEqual(['foreign-oauth','sibling-oauth']);
      expect(runtime.components.worker.running).toBe(false);
    }finally{release.resolve();await runtime.stop();}
    const restarted=f.make();
    try{
      await restarted.start();
      const again=createSessionHttpHandler(restarted);
      const read=restarted.runNative(ctx,c=>c.services.grants.read(ctx,connectionId));
      await expect(read).rejects.toMatchObject({code:'grant-disconnected',status:409});
      expect((await restarted.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId)))?.health).toBe('disconnected');
      expect((await again(f.request(uninstall,'deauthorization'))).status).toBe(204);
      await expect(restarted.runNative(ctx,c=>c.services.grants.read(ctx,connectionId))).rejects.toMatchObject({code:'grant-disconnected'});
      expect(f.ds.all(ZoomGrantRecord).filter((row:{connection?:{id:string}})=>row.connection?.id===connectionId)).toEqual([]);
      expect(f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId)?.health).toBe('disconnected');
      expect(f.ds.all(ZoomGrantRecord)).toContainEqual(expect.objectContaining({id:'sibling-grant',encryptedGrant:'sibling-credential'}));
      expect(f.fetcher).not.toHaveBeenCalled();
    }finally{await restarted.stop();}
  });
  it('returns a retryable response when the connection write is unconfirmed',async()=>{
    vi.useFakeTimers();
    const f=fixture();
    f.options.configuration!.maintenanceActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const uninstall={event:'app_deauthorized',payload:{account_id:'acct',deauthorization_time:new Date().toISOString()}};
    try{
      await runtime.runNative(ctx,c=>c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',
        refreshToken:'synthetic-refresh',expiresAt:'2027-01-01T00:00:00.000Z',scopes:[],accountId:'acct',hostUserId:'fixture-host'}));
      await runtime.start();
      const update=f.ds.updateQuery.bind(f.ds);let dropNext=true;
      vi.spyOn(f.ds,'updateQuery').mockImplementation(async query=>{
        const descriptor=query.toJSON();
        if(dropNext&&descriptor.shape===SessionConnection.shape.id&&descriptor.data.health==='disconnected'){
          dropNext=false;return [];
        }
        return update(query);
      });
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(503);
      expect((await runtime.runNative(ctx,c=>c.services.grants.read(ctx,connectionId))).state).toBe('ready');
      expect((await runtime.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId)))?.health).toBe('connected');
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(204);
      expect((await runtime.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId)))?.health).toBe('disconnected');
      expect(f.fetcher).not.toHaveBeenCalled();
    }finally{await runtime.stop();}
  });
  it('keeps provider use disabled if scoped credential removal needs a retry',async()=>{
    vi.useFakeTimers();
    const f=fixture();
    f.options.configuration!.maintenanceActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const uninstall={event:'app_deauthorized',payload:{account_id:'acct',deauthorization_time:new Date().toISOString()}};
    try{
      const nearExpiry=new Date(Date.now()+1000).toISOString();
      await runtime.runNative(ctx,c=>c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',
        refreshToken:'synthetic-refresh',expiresAt:nearExpiry,scopes:[],accountId:'acct',hostUserId:'fixture-host'}));
      await runtime.start();
      const remove=f.ds.deleteQuery.bind(f.ds);let skipGrant=true;
      vi.spyOn(f.ds,'deleteQuery').mockImplementation(async query=>{
        const descriptor=query.toJSON();
        if(skipGrant&&descriptor.shape===ZoomGrantRecord.shape.id){skipGrant=false;return [];}
        return remove(query);
      });
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(503);
      const read=()=>runtime.runNative(ctx,c=>c.services.grants.read(ctx,connectionId));
      expect(await read()).toMatchObject({state:'ready',connectionHealth:'disconnected'});
      expect(f.ds.all(ZoomGrantRecord).some((row:{connection?:{id:string}})=>row.connection?.id===connectionId)).toBe(true);
      await expect(runtime.runNative(ctx,c=>c.services.oauth.token(ctx,connectionId))).rejects.toMatchObject({code:'grant-disconnected'});
      expect(f.fetcher).not.toHaveBeenCalled();
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(204);
      await expect(read()).rejects.toMatchObject({code:'grant-disconnected',status:409});
      expect(f.ds.all(ZoomGrantRecord).filter((row:{connection?:{id:string}})=>row.connection?.id===connectionId)).toEqual([]);
      expect(f.ds.all(SessionConnection).find((row:{id:string})=>row.id===connectionId)?.health).toBe('disconnected');
    }finally{await runtime.stop();}
  });
  it('leaves an expired uninstall retryable while another operation holds its connection',async()=>{
    vi.useFakeTimers();
    const f=fixture();
    f.options.configuration!.maintenanceActivation={enabled:true,runtime:f.options.runtime};
    const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const uninstall={event:'app_deauthorized',payload:{account_id:'acct',deauthorization_time:new Date().toISOString()}};
    const entered=deferred<void>(),release=deferred<void>();
    let held:Promise<unknown>|undefined;
    try{
      await runtime.runNative(ctx,c=>c.services.grants.connect(ctx,connectionId,{accessToken:'synthetic-access',
        refreshToken:'synthetic-refresh',expiresAt:'2027-01-01T00:00:00.000Z',scopes:[],accountId:'acct',hostUserId:'fixture-host'}));
      await runtime.start();
      const coordinator=runtime.components.services.coordinator;
      held=coordinator.runSchedule([sessionSchedulePath(ctx,connectionId)],async()=>{entered.resolve();await release.promise;});
      await entered.promise;
      const response=handler(f.request(uninstall,'deauthorization'));
      await vi.advanceTimersByTimeAsync(f.options.limits.requestMs);
      expect((await response).status).toBe(503);
      release.resolve();await held;
      const read=()=>runtime.runNative(ctx,c=>c.services.grants.read(ctx,connectionId));
      expect((await read()).state).toBe('ready');
      expect((await handler(f.request(uninstall,'deauthorization'))).status).toBe(204);
      await expect(read()).rejects.toMatchObject({code:'grant-disconnected'});
      expect((await runtime.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId)))?.health).toBe('disconnected');
    }finally{release.resolve();await held;await runtime.stop();}
  });
  it.each([false,true])('accepted HTTP work after response-close uses separate automation admission (denied=%s), coalesces and recovers',async denied=>{
    vi.useFakeTimers();const f=fixture(),reported=deferred<unknown>();f.options.automation.onError=vi.fn(error=>reported.resolve(error));f.options.configuration!.deliveryActivation={enabled:true,runtime:f.options.runtime};const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    await runtime.start();const tasks=runtime.components.services.tasks,original=tasks.reconcileNow.bind(tasks),held=deferred<void>();
    const delayed=vi.spyOn(tasks,'reconcileNow').mockImplementation(trigger=>held.promise.then(()=>original(trigger)));
    const sync=vi.spyOn(runtime.components.services.sync,'reconcile').mockImplementation(async(context)=>{
      expect(context.actorId).toBe('worker');expect(await runtime.components.services.grants.connection(context,connectionId)).toBeTruthy();
      return {state:'synced',sessionId:'session',revision:'r1'};
    });
    const response=await handler(f.request(f.event));expect(response.status).toBe(204);expect(f.close).toHaveBeenCalledOnce();expect(sync).not.toHaveBeenCalled();
    f.requestCurrent.mockReturnValue(false);const queries=f.ds.queries.length;
    if(denied)f.authorize.mockRejectedValue(Error('automation denied'));
    delayed.mockRestore();held.resolve();await Promise.resolve();
    const results=await Promise.allSettled([original(),original()]);
    if(denied){expect(results.every(value=>value.status==='rejected')).toBe(true);expect(sync).not.toHaveBeenCalled();expect(f.ds.queries).toHaveLength(queries);
      await reported.promise;expect(f.options.automation.onError).toHaveBeenCalled();f.authorize.mockImplementation(async()=>{});await Promise.all([original(),original()]).catch(error=>{throw new Error('recovery failed',{cause:error});});}
    expect(sync).toHaveBeenCalledOnce();expect(f.fetcher).not.toHaveBeenCalled();await runtime.stop().catch(error=>{throw new Error('stop failed',{cause:error});});expect(vi.getTimerCount()).toBe(0);
  });
});
