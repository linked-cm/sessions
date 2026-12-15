import {snapshotZoomInput} from '../providers/zoom/snapshotZoomInput.js';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {SessionProvider,ProviderSessionRef,SessionDraft,SessionEdit,EditScope,ProviderRegistrationInput,ProviderRegistrationRef,ProviderInstanceRef} from '../../contracts/provider.js';
import type {ZoomSettingsV1} from '../../contracts/zoom.js';
import {ZoomHttp,ZoomApiError,type ZoomRequestGrant} from '../providers/zoom/ZoomHttp.js';
import {ZoomConnector} from '../providers/zoom/ZoomConnector.js';
import {validateZoomSettings} from '../providers/zoom/validateZoomSettings.js';
import {MainSessionStore,identifier,type MainSessionBinding} from './context.js';
import type {MainZoomOAuth} from './oauth.js';
export type MainProviderOperation='listImportable'|'read'|'create'|'update'|'cancel'|'listRegistrants'|'register'|'cancelRegistration'|'attendance'|'recordings';
export interface MainProviderTarget {connectionId:string;providerSessionId?:string;providerOccurrenceId?:string;providerRegistrantId?:string;providerInstanceId?:string}
export interface MainZoomProviderOptions {
  binding:MainSessionBinding;oauth:MainZoomOAuth;fetcher?:typeof fetch;now?:()=>Date;
  authorize(ctx:AuthorizedMainContext,operation:MainProviderOperation,target:Readonly<MainProviderTarget>):Promise<void>;
}
/** Reuses provider translation; admissions are checked again after token/GET preflight before writes. */
export class MainZoomConnector implements SessionProvider<ZoomSettingsV1>{
  readonly kind='zoom';
  readonly capabilities={sessionKinds:['meeting'] as Array<'meeting'|'webinar'>,create:true,import:true,registration:true,
    personalJoinLinks:true,attendance:true,recordings:true,breakoutPreassign:true,hostSurface:false};
  private readonly store:MainSessionStore;
  private readonly backoff=new Map<string,number>();
  constructor(readonly options:MainZoomProviderOptions){this.store=new MainSessionStore(options.binding);if(typeof options.authorize!=='function')throw new TypeError('Provider authorization is required');}
  private async admitted(context:AuthorizedMainContext,operation:MainProviderOperation,write:boolean,targetInput:MainProviderTarget){
    const target:MainProviderTarget={connectionId:identifier(targetInput.connectionId)};
    for(const key of ['providerSessionId','providerOccurrenceId','providerRegistrantId','providerInstanceId'] as const){const value=targetInput[key];if(value!==undefined)target[key]=identifier(value);}
    Object.freeze(target);
    const ctx=await this.store.admit(context,write?'write':'read');await this.options.authorize(ctx,operation,target);
    let connectionKey:string|undefined,tokenAccountId:string|undefined;
    const currentConnection=async(candidate:typeof ctx,accountId:string)=>{
      const connection=await this.store.connection(candidate,target.connectionId);
      if(!connection||connection.providerKind!=='zoom'||connection.health==='disconnected'||connection.providerAccountId!==accountId)throw new Error('Zoom connection grant changed');
    };
    const clock=this.options.now??(()=>new Date());
    const token=async(candidate:typeof ctx,connectionId:string,rejectedGrant?:ZoomRequestGrant)=>{
      await this.store.admit(candidate,write?'write':'read');await this.options.authorize(candidate,operation,target);
      connectionKey=this.store.key(candidate,'provider-backoff',connectionId);
      const until=this.backoff.get(connectionKey);if(until!==undefined&&until>clock().getTime())throw new ZoomApiError(429,'provider-backoff',new Date(until).toISOString());
      const grant=await this.options.oauth.token(candidate,connectionId,rejectedGrant);
      await currentConnection(candidate,grant.accountId);
      if(rejectedGrant)await this.options.authorize(candidate,operation,target);
      tokenAccountId=grant.accountId;
      return grant;
    };
    const access={token,refreshRejectedAccessToken:token,
      recordRejectedAccessToken:async(candidate:typeof ctx,connectionId:string,rejected:ZoomRequestGrant)=>{
        await this.store.admit(candidate,'read');
        await this.options.authorize(candidate,operation,target);
        await currentConnection(candidate,rejected.accountId);
        await this.options.oauth.recordRejectedToken(candidate,connectionId,rejected);
      }};
    const transport=this.options.fetcher??this.options.oauth.fetcher;
    const fetcher:typeof fetch=async(...args)=>{const response=await transport(...args);
      if(response.status===429&&connectionKey){const raw=response.headers.get('retry-after');if(raw){const number=Number(raw),until=Number.isFinite(number)&&number>=0?
        clock().getTime()+number*1000:Date.parse(raw);if(Number.isFinite(new Date(until).getTime())&&until>clock().getTime())this.backoff.set(connectionKey,until);}}
      return response;};
    const provider=new ZoomConnector(new ZoomHttp(access,fetcher,async()=>{
      await this.store.admit(ctx,'write');await this.options.authorize(ctx,operation,target);
      if(!tokenAccountId)throw new Error('Zoom credential context missing');
      await currentConnection(ctx,tokenAccountId);
    }));return {ctx,provider};
  }
  async listImportable(context:AuthorizedMainContext,connectionId:string,cursor?:string){const {ctx,provider}=await this.admitted(context,'listImportable',false,{connectionId});return provider.listImportable(ctx,connectionId,cursor);}
  async read(context:AuthorizedMainContext,reference:ProviderSessionRef){const ref={...reference},{ctx,provider}=await this.admitted(context,'read',false,ref);return provider.read(ctx,ref);}
  async create(context:AuthorizedMainContext,input:SessionDraft<ZoomSettingsV1>){const draft=snapshotZoomInput(input);validateZoomSettings(draft.providerSettings,true,true);const {ctx,provider}=await this.admitted(context,'create',true,{connectionId:draft.connectionId});return this.options.oauth.grants.coordinator.run(this.store.key(ctx,'provider-transport',draft.connectionId),()=>provider.create(ctx,draft));}
  async update(context:AuthorizedMainContext,reference:ProviderSessionRef,input:SessionEdit<ZoomSettingsV1>){const ref={...reference},edit=snapshotZoomInput(input);if(edit.providerSettings!==undefined)validateZoomSettings(edit.providerSettings,true);if(edit.scope!=='series'&&edit.scope!=='occurrence')throw new TypeError('Explicit edit scope required');const {ctx,provider}=await this.admitted(context,'update',true,ref);return this.options.oauth.grants.coordinator.run(this.store.key(ctx,'provider-transport',ref.connectionId),()=>provider.update(ctx,ref,edit));}
  async cancel(context:AuthorizedMainContext,reference:ProviderSessionRef,scope:EditScope){const ref={...reference};if(scope!=='series'&&scope!=='occurrence')throw new TypeError('Explicit cancellation scope required');const {ctx,provider}=await this.admitted(context,'cancel',true,ref);return this.options.oauth.grants.coordinator.run(this.store.key(ctx,'provider-transport',ref.connectionId),()=>provider.cancel(ctx,ref,scope));}
  async listRegistrants(context:AuthorizedMainContext,reference:ProviderSessionRef,cursor?:string){const ref={...reference},{ctx,provider}=await this.admitted(context,'listRegistrants',false,ref);return provider.listRegistrants(ctx,ref,cursor);}
  async register(context:AuthorizedMainContext,input:ProviderRegistrationInput){const value=snapshotZoomInput(input);if(value.scope!=='series'&&value.scope!=='occurrence')throw new TypeError('Explicit registration scope required');const {ctx,provider}=await this.admitted(context,'register',true,value.ref);return this.options.oauth.grants.coordinator.run(this.store.key(ctx,'provider-transport',value.ref.connectionId),()=>provider.register(ctx,value));}
  async cancelRegistration(context:AuthorizedMainContext,reference:ProviderRegistrationRef){const ref={...reference},{ctx,provider}=await this.admitted(context,'cancelRegistration',true,ref);return this.options.oauth.grants.coordinator.run(this.store.key(ctx,'provider-transport',ref.connectionId),()=>provider.cancelRegistration(ctx,ref));}
  async attendance(context:AuthorizedMainContext,reference:ProviderInstanceRef,cursor?:string){const ref={...reference},{ctx,provider}=await this.admitted(context,'attendance',false,ref);return provider.attendance(ctx,ref,cursor);}
  async recordings(context:AuthorizedMainContext,reference:ProviderInstanceRef,cursor?:string){const ref={...reference},{ctx,provider}=await this.admitted(context,'recordings',false,ref);return provider.recordings(ctx,ref);}
}
