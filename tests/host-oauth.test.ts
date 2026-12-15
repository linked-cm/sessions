import {afterEach,describe,expect,it,vi} from 'vitest';
import {MainZoomOAuth,type MainZoomOAuthOptions} from '../src/backend/main/oauth.js';
import {MainGraphZoomGrantStore} from '../src/backend/main/grants.js';
import {SessionProcessCoordinator} from '../src/backend/main/context.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {mainContext as ctx,mainBinding} from './fixtures/main-backend.js';
const base={clientId:'fixture',registeredRedirectUris:['https://app.example/callback'],stateLifetimeMs:1000};
function fixture(){
  const h=mainBinding(),store=new MainGraphZoomGrantStore(h.binding,new ZoomPrivateCodec({activeKeyId:'fixture',readKey:()=>new Uint8Array(32)}),new SessionProcessCoordinator());
  let state='ready';const grant={accessToken:'old',refreshToken:'old-refresh',expiresAt:'2020-01-01T00:00:00Z',scopes:[],accountId:'account',hostUserId:'host'};
  vi.spyOn(store,'read').mockImplementation(async()=>({id:'grant',version:'v1',state,grant}));
  const mark=vi.spyOn(store,'state').mockImplementation(async(_ctx,_id,value)=>{state=value;});
  vi.spyOn(store,'replace').mockImplementation(async()=>{state='ready';return 'v2';});
  const fetcher=vi.fn(async()=>new Response(JSON.stringify({access_token:'fresh',refresh_token:'fresh-refresh',expires_in:3600,scope:'read'})));
  return {...h,store,mark,fetcher};
}
afterEach(()=>vi.restoreAllMocks());
describe('host lazy OAuth configuration (unit ports)',()=>{
  it('construction never resolves secrets; denied context never reaches resolver or HTTP',async()=>{
    const h=fixture(),resolveClientSecret=vi.fn(async()=>'fixture-secret');
    const oauth=new MainZoomOAuth(h.store,{...base,resolveClientSecret,fetcher:h.fetcher});
    expect(resolveClientSecret).not.toHaveBeenCalled();expect(h.read).not.toHaveBeenCalled();
    await expect(oauth.token({...ctx,actorId:'other'},'connection')).rejects.toThrow();
    expect(resolveClientSecret).not.toHaveBeenCalled();expect(h.fetcher).not.toHaveBeenCalled();
    expect((await oauth.token(ctx,'connection')).accessToken).toBe('fresh');expect(resolveClientSecret).toHaveBeenCalledOnce();
  });
  it.each(['literal','resolver'] as const)('%s valid configuration retains successful token exchange',async(kind)=>{
    const h=fixture(),options=kind==='literal'?{clientSecret:'fixture-secret'}:{resolveClientSecret:async()=>'fixture-secret'};
    const oauth=new MainZoomOAuth(h.store,{...base,...options,fetcher:h.fetcher});
    expect((await oauth.token(ctx,'connection')).accessToken).toBe('fresh');expect(h.fetcher).toHaveBeenCalledOnce();
    expect(h.mark).toHaveBeenCalledWith(ctx,'connection','uncertain');
  });
  it.each([undefined,null,'', '   ',{},1])('invalid resolved primitive fails definitely before rotation or HTTP: %j',async(value)=>{
    const h=fixture(),resolveClientSecret=vi.fn(async()=>value as string),oauth=new MainZoomOAuth(h.store,{...base,resolveClientSecret,fetcher:h.fetcher});
    await expect(oauth.token(ctx,'connection')).rejects.toMatchObject({code:'setup-required',definiteNoSend:true});
    expect(h.mark).not.toHaveBeenCalled();expect(h.fetcher).not.toHaveBeenCalled();
    resolveClientSecret.mockResolvedValue('fixture-secret');expect((await oauth.token(ctx,'connection')).accessToken).toBe('fresh');
  });
  it('failed resolver exposes no thrown secret value and allows explicit retry before any exchange',async()=>{
    const h=fixture(),resolver=vi.fn(async():Promise<string>=>{throw {private:'must-not-escape'};}),oauth=new MainZoomOAuth(h.store,{...base,resolveClientSecret:resolver,fetcher:h.fetcher});
    await expect(oauth.token(ctx,'connection')).rejects.toMatchObject({message:'OAuth client secret unavailable',definiteNoSend:true});
    expect(h.mark).not.toHaveBeenCalled();expect(h.fetcher).not.toHaveBeenCalled();
    resolver.mockResolvedValue('fixture');expect((await oauth.token(ctx,'connection')).accessToken).toBe('fresh');
  });
  it.each(['revoked','expired'])('%s authority during secret await prevents rotation and HTTP',async()=>{
    const h=fixture();let release!:(value:string)=>void,entered!:()=>void;
    const began=new Promise<void>(resolve=>{entered=resolve;});
    const oauth=new MainZoomOAuth(h.store,{...base,resolveClientSecret:()=>{entered();return new Promise(resolve=>{release=resolve;});},fetcher:h.fetcher});
    const pending=oauth.token(ctx,'connection');await began;h.authorize.mockRejectedValue(new Error('authority lost'));release('fixture');
    await expect(pending).rejects.toThrow();expect(h.mark).not.toHaveBeenCalled();expect(h.fetcher).not.toHaveBeenCalled();
    h.authorize.mockResolvedValue(undefined);const positive=oauth.token(ctx,'connection');await new Promise(resolve=>setTimeout(resolve,0));release('fixture');
    expect((await positive).accessToken).toBe('fresh');
  });
  it('both/neither/malformed option branches reject while either valid branch constructs inertly',()=>{
    const h=fixture();for(const options of [{},{clientSecret:'',resolveClientSecret:async()=>'x'},{clientSecret:'x',resolveClientSecret:async()=>'x'},{clientSecret:{}},{resolveClientSecret:'x'}]){
      expect(()=>new MainZoomOAuth(h.store,{...base,...options} as MainZoomOAuthOptions)).toThrow();
    }
    expect(()=>new MainZoomOAuth(h.store,{...base,clientSecret:'x'})).not.toThrow();
    expect(()=>new MainZoomOAuth(h.store,{...base,resolveClientSecret:async()=>'x'})).not.toThrow();expect(h.fetcher).not.toHaveBeenCalled();
  });
});
