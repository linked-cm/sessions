import {createHmac} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {hostFixture,ctx} from './fixtures/host.js';
import {connectionId} from './fixtures/main-dsl.js';

it('preserves a replacement Zoom authorization on delayed redelivery of an older uninstall',async()=>{
  vi.useFakeTimers();
  const start=Date.parse('2026-12-03T00:00:00.000Z');
  vi.setSystemTime(start);
  const f=hostFixture();
  const worker={...ctx,actorId:'worker'};
  const auth=f.authenticate.getMockImplementation()!;
  f.authenticate.mockImplementation(async request=>({...await auth(request),context:worker}));
  const secret='local-synthetic-webhook';
  let webhookAccount='acct';
  f.options.verifier.webhook=async()=>({context:worker,connectionId,accountId:webhookAccount,secret});
  f.options.configuration!.maintenanceActivation={enabled:true,runtime:f.options.runtime};
  let runtime=f.make();
  const callback=(eventTime:number,eventTimestamp=eventTime)=>{
    const raw=JSON.stringify({event:'app_deauthorized',event_ts:eventTimestamp,
      payload:{account_id:'acct',user_id:'fixture-host',client_id:'fixture-client',deauthorization_time:new Date(eventTime).toISOString()}});
    const timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac('sha256',secret).update('v0:'+timestamp+':'+raw).digest('hex');
    return new Request('https://app.example/sessions/zoom/deauthorization',{method:'POST',headers:{
      'content-type':'application/json','x-zm-request-timestamp':timestamp,'x-zm-signature':'v0='+signature},body:raw});
  };
  const attach=(name:string)=>runtime.runNative(ctx,c=>c.services.grants.connect(ctx,connectionId,{
    accessToken:name,refreshToken:'synthetic-refresh',expiresAt:'2030-01-01T00:00:00.000Z',accountId:'acct',hostUserId:'fixture-host',scopes:[]}));
  const state=()=>runtime.runNative(ctx,c=>c.services.grants.connection(ctx,connectionId));
  try{
    await attach('original-authorization');
    await runtime.start();
    const request=(eventTime:number,eventTimestamp?:number)=>createSessionHttpHandler(runtime)(callback(eventTime,eventTimestamp));
    const oldEvent=start+1000;
    vi.setSystemTime(oldEvent);
    expect((await request(oldEvent)).status).toBe(204);
    expect(await state()).toMatchObject({health:'disconnected',providerAccountId:'',credentialReference:'',pendingUnlink:false});
    webhookAccount='';
    expect((await request(oldEvent)).status).toBe(204);
    webhookAccount='acct';
    vi.setSystemTime(start+2000);
    await attach('replacement-authorization');
    vi.setSystemTime(start+3000);
    await runtime.stop();
    runtime=f.make();
    await runtime.start();
    expect((await request(oldEvent,start+3000)).status).toBe(204);
    expect(await state()).toMatchObject({health:'connected'});
    expect(await runtime.runNative(ctx,c=>c.services.oauth.token(ctx,connectionId))).toMatchObject({
      accessToken:'replacement-authorization'});
    const newEvent=start+4000;
    vi.setSystemTime(newEvent);
    expect((await request(newEvent)).status).toBe(204);
    expect(await state()).toMatchObject({health:'disconnected'});
  }finally{
    await runtime.stop();
    vi.useRealTimers();
  }
});
