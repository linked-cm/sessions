import {createHash} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import type {ExpressionNode} from '@_linked/core/expressions/ExpressionNode';
import type {RuntimeContext} from '@linked.cm/notifications';
import type {ModelBinding} from '@linked.cm/notifications/backend/models';
import {assertRuntimeScope, scopedRecordId, scopeFields} from '@linked.cm/notifications/models';
import {admitSessionMainContext, type AuthorizedMainContext, type SessionChangePublisher} from '../../index.js';
import {SessionModelProvider} from '../models.js';
import {Session,SessionOccurrence} from '../../shapes/models.js';

export interface MainSessionBinding extends ModelBinding {
  scope: ModelBinding['scope'] & {branchId:'main'};
  /** Exact physical main branch resolved by the host, not inferred from its spelling. */
  mainBranchId:string;
  executionBranchId:string;
  /** Host-authenticated identity of the one supervised background processor. */
  automationActorId:string;
  /** Host verifies the backend-only store binding. A literal flag is not proof. */
  verifyPrivateAccess(context:AuthorizedMainContext):Promise<void>;
}
type MainAdmission = (context:AuthorizedMainContext, operation:'read'|'write') => Promise<void>;
const hostAdmissions = new WeakMap<MainSessionBinding,MainAdmission>();

/** Used only by the owned execution boundary, whose admission checks both host permissions. */
export function registerHostAdmission(binding:MainSessionBinding, check:MainAdmission):void {
  hostAdmissions.set(binding,check);
}

type Equality<T>={equals(value:T):ExpressionNode};
export type MainScopeQuery={organizationId:Equality<string>;applicationId:Equality<string>;environmentId:Equality<string>;branchId:Equality<string>};
export function mainScope(query:MainScopeQuery, context:AuthorizedMainContext):ExpressionNode {
  const scope=scopeFields(context);
  return query.organizationId.equals(scope.organizationId).and(query.applicationId.equals(scope.applicationId))
    .and(query.environmentId.equals(scope.environmentId)).and(query.branchId.equals(scope.branchId));
}
export const digest=(value:string):string=>createHash('sha256').update(value).digest('hex');
export function identifier(value:unknown):string {
  if(typeof value!=='string'||!value.trim())throw new TypeError('A nonempty session identifier is required');
  return value;
}
export class SessionMainAccessError extends Error {
  readonly code='access-denied';readonly messageKey='sessions.access.denied';
  constructor(){super('Session main access denied');this.name='SessionMainAccessError';}
}

export type SessionSchedulePath=readonly string[];

/** Scheduler resources are scoped by application, connection, series, then occurrence. */
export function sessionSchedulePath(context:AuthorizedMainContext,connectionId?:string,sessionId?:string,occurrenceId?:string):SessionSchedulePath{
  if(context.branchId!=='main')throw new TypeError('Main schedule context required');
  const scope=scopeFields(context),path=[scope.organizationId,scope.applicationId,scope.environmentId,'main'];
  if(occurrenceId!==undefined&&sessionId===undefined||sessionId!==undefined&&connectionId===undefined)throw new TypeError('Schedule ancestry required');
  if(connectionId!==undefined)path.push(identifier(connectionId));
  if(sessionId!==undefined)path.push(identifier(sessionId));
  if(occurrenceId!==undefined)path.push(identifier(occurrenceId));
  return Object.freeze(path);
}

type ScheduleAccess='exclusive'|'read'|'observation'|'delivery'|'serial-delivery';
type ScheduleTicket={paths:readonly SessionSchedulePath[];access:ScheduleAccess;start:()=>void};
function covers(parent:SessionSchedulePath,path:SessionSchedulePath):boolean{
  return parent.length<=path.length&&parent.every((part,index)=>part===path[index]);
}
function conflicts(left:ScheduleTicket,right:ScheduleTicket):boolean{
  const exclusive=left.access==='exclusive'||right.access==='exclusive';
  const serialized=left.access!=='read'&&right.access!=='read'&&
    ([left.access,right.access].some(access=>access==='serial-delivery'||access==='observation'));
  return (exclusive||serialized)&&left.paths.some(a=>right.paths.some(b=>covers(a,b)||covers(b,a)));
}

