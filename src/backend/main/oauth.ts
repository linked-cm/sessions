import {createHash,randomBytes} from 'node:crypto';
import {parseInstant} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {ZoomApiError,ZoomTransportUncertain,parseZoomJson,record,text,ZoomHttp,type ZoomRequestGrant} from '../providers/zoom/ZoomHttp.js';
import type {ZoomGrant} from '../providers/zoom/ZoomPrivateCodec.js';
import {MainGraphZoomGrantStore} from './grants.js';
import {identifier} from './context.js';

interface MainZoomOAuthBaseOptions {
  clientId:string;registeredRedirectUris:readonly string[];stateLifetimeMs:number;
  fetcher?:typeof fetch;now?:()=>Date;
}
export type MainZoomOAuthOptions=MainZoomOAuthBaseOptions & (
  | {clientSecret:string;resolveClientSecret?:never}
  | {clientSecret?:never;resolveClientSecret:()=>Promise<string>}
);
/** Configuration failure before token transport; callers must not retry an unknown exchange. */
export class MainZoomOAuthSetupError extends Error {
  readonly code='setup-required';readonly definiteNoSend=true;
  constructor(){super('OAuth client secret unavailable');this.name='MainZoomOAuthSetupError';}
}
type TokenPayload=Pick<ZoomGrant,'accessToken'|'refreshToken'|'expiresAt'|'scopes'>;
/** One process serializes rotating credentials; unfinished rotation remains uncertain after restart. */
export class MainZoomOAuth {
  readonly options:MainZoomOAuthOptions;
  readonly fetcher:typeof fetch;
  readonly now:()=>Date;
  private readonly backoff=new Map<string,number>();
  constructor(readonly grants:MainGraphZoomGrantStore,options:MainZoomOAuthOptions){
    const literal=typeof options.clientSecret==='string'&&options.clientSecret.trim().length>0&&options.resolveClientSecret===undefined;
    const resolver=options.clientSecret===undefined&&typeof options.resolveClientSecret==='function';
    if(typeof options.clientId!=='string'||!options.clientId.trim()||(!literal&&!resolver)||!Number.isFinite(options.stateLifetimeMs)||options.stateLifetimeMs<=0)throw new TypeError('Explicit OAuth configuration required');
    for(const uri of options.registeredRedirectUris){const url=new URL(uri);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new TypeError('Registered HTTPS OAuth redirect required');}
    this.options=Object.freeze({...options,registeredRedirectUris:Object.freeze([...options.registeredRedirectUris])});
    this.fetcher=options.fetcher??globalThis.fetch;this.now=options.now??(()=>new Date());
  }
  private async tokenRequest(ctx:AuthorizedMainContext,operation:'read'|'write',parameters:Record<string,string>,beforeRequest?:()=>Promise<void>):Promise<TokenPayload>{
    await this.grants.admit(ctx,operation);
    let secret:unknown;
    try{secret=this.options.resolveClientSecret?await this.options.resolveClientSecret():this.options.clientSecret;}
    catch{throw new MainZoomOAuthSetupError();}
    if(typeof secret!=='string'||!secret.trim())throw new MainZoomOAuthSetupError();
    await this.grants.admit(ctx,operation);
    // Resolve configuration before marking a rotation uncertain. No token request has
    // occurred on resolver failure, while any later unknown outcome stays uncertain.
    await beforeRequest?.();
    await this.grants.admit(ctx,operation);
    let response:Response;
    try{response=await this.fetcher('https://zoom.us/oauth/token',{method:'POST',redirect:'error',headers:{
      Authorization:'Basic '+Buffer.from(this.options.clientId+':'+secret).toString('base64'),
      'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(parameters).toString(),
      signal:AbortSignal.timeout(10_000)});}
    catch{throw new ZoomTransportUncertain();}
    if(!response.ok){if(response.status>=500)throw new ZoomTransportUncertain();throw new ZoomApiError(response.status,
      response.status===429?'provider-backoff':'grant-disconnected',response.headers.get('retry-after')??undefined);}
    try{const value=record(parseZoomJson(await response.text()));
      if(typeof value.expires_in!=='number'||!Number.isFinite(value.expires_in)||value.expires_in<=0)throw new TypeError();
      return {accessToken:identifier(value.access_token),refreshToken:identifier(value.refresh_token),
        expiresAt:new Date(this.now().getTime()+value.expires_in*1000).toISOString(),scopes:text(value.scope).split(/\s+/).filter(Boolean)};
    }catch{throw new ZoomTransportUncertain();}
  }
  async token(context:AuthorizedMainContext,connectionId:string,rejectedGrant?:ZoomRequestGrant):Promise<ZoomRequestGrant>{
    const ctx=await this.grants.admit(context,'read');identifier(connectionId);
    return this.grants.coordinator.run(this.grants.key(ctx,'grant',connectionId),async()=>{
      const key=this.grants.key(ctx,'oauth-backoff',connectionId),until=this.backoff.get(key);
      if(until!==undefined&&until>this.now().getTime())throw new ZoomApiError(429,'provider-backoff',new Date(until).toISOString());
      const current=await this.grants.read(ctx,connectionId);
      if(current.state!=='ready'||current.connectionHealth==='disconnected')throw new ZoomApiError(409,'grant-disconnected');
      let {grant,version}=current;
      if(rejectedGrant&&(grant.accountId!==rejectedGrant.accountId||grant.hostUserId!==rejectedGrant.hostUserId))throw new ZoomApiError(409,'grant-disconnected');
      // A concurrent request may already have replaced the rejected credential.
      const tokenWasRejected=grant.accessToken===rejectedGrant?.accessToken&&
        (rejectedGrant.version===undefined||rejectedGrant.version===version);
      if(tokenWasRejected||parseInstant(grant.expiresAt).getTime()<=this.now().getTime()+30_000){
        try{
          const refreshed=await this.tokenRequest(ctx,'read',{grant_type:'refresh_token',refresh_token:grant.refreshToken},()=>this.grants.state(ctx,connectionId,'uncertain'));
          grant={...refreshed,hostUserId:grant.hostUserId,accountId:grant.accountId};
          version=await this.grants.replace(ctx,connectionId,current.version,grant);
        }catch(error){
          if(error instanceof ZoomApiError&&error.status===429){
            // A definite rate rejection did not rotate the credential. Preserve it,
            // and wait only for an actual provider-supplied backoff.
            if(error.retryAfter){const numeric=Number(error.retryAfter),retry=Number.isFinite(numeric)&&numeric>=0?
              this.now().getTime()+numeric*1000:Date.parse(error.retryAfter);
              if(Number.isFinite(new Date(retry).getTime())&&retry>this.now().getTime())this.backoff.set(key,retry);}
            await this.grants.state(ctx,connectionId,'ready');
          }else if(error instanceof ZoomApiError&&error.code==='grant-disconnected')await this.grants.state(ctx,connectionId,'disconnected');
          throw error;
        }
      }
      await this.grants.admit(ctx,'read');
      return {accessToken:grant.accessToken,hostUserId:grant.hostUserId,accountId:grant.accountId,version};
    });
  }
  async recordRejectedToken(context:AuthorizedMainContext,connectionId:string,rejected:ZoomRequestGrant):Promise<void>{
    const {version,accountId,hostUserId,accessToken}=rejected;
    const ctx=await this.grants.admit(context,'read');
    identifier(connectionId);
    if(!version)return;
    await this.grants.coordinator.run(this.grants.key(ctx,'grant',connectionId),async()=>{
      const current=await this.grants.read(ctx,connectionId);
      if(current.state==='ready'&&current.version===version&&current.grant.accountId===accountId&&
        current.grant.hostUserId===hostUserId&&current.grant.accessToken===accessToken){
        await this.grants.state(ctx,connectionId,'disconnected',version);
      }
    });
  }
  async begin(context:AuthorizedMainContext,connectionId:string,redirectUri:string):Promise<string>{
    const ctx=await this.grants.admit(context,'write');
    if(!this.options.registeredRedirectUris.includes(redirectUri))throw new TypeError('OAuth redirect is not registered');
    const state=randomBytes(32).toString('base64url'),verifier=randomBytes(32).toString('base64url');
    await this.grants.saveOAuthState(ctx,{state,connectionId,redirectUri,verifier,expiresAt:new Date(this.now().getTime()+this.options.stateLifetimeMs)});
    const url=new URL('https://zoom.us/oauth/authorize');
    url.search=new URLSearchParams({response_type:'code',client_id:this.options.clientId,redirect_uri:redirectUri,state,
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}).toString();
    return url.toString();
  }
  async complete(context:AuthorizedMainContext,state:string,code:string):Promise<{connectionId:string}>{
    const ctx=await this.grants.admit(context,'write');identifier(code);
    const pending=await this.grants.consumeOAuthState(ctx,state);
    if(!this.options.registeredRedirectUris.includes(pending.redirectUri))throw new TypeError('OAuth redirect is no longer registered');
    const token=await this.tokenRequest(ctx,'write',{grant_type:'authorization_code',code,redirect_uri:pending.redirectUri,code_verifier:pending.verifier});
    const http=new ZoomHttp({token:async candidate=>{await this.grants.admit(candidate,'write');return {accessToken:token.accessToken,hostUserId:'pending',accountId:'pending'};}},this.fetcher);
    const user=record(await http.request(ctx,pending.connectionId,'/users/me'));
    await this.grants.connect(ctx,pending.connectionId,{...token,hostUserId:identifier(user.id),accountId:identifier(user.account_id)},pending.id);
    return {connectionId:pending.connectionId};
  }
}
