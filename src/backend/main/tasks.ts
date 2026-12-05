import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {SessionChangePublisher} from '../../contracts/events.js';
import {MainSessionStore,identifier,type MainSessionBinding} from './context.js';
import type {MainSessionSyncService} from './sync.js';
import type {MainZoomCommandService} from './commands.js';
import {zoomConnectionUnlinked,type MainGraphZoomGrantStore} from './grants.js';
import {verifyZoomWebhook,type ZoomWebhookBinding,type ZoomWebhookResult} from '../providers/zoom/ZoomWebhookVerification.js';

interface WebhookInput {connectionId:string;accountId:string;providerSessionId?:string;deauthorize:boolean;deauthorizedAt?:number}
function deauthorizationInstant(value:number|undefined):Date|undefined{
  if(typeof value!=='number'||!Number.isSafeInteger(value))return undefined;
  const instant=new Date(value);
  return Number.isFinite(instant.getTime())?instant:undefined;
}
interface PendingEvent {context:AuthorizedMainContext;connectionId:string;providerSessionId:string}
export interface MainZoomTaskOptions {
  binding:MainSessionBinding;context:AuthorizedMainContext;enabled?:true;
  publisher:SessionChangePublisher;
  /** Host admits detached accepted work as automation, never as an ended HTTP caller. */
  runAutomation?<T>(work:()=>Promise<T>):Promise<T>;
  sync:Pick<MainSessionSyncService,'reconcile'|'audit'>;commands:Pick<MainZoomCommandService,'repair'>;
  grants:Pick<MainGraphZoomGrantStore,'disconnect'|'connection'>;auditLoopMs:number;onError?:(error:unknown)=>void;
  registryAudit?:()=>Promise<void>;
  registryRefresh?:(sessionId:string)=>Promise<void>;
}
/** One explicitly activated process, with a plain coalescing in-memory work list. */
export class MainZoomBackendTasks {
  private readonly store:MainSessionStore;
  private readonly pending=new Map<string,PendingEvent>();
  private running:Promise<void>|undefined;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private active=false;
  private disposed=false;
  private starting:Promise<void>|undefined;
  private auditRequested=false;
  private auditing=false;
  readonly context:AuthorizedMainContext;
  constructor(readonly options:MainZoomTaskOptions){
    if(!Number.isSafeInteger(options.auditLoopMs)||options.auditLoopMs<=0||options.auditLoopMs>2147483647)throw new TypeError('Explicit supported timer interval required');
    this.options=Object.freeze({...options});
    this.context=Object.freeze({...options.context});this.store=new MainSessionStore(options.binding);
  }
  get enabled(){return this.options.enabled===true;}
  get started(){return this.active;}
  async start():Promise<void>{
    if(!this.enabled||this.active||this.disposed)return;
    if(this.starting)return this.starting;
    const starting=Promise.resolve().then(async()=>{await this.store.admit(this.context,'write');if(this.disposed||this.active)return;
      this.active=true;this.schedule(0);});
    this.starting=starting;try{await starting;}finally{if(this.starting===starting)this.starting=undefined;}
  }
  private schedule(delay:number):void{
    if(!this.active||this.timer!==undefined)return;
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      void this.reconcileNow().catch(error=>{this.report(error);this.schedule(this.options.auditLoopMs);});
    },delay);
    this.timer.unref?.();
  }
  async enqueue(context:AuthorizedMainContext,input:WebhookInput):Promise<boolean>{
    const event=structuredClone(input);
    const ctx=await this.store.admit(context,'write');
    if(ctx.actorId!==this.context.actorId||ctx.organizationId!==this.context.organizationId||ctx.applicationId!==this.context.applicationId||
      ctx.environmentId!==this.context.environmentId||!this.active)return false;
    const connectionId=identifier(event.connectionId);
    const connection=await this.options.grants.connection(ctx,connectionId);
    if(!this.active||!connection)return false;
    // An explicit blank id is never a write. It only acknowledges an already scrubbed uninstall.
    if(event.accountId==='')return event.deauthorize===true&&zoomConnectionUnlinked(connection);
    const accountId=identifier(event.accountId);
    const providerSessionId=event.deauthorize?null:identifier(event.providerSessionId);
    if(event.deauthorize&&zoomConnectionUnlinked(connection))return true;
    if(connection.providerAccountId!==accountId)return false;
    if(providerSessionId===null){
      // The webhook response must mean this safety change survived the request.
      // Trusted direct fixtures omit the signed instant and keep the three-argument call.
      const deauthorizedAt=deauthorizationInstant(event.deauthorizedAt);
      if(deauthorizedAt)await this.options.grants.disconnect(ctx,connectionId,accountId,deauthorizedAt);
      else await this.options.grants.disconnect(ctx,connectionId,accountId);
      // The UI hint is advisory and cannot delay Zoom's acknowledgement.
      void this.store.changed(ctx,this.options.publisher,connectionId);
      return true;
    }
    if(connection.health==='disconnected')return false;
    this.pending.set(JSON.stringify([connectionId,providerSessionId]),{context:ctx,connectionId,providerSessionId});
    void this.reconcileNow('webhook').catch(error=>this.report(error));return true;
  }
  async reconcileNow(trigger:'audit'|'webhook'='audit'):Promise<void>{
    if(!this.active)return;
    if(trigger==='audit'&&!this.auditing)this.auditRequested=true;
    if(this.running)return this.running;
    const run=Promise.resolve().then(async()=>{
      try{
        // New work can arrive after drain returns but before the host runner settles.
        while(this.active&&(this.pending.size||this.auditRequested)){
          if(this.options.runAutomation)await this.options.runAutomation(()=>this.drain());
          else await this.drain();
        }
      }finally{if(this.running===run)this.running=undefined;}
    });
    this.running=run;
    return run;
  }
  private report(error:unknown):void{try{this.options.onError?.(error);}catch{/* observer errors do not stop reconciliation */}}
  private async drain():Promise<void>{
    while(this.active&&(this.pending.size||this.auditRequested)){
      // Audit after this batch even if more webhook hints arrive while it runs.
      for(const key of [...this.pending.keys()]){
        if(!this.active)return;
        const event=this.pending.get(key);if(!event)continue;
        this.pending.delete(key);
        try{
          await this.store.admit(event.context,'write');
          if(!this.active)return;
          const result=await this.options.sync.reconcile(event.context,{connectionId:event.connectionId,providerSessionId:event.providerSessionId});
          if(this.active&&result.state==='synced')await this.options.registryRefresh?.(result.sessionId);
        }catch(error){this.report(error);}
      }
      if(this.active&&this.auditRequested){
        this.auditRequested=false;this.auditing=true;
        try{
          await this.options.commands.repair(this.context);
          if(this.active)await this.options.sync.audit(this.context);
          if(this.active)await this.options.registryAudit?.();
        }catch(error){this.report(error);}finally{
          this.auditing=false;
          this.schedule(this.options.auditLoopMs);
        }
      }
    }
  }
  async stop():Promise<void>{
    this.active=false;this.disposed=true;this.pending.clear();this.auditRequested=false;
    if(this.timer!==undefined)clearTimeout(this.timer);this.timer=undefined;
    await this.running;
  }
}
/** Authentication is pure and first; accepted events use the package's active backend process. */
export class MainZoomWebhook {
  constructor(readonly tasks:MainZoomBackendTasks,readonly now:()=>Date=()=>new Date(),readonly maxClockSkewSeconds=300){
    if(!Number.isFinite(maxClockSkewSeconds)||maxClockSkewSeconds<=0)throw new TypeError('Webhook clock skew policy required');
  }
  async receive(binding:ZoomWebhookBinding&{context:AuthorizedMainContext},raw:string,headers:Readonly<Record<string,string|undefined>>):Promise<ZoomWebhookResult>{
    const verified=verifyZoomWebhook(binding,raw,headers,this.now,this.maxClockSkewSeconds);
    if('status'in verified)return verified;
    try{const deauthorize=verified.eventKind==='app_deauthorized';
      return await this.tasks.enqueue(binding.context,{connectionId:binding.connectionId,accountId:binding.accountId,
      deauthorize,...(verified.providerSessionId?{providerSessionId:verified.providerSessionId}:{}),
      ...(deauthorize?{deauthorizedAt:verified.eventTimestamp}:{})})?{status:204}:{status:503};}
    catch{return {status:503};}
  }
}