/** Shared by one app runtime. Scoped reservations are in process and non-reentrant. */
export class SessionProcessCoordinator {
  private readonly running=new Map<string,Promise<unknown>>();
  private readonly activeSchedule=new Set<ScheduleTicket>();
  private readonly currentSchedule=new AsyncLocalStorage<ScheduleTicket>();
  private waitingSchedule:ScheduleTicket[]=[];

  async run<T>(key:string,operation:()=>Promise<T>):Promise<T>{
    identifier(key);
    const previous=this.running.get(key)??Promise.resolve();
    const result=previous.then(operation,operation);
    const settled=result.then(()=>undefined,()=>undefined);
    this.running.set(key,settled);
    try{return await result;}finally{if(this.running.get(key)===settled)this.running.delete(key);}
  }

  private drainSchedule():void{
    const blocked:ScheduleTicket[]=[];
    for(const ticket of this.waitingSchedule){
      if(blocked.some(earlier=>conflicts(earlier,ticket))||[...this.activeSchedule].some(active=>conflicts(active,ticket))){
        blocked.push(ticket);
      }else{
        this.activeSchedule.add(ticket);
        ticket.start();
      }
    }
    this.waitingSchedule=blocked;
  }

  private schedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>,wait:true,access?:ScheduleAccess):Promise<T>;
  private schedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>,wait:false,access?:ScheduleAccess):Promise<T|undefined>;
  private schedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>,wait:boolean,access:ScheduleAccess='exclusive'):Promise<T|undefined>{
    if(!paths.length)throw new TypeError('A schedule reservation requires a resource');
    const captured=paths.map(path=>{
      if(path.length<4||path.length>7||path[3]!=='main')throw new TypeError('Invalid schedule path');
      return Array.from(path,identifier);
    });
    let start!:()=>void;
    const ready=new Promise<void>(resolve=>{start=resolve;});
    const ticket:ScheduleTicket={paths:captured,access,start};
    if(!wait&&[...this.activeSchedule,...this.waitingSchedule].some(other=>conflicts(other,ticket)))return Promise.resolve(undefined);
    // Register the continuation at submission so queued work retains its caller's authorization frame.
    const result=ready.then(()=>this.currentSchedule.run(ticket,operation)).finally(()=>{
      this.activeSchedule.delete(ticket);
      this.drainSchedule();
    });
    this.waitingSchedule.push(ticket);
    this.drainSchedule();
    return result;
  }

  async runSchedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>):Promise<T>{
    return this.schedule(paths,operation,true);
  }

  /** A guarded handoff can reread within its existing reservation. A read cannot widen it. */
  async readSchedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>,shared=false):Promise<T>{
    const ticket=this.currentSchedule.getStore();
    if(ticket&&this.activeSchedule.has(ticket)){
      if(!paths.length||!paths.every(path=>ticket.paths.some(parent=>covers(parent,path))))throw new TypeError('Read outside schedule reservation');
      return operation();
    }
    return this.schedule(paths,operation,true,shared?'read':'exclusive');
  }

  /** Planning can skip a busy resource and pick it up on the next supervised poll. */
  async trySchedule<T>(paths:readonly SessionSchedulePath[],operation:()=>Promise<T>):Promise<T|undefined>{
    return this.schedule(paths,operation,false);
  }

  /** Registry readers do not access the separate reminder schedule observation row. */
  async tryScheduleObservation<T>(path:SessionSchedulePath,operation:()=>Promise<T>):Promise<T|undefined>{
    if(path.length!==7)throw new TypeError('A schedule observation requires an occurrence reservation');
    return this.schedule([path],operation,false,'observation');
  }

  /** A queued writer fences new handoffs while already reserved deliveries settle. */
  async tryDelivery<T>(path:SessionSchedulePath,operation:()=>Promise<T>,parallel=true):Promise<T|undefined>{
    if(path.length!==7)throw new TypeError('A shared handoff requires an occurrence reservation');
    return this.schedule([path],operation,false,parallel?'delivery':'serial-delivery');
  }
}

/** Every entry reauthorizes a copied main context before private data/provider I/O. */
export class MainSessionStore extends SessionModelProvider {
  declare readonly binding:MainSessionBinding;
  readonly #hostAdmission: MainAdmission | undefined;
  constructor(binding:MainSessionBinding) {
    if(binding.scope.branchId!=='main'||!binding.mainBranchId?.trim()||!binding.automationActorId?.trim()||
      binding.executionBranchId!==binding.mainBranchId||
      typeof binding.authorize!=='function'||typeof binding.verifyPrivateAccess!=='function') {
      throw new TypeError('An authorized private main binding is required');
    }
    super(binding);
    this.#hostAdmission = hostAdmissions.get(binding);
  }
  async admit(value:RuntimeContext,operation:'read'|'write'):Promise<AuthorizedMainContext> {
    const admitted=await admitSessionMainContext(value,{authorize:async context=>{
      assertRuntimeScope(context,this.binding.scope);
      if (this.#hostAdmission) {
        await this.#hostAdmission(context,operation);
      } else {
        await this.binding.authorize(context,operation);
        await this.binding.verifyPrivateAccess(context);
      }
    }});
    if(!admitted.ok)throw new SessionMainAccessError();
    return admitted.context;
  }
  override async check(context:RuntimeContext,operation:'read'|'write'):Promise<void>{await this.admit(context,operation);}
  private assertScopedRecord(ctx:AuthorizedMainContext,id:string,row:{id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string}):void{
    if(row.id!==id||row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||
      row.environmentId!==ctx.environmentId||row.branchId!==ctx.branchId)throw new SessionMainAccessError();
  }
  async sessionSchedulePath(ctx:AuthorizedMainContext,sessionId:string):Promise<SessionSchedulePath|undefined>{
    await this.check(ctx,'read');
    return this.readSessionSchedulePath(ctx,sessionId);
  }
  private async readSessionSchedulePath(ctx:AuthorizedMainContext,sessionId:string):Promise<SessionSchedulePath|undefined>{
    const id=identifier(sessionId);
    const session=await Session.select(p=>[p.organizationId,p.applicationId,p.environmentId,p.branchId,p.connection])
      .where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!session)return undefined;
    this.assertScopedRecord(ctx,id,session);
    return session.connection?.id?sessionSchedulePath(ctx,session.connection.id,id):undefined;
  }
  async occurrenceSchedulePath(ctx:AuthorizedMainContext,occurrenceId:string):Promise<SessionSchedulePath|undefined>{
    await this.check(ctx,'read');
    const id=identifier(occurrenceId);
    const occurrence=await SessionOccurrence.select(p=>[p.organizationId,p.applicationId,p.environmentId,p.branchId,p.session])
      .where(p=>p.equals({id}).and(mainScope(p,ctx))).one().exec(this.binding.dataset);
    if(!occurrence)return undefined;
    this.assertScopedRecord(ctx,id,occurrence);
    const series=occurrence.session?.id?await this.readSessionSchedulePath(ctx,occurrence.session.id):undefined;
    return series?[...series,id]:undefined;
  }
  override async occurrences(value:RuntimeContext){const ctx=await this.admit(value,'read');return super.occurrences(ctx);}
  override async connection(value:RuntimeContext,id:string){const ctx=await this.admit(value,'read');return super.connection(ctx,id);}
  override async policies(value:RuntimeContext){const ctx=await this.admit(value,'read');return super.policies(ctx);}
  override async instances(value:RuntimeContext,id:string){const ctx=await this.admit(value,'read');return super.instances(ctx,id);}
  override async attendance(value:RuntimeContext,id:string){const ctx=await this.admit(value,'read');return super.attendance(ctx,id);}
  id(context:AuthorizedMainContext,kind:string,key:string):string {
    return scopedRecordId(this.binding.dataRoot,context,kind,digest(key));
  }
  seriesReminderPolicyId(context:AuthorizedMainContext,sessionId:string):string {
    return this.id(context,'series-reminder-policy',identifier(sessionId));
  }
  /** Construction validation supplements host/record authorization; it is not identity proof. */
  generatedId(context:AuthorizedMainContext,kind:string,id:string):boolean {
    const prefix=this.id(context,kind,'probe').slice(0,-64);
    return id.startsWith(prefix)&&/^[a-f0-9]{64}$/.test(id.slice(prefix.length));
  }
  key(context:AuthorizedMainContext,kind:string,key:string):string {
    return JSON.stringify([context.organizationId,context.applicationId,context.environmentId,'main',kind,key]);
  }
  async changed(context:AuthorizedMainContext,publisher:SessionChangePublisher,id:string,revision?:string):Promise<void>{
    try{await publisher.publish(context,{type:'session-updated',id,...(revision?{revision}:{})});}
    catch{/* A committed domain write remains committed; focus/reconnect reads recover missed hints. */}
  }
}
