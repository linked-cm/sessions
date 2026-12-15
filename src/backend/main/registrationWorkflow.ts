import {randomUUID} from 'node:crypto';
import {RegistrationMutationRefused,withRegistrationMutationBoundary} from '../registration/MutationBoundary.js';
import type {RuntimeContext} from '@linked.cm/notifications';
import type {GeneratedAddressService,IdentityRoute,IdentityChangePreview,ResolvedRegistrationIdentity} from '../../contracts/identity.js';
import type {ProviderRegistration,SessionProvider} from '../../contracts/provider.js';
import type {SessionCommands,SessionRef,RegistrationResult,JoinResult} from '../../contracts/sessions.js';
import type {RegistrationAccount,RegistrationAudience,RegistrationClaimVerifier,RegistrationOperation,RegistrationPolicy,RegistrationPreviewRecord,RegistrationPrivateCodec,RegistrationTarget,PreviewPrivateData} from '../registration/types.js';
import type {RegistrationAccountAdapter} from '../../contracts/identity.js';
import type {WorkflowRegistrationRecord as RegistrationRecord,WorkflowRegistrationRepository as RegistrationRepository} from './registrationTypes.js';
import {RegistrationIdentityResolver} from '../registration/IdentityResolver.js';
import {RegistrationError,authorizedJoinUrl,canonicalMeeting,conflict,coverageIncludes,coverageOverlaps,denied,digest,equalSet,normalizeEmail,operation} from '../registration/values.js';

export type RegistrationCommands=Pick<SessionCommands,'register'|'previewIdentityChange'|'confirmIdentityChange'|'cancelRegistration'|'resolveJoin'>;
export interface RegistrationWorkflowOptions<Context extends RuntimeContext> {
  repository:RegistrationRepository<Context>;provider:SessionProvider<unknown,Context>;accounts:RegistrationAccountAdapter<Context>;
  generatedAddresses:GeneratedAddressService<Context>;codec:RegistrationPrivateCodec;audience:RegistrationAudience;
  previewMs:number;now?:()=>Date;
  admit(ctx:Context,operation:'read'|'write'):Promise<Context>;
  run:RegistrationRunPort<Context>;
  /** Only an adapter with definite no-write evidence may return definitive. Default is uncertain. */
  failureDisposition?:(error:unknown)=>'definitive'|'uncertain';
  claimVerifier?:RegistrationClaimVerifier;
  /** Trusted provider/operator evidence; list absence alone is not evidence a POST never happened. */
  notAppliedEvidence?:(ctx:Context,input:{operationId:string;kind:'register'|'cancel';ref:RegistrationTarget['ref']} )=>Promise<string|null>;
}
export interface RegistrationRunPort<Context extends RuntimeContext> {
  run<T>(ctx:Context,account:RegistrationAccount,target:RegistrationTarget,operation:()=>Promise<T>):Promise<T>;
  readJoin?<T>(ctx:Context,account:RegistrationAccount,target:RegistrationTarget,operation:()=>Promise<T>):Promise<T>;
  checkpoint(ctx:Context):Promise<void>;
}
interface Request<Context extends RuntimeContext> {ctx:Context;account:RegistrationAccount;target:RegistrationTarget;policy:RegistrationPolicy;confirmation?:{committed:boolean;assertCurrent():Promise<void>}}
type RegisterInput=Parameters<SessionCommands['register']>[1];
const stableStates=['pending','approved','rejected','cancelled','waitlisted'] as const;
const pendingCreate=new Set(['registering','uncertain-register','replacement-registering']);
const pendingCancel=new Set(['cancelling','replacement-cancelling','uncertain-cancel']);
const preparedCreate=new Set(['prepared-register','prepared-replacement-register']);
const terminalFailure=new Set(['registration-failed','replacement-failed']);
const cancellationError=()=>conflict('providerRejectedCancellation');

/**
 * Provider-neutral registration workflow. Constructed from trusted host bindings;
 * import/construction never starts a worker, edits an account or sends anything.
 */
export class RegistrationWorkflow<Context extends RuntimeContext> {
  readonly now:()=>Date;
  readonly identity:RegistrationIdentityResolver;
  constructor(readonly options:RegistrationWorkflowOptions<Context>){
    if(!Number.isFinite(options.previewMs)||options.previewMs<=0)throw new TypeError('Explicit positive registration preview duration required');
    this.now=options.now??(()=>new Date());this.identity=new RegistrationIdentityResolver(options.generatedAddresses);
  }
  commands(ctx:Context):RegistrationCommands {
    const trusted=Object.freeze({...ctx});
    return {register:(ref,input)=>this.register(trusted,ref,input),
      previewIdentityChange:(id,input)=>this.previewIdentityChange(trusted,id,input),
      confirmIdentityChange:(id,key)=>this.confirmIdentityChange(trusted,id,key),
      cancelRegistration:id=>this.cancelRegistration(trusted,id),resolveJoin:ref=>this.resolveJoin(trusted,ref)};
  }
  private async account(ctx:Context):Promise<RegistrationAccount>{
    const value=await this.options.accounts.current(ctx);
    const {accountId,personId,displayName,storedEmail}=value??{};
    if(typeof accountId!=='string'||!accountId.trim()||typeof personId!=='string'||!personId.trim()||typeof displayName!=='string'||!displayName.trim()||
      (storedEmail!==undefined&&typeof storedEmail!=='string'))throw denied();
    return {accountId,personId,displayName,...(storedEmail!==undefined?{storedEmail}:{})};
  }

  private own(row:RegistrationRecord,account:RegistrationAccount){if(row.personId!==account.personId||row.accountId!==account.accountId)throw denied();}
  private op(row:RegistrationRecord):RegistrationOperation {
    const value=operation(this.options.codec.open(row.encryptedOperation,row.id+'|operation|'+row.operationId));
    if(value.identity.personId!==row.personId||value.identity.accountId!==row.accountId)throw conflict('invalidCheckpoint');
    return value;
  }
  private identityOf(row:RegistrationRecord):ResolvedRegistrationIdentity {
    const value=this.options.codec.open<ResolvedRegistrationIdentity>(row.privateIdentityReference,row.id+'|identity');
    if(value.personId!==row.personId||value.accountId!==row.accountId||value.source!==row.identityRoute)throw conflict('invalidCheckpoint');
    return {...value,providerEmail:normalizeEmail(value.providerEmail)};
  }
  private async held<T>(ctx:Context,account:RegistrationAccount,target:RegistrationTarget,fn:(request:Request<Context>)=>Promise<T>):Promise<T>{
    return this.options.run.run(ctx,account,target,async()=>{
      const policy=await this.options.repository.policy(ctx,target);
      return fn({ctx,account,target,policy});
    });
  }
  /** Refresh graph facts after any awaited audience/provider preflight, before a new POST. */
  private async currentRegistrationTarget(request:Request<Context>,op:RegistrationOperation):Promise<void>{
    const {ctx,account,target}=request;
    const currentAccount=await this.account(ctx);
    if(currentAccount.accountId!==account.accountId||currentAccount.personId!==account.personId)throw denied();
    const ref={applicationId:ctx.applicationId,occurrenceId:target.occurrenceId};
    const same=(value:RegistrationTarget)=>value.sessionId===target.sessionId&&value.occurrenceId===target.occurrenceId&&
      value.scope===target.scope&&JSON.stringify(value.ref)===JSON.stringify(target.ref)&&
      equalSet(value.coveredOccurrenceIds,target.coveredOccurrenceIds)&&equalSet(value.coverageKeys,target.coverageKeys)&&
      value.startsAt===target.startsAt&&value.endsAt===target.endsAt&&value.state===target.state&&
      JSON.stringify(value.ref)===JSON.stringify(op.ref)&&equalSet(value.coverageKeys,op.coverageKeys);
    const current=await this.options.repository.target(ctx,ref,target.scope);
    if(['cancelled','ended'].includes(current.state))throw conflict('sessionUnavailable');
    if(!same(current))throw conflict('registrationTargetChanged');
    const policy=await this.options.repository.policy(ctx,current);
    if(policy.revision!==request.policy.revision||!policy.allowedRoutes.includes(op.identity.source))throw conflict('identityRoutePolicyChanged');
    await this.options.audience.authorize(ctx,{account,target:current,policy,action:'register'});
    // Authorization is asynchronous: never reuse the target/policy captured before it.
    const latestAccount=await this.account(ctx);
    if(latestAccount.accountId!==account.accountId||latestAccount.personId!==account.personId)throw denied();
    await request.confirmation?.assertCurrent();
    const latestPolicy=await this.options.repository.policy(ctx,current);
    const latest=await this.options.repository.target(ctx,ref,target.scope);
    if(['cancelled','ended'].includes(latest.state))throw conflict('sessionUnavailable');
    if(!same(latest))throw conflict('registrationTargetChanged');
    if(latestPolicy.revision!==policy.revision)throw conflict('identityRoutePolicyChanged');
  }
  private async cancellationBoundary(request:Request<Context>,op:RegistrationOperation):Promise<void>{
    if(op.kind==='replace'){await this.currentRegistrationTarget(request,op);return;}
    await this.options.admit(request.ctx,'write');
    const account=await this.account(request.ctx);
    if(account.accountId!==request.account.accountId||account.personId!==request.account.personId)throw denied();
    const target=await this.options.repository.target(request.ctx,{applicationId:request.ctx.applicationId,occurrenceId:request.target.occurrenceId},request.target.scope);
    if(JSON.stringify(target.ref)!==JSON.stringify(op.ref)||!equalSet(target.coverageKeys,op.coverageKeys))throw conflict('registrationTargetChanged');
  }
  private async touch(request:Request<Context>):Promise<void>{await this.options.run.checkpoint(request.ctx);}
  private async changed(request:Request<Context>,row:RegistrationRecord,patch:Partial<RegistrationRecord>,next?:RegistrationOperation):Promise<RegistrationRecord>{
    const value={...row,...patch,revision:randomUUID()};
    if(next)value.encryptedOperation=this.options.codec.seal(next,value.id+'|operation|'+value.operationId);
    return this.options.repository.save(request.ctx,row,value);
  }
  private result(row:RegistrationRecord):RegistrationResult{
    if(row.operationState==='binding-conflict')return {state:'repair-required',registrationId:row.id,operationId:row.operationId,code:'provider_binding_conflict'};
    if(row.operationState==='replacement-failed')return {state:'repair-required',registrationId:row.id,operationId:row.operationId,code:'replacement_failed'};
    if(row.operationState==='registration-failed')throw conflict('providerRejectedRegistration');
    if(pendingCreate.has(row.operationState)||pendingCancel.has(row.operationState))return {state:'uncertain',operationId:row.operationId};
    if(row.operationState==='prepared-import')return {state:'uncertain',operationId:row.operationId};
    if(preparedCreate.has(row.operationState))return row.operationState==='prepared-register'?{state:'uncertain',operationId:row.operationId}:
      {state:'replacement-pending',registrationId:row.id,operationId:row.operationId};
    if(!stableStates.includes(row.state as typeof stableStates[number]))throw conflict('invalidStoredRegistration');
    return {state:row.state as typeof stableStates[number],registrationId:row.id};
  }
  private matches(target:RegistrationTarget,row:RegistrationRecord):boolean{
    const op=this.op(row);
    return op.ref.connectionId===target.ref.connectionId&&op.ref.providerSessionId===target.ref.providerSessionId&&coverageOverlaps(op.coverageKeys,target.coverageKeys);
  }
  private effective(row:RegistrationRecord):boolean{
    return row.operationState!=='registration-failed'&&(row.state!=='cancelled'||pendingCreate.has(row.operationState)||
      pendingCancel.has(row.operationState)||preparedCreate.has(row.operationState)||['replacement-failed','binding-conflict'].includes(row.operationState));
  }
  private async noOtherCoverage(request:Request<Context>,row:RegistrationRecord):Promise<void>{
    const rows=await this.options.repository.list(request.ctx,request.target,row.personId);
    if(rows.some(other=>other.id!==row.id&&this.effective(other)&&this.matches(request.target,other)))throw conflict('overlappingRegistrationsRequireReview');
  }
  private async providerRows(request:Request<Context>,ref:RegistrationTarget['ref']):Promise<ProviderRegistration[]>{
    const result=new Map<string,ProviderRegistration>(),seen=new Set<string>();let cursor:string|undefined;
    do{
      await this.touch(request);
      const page=await this.options.provider.listRegistrants(request.ctx,ref,cursor);
      if(!page||!Array.isArray(page.items))throw conflict('invalidProviderPage');
      if(page.nextCursor!==undefined&&typeof page.nextCursor!=='string')throw conflict('invalidProviderPage');
      for(const value of page.items){
        if(value.ref.connectionId!==ref.connectionId||value.ref.providerSessionId!==ref.providerSessionId||
          (ref.providerOccurrenceId&&value.ref.providerOccurrenceId!==ref.providerOccurrenceId))throw conflict('invalidProviderRegistration');
        const id=value.ref.providerRegistrantId,previous=result.get(id);
        if(!id||(previous&&normalizeEmail(previous.email)!==normalizeEmail(value.email)))throw conflict('invalidProviderRegistration');
        result.set(id,value);
      }
      cursor=page.nextCursor;
      if(cursor){if(seen.has(cursor))throw conflict('providerCursorLoop');seen.add(cursor);}
    }while(cursor);
    return [...result.values()];
  }
  private async confirmed(request:Request<Context>,row:RegistrationRecord,op:RegistrationOperation,value:ProviderRegistration):Promise<RegistrationRecord>{
    if(value.ref.connectionId!==op.ref.connectionId||value.ref.providerSessionId!==op.ref.providerSessionId||
      (op.ref.providerOccurrenceId&&value.ref.providerOccurrenceId!==op.ref.providerOccurrenceId)||
      normalizeEmail(value.email)!==op.identity.providerEmail||!value.ref.providerRegistrantId||
      !stableStates.includes(value.state))throw conflict('invalidProviderRegistration');
    if(!await this.options.repository.bindProvider(request.ctx,request.target,row,value.ref.providerRegistrantId)){
      return this.changed(request,row,{operationState:'binding-conflict'},{...op,phase:'binding-conflict'});
    }
    const join=value.joinUrl?authorizedJoinUrl(value.joinUrl):'';
    return this.changed(request,row,{state:value.state,operationState:'ready',providerRegistrantId:value.ref.providerRegistrantId,
      identityRoute:op.identity.source,privateIdentityReference:this.options.codec.seal(op.identity,row.id+'|identity'),
      privateJoinReference:join?this.options.codec.seal(join,row.id+'|join'):''
    },{...op,phase:'confirmed'});
  }
  private async dispatchCreate(request:Request<Context>,row:RegistrationRecord):Promise<RegistrationRecord>{
    let op=this.op(row);
    if(!preparedCreate.has(row.operationState))throw conflict('unsafeRegistrationRetry');
    if(!request.policy.allowedRoutes.includes(op.identity.source)){
      if(op.kind==='replace')return this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'replacement-failed'},{...op,phase:'definitive-failure',failureCode:'identity-route-policy-changed'});
      throw conflict('identityRoutePolicyChanged');
    }
    await this.noOtherCoverage(request,row);
    // Preserve immutable imported IDs and never attach a pre-existing provider record merely by email.
    const before=await this.providerRows(request,op.ref);
    if(before.some(value=>normalizeEmail(value.email)===op.identity.providerEmail&&value.state!=='cancelled')){
      return this.changed(request,row,{operationState:op.kind==='replace'?'replacement-failed':'registration-failed'},
        {...op,phase:'definitive-failure',failureCode:'provider-registration-already-exists'});
    }
    try{await this.currentRegistrationTarget(request,op);}
    catch(error){if(op.kind==='replace')return this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'replacement-failed'},
      {...op,phase:'definitive-failure',failureCode:'registration-preflight-refused'});throw error;}
    op={...op,beforeProviderIds:before.map(value=>value.ref.providerRegistrantId),phase:'dispatching'};
    row=await this.changed(request,row,{operationState:op.kind==='replace'?'replacement-registering':'registering'},op);
    await this.touch(request);
    try{await this.currentRegistrationTarget(request,op);}
    catch(error){
      // Only this POST is known not to have occurred. A previous replacement DELETE stays committed.
      if(op.kind==='replace')return this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'replacement-failed'},
        {...op,phase:'definitive-failure',failureCode:'registration-preflight-refused'});
      await this.changed(request,row,{operationState:'prepared-register'},{...op,phase:'prepared'});throw error;
    }
    let result;
    try{
      result=await withRegistrationMutationBoundary(request.ctx,op.ref.connectionId,()=>this.currentRegistrationTarget(request,op),()=>
        this.options.provider.register(request.ctx,{ref:op.ref,personId:row.personId,email:op.identity.providerEmail,
          displayName:request.account.displayName,scope:op.ref.providerOccurrenceId?op.scope:'series',idempotencyKey:op.idempotencyKey}));
    }catch(error){
      if(error instanceof RegistrationMutationRefused){
        if(op.kind==='replace')return this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'replacement-failed'},
          {...op,phase:'definitive-failure',failureCode:'registration-preflight-refused'});
        await this.changed(request,row,{operationState:'prepared-register'},{...op,phase:'prepared'});throw error.refusal;
      }
      const definitive=this.options.failureDisposition?.(error)==='definitive';
      return this.changed(request,row,{operationState:definitive?(op.kind==='replace'?'replacement-failed':'registration-failed'):'uncertain-register'},
        {...op,phase:definitive?'definitive-failure':'uncertain',failureCode:definitive?'provider-rejected':'unknown-provider-outcome'});
    }
    if(result.state==='uncertain')return this.changed(request,row,{operationState:'uncertain-register'},{...op,phase:'uncertain',providerOperationId:result.operationId});
    return this.confirmed(request,row,op,result.value);
  }
  private async afterCancelled(request:Request<Context>,row:RegistrationRecord,op:RegistrationOperation):Promise<RegistrationRecord>{
    if(op.kind==='replace'){
      row=await this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'prepared-replacement-register'},{...op,phase:'cancel-confirmed'});
      return this.dispatchCreate(request,row);
    }
    return this.changed(request,row,{state:'cancelled',privateJoinReference:'',operationState:'ready'},{...op,phase:'cancel-confirmed'});
  }
  private async dispatchCancel(request:Request<Context>,row:RegistrationRecord,op:RegistrationOperation,original:RegistrationRecord=row):Promise<RegistrationRecord>{
    const previous=op.previous;
    if(!previous?.ref.providerRegistrantId)throw conflict('missingProviderRegistration');
    if(!await this.options.repository.bindProvider(request.ctx,request.target,row,previous.ref.providerRegistrantId)){
      return this.changed(request,row,{operationState:'binding-conflict'},{...op,phase:'binding-conflict'});
    }
    row=await this.changed(request,row,{operationState:op.kind==='replace'?'replacement-cancelling':'cancelling'},{...op,phase:'cancelling'});
    await this.touch(request);
    let result;
    try{result=await withRegistrationMutationBoundary(request.ctx,op.ref.connectionId,()=>this.cancellationBoundary(request,op),()=>this.options.provider.cancelRegistration(request.ctx,previous.ref));}
    catch(error){
      if(error instanceof RegistrationMutationRefused){await this.changed(request,row,original);throw error.refusal;}
      const definitive=this.options.failureDisposition?.(error)==='definitive';
      return this.changed(request,row,{operationState:definitive?'cancel-rejected':'uncertain-cancel'},
        {...op,phase:definitive?'cancel-rejected':'uncertain-cancel',failureCode:definitive?'provider-rejected':'unknown-provider-outcome'});
    }
    if(result.state==='uncertain')return this.changed(request,row,{operationState:'uncertain-cancel'},
      {...op,phase:'uncertain-cancel',providerOperationId:result.operationId});
    if(request.confirmation)request.confirmation.committed=true;
    return this.afterCancelled(request,row,op);
  }
  private async reconcile(request:Request<Context>,row:RegistrationRecord):Promise<RegistrationRecord>{
    if(preparedCreate.has(row.operationState))return this.dispatchCreate(request,row);
    if(row.operationState==='prepared-import'){
      const op=this.op(row);
      if(op.kind!=='import'||!op.claimEvidenceReference)throw conflict('claimProofRequired');
      const found=(await this.providerRows(request,op.ref)).find(value=>value.ref.providerRegistrantId===row.providerRegistrantId);
      if(!found)throw conflict('importedRegistrationUnavailable');
      return this.confirmed(request,row,op,found);
    }
    if(!pendingCreate.has(row.operationState)&&!pendingCancel.has(row.operationState))return row;
    const op=this.op(row),rows=await this.providerRows(request,op.ref);
    if(pendingCancel.has(row.operationState)){
      const old=rows.find(value=>value.ref.providerRegistrantId===op.previous?.ref.providerRegistrantId);
      if(!old||old.state==='cancelled')return this.afterCancelled(request,row,op);
      const evidence=await this.options.notAppliedEvidence?.(request.ctx,{operationId:row.operationId,kind:'cancel',ref:op.ref});
      if(typeof evidence==='string'&&evidence.trim())return this.changed(request,row,{operationState:'cancel-rejected'},
        {...op,phase:'cancel-rejected',failureCode:'verified-not-applied',verificationEvidenceReference:evidence});
      return row;
    }
    const candidates=rows.filter(value=>normalizeEmail(value.email)===op.identity.providerEmail&&
      !op.beforeProviderIds.includes(value.ref.providerRegistrantId)&&value.state!=='cancelled');
    if(candidates.length===1)return this.confirmed(request,row,op,candidates[0]!);
    if(candidates.length>1)return this.changed(request,row,{operationState:'binding-conflict'},{...op,phase:'ambiguous-provider-outcome'});
    const evidence=await this.options.notAppliedEvidence?.(request.ctx,{operationId:row.operationId,kind:'register',ref:op.ref});
    if(typeof evidence==='string'&&evidence.trim())return this.changed(request,row,{operationState:op.kind==='replace'?'replacement-failed':'registration-failed'},
      {...op,phase:'definitive-failure',failureCode:'verified-not-applied',verificationEvidenceReference:evidence});
    return row; // absence alone never licenses another POST
  }
  async register(ctx:Context,ref:SessionRef,input:RegisterInput):Promise<RegistrationResult>{
    ref=structuredClone(ref);input=structuredClone(input);
    ctx=await this.options.admit(ctx,'write');
    if(!input.idempotencyKey?.trim())throw new RegistrationError('invalid-input','sessions.registration.idempotencyKeyRequired');
    if(!['occurrence','series'].includes(input.scope))throw new RegistrationError('invalid-input','sessions.registration.invalidCoverage');
    const account=await this.account(ctx),target=await this.options.repository.target(ctx,ref,input.scope);
    return this.held(ctx,account,target,async request=>{
      await this.options.audience.authorize(ctx,{account,target,policy:request.policy,action:'register'});
      if(['cancelled','ended'].includes(target.state))throw conflict('sessionUnavailable');
      const rows=await this.options.repository.list(ctx,target,account.personId);
      const overlapping=rows.filter(row=>this.effective(row)&&this.matches(target,row));
      if(overlapping.length>1)throw conflict('overlappingRegistrationsRequireReview');
      if(overlapping.length){
        const row=overlapping[0]!,op=this.op(row);
        if(!coverageIncludes(op.coverageKeys,target.coverageKeys))throw conflict('scopeOverlapRequiresConfirmation');
        return this.result(await this.reconcile(request,row));
      }
      const key=JSON.stringify([canonicalMeeting(target),account.personId,target.scope,target.coverageKeys,input.idempotencyKey]);
      const id=this.options.repository.id(ctx,'registration',key);
      const replay=await this.options.repository.read(ctx,id);
      if(replay){this.own(replay,account);return this.result(await this.reconcile(request,replay));}
      const resolution=await this.identity.resolve(ctx,account,request.policy,{
        ...(input.identityRoute?{route:input.identityRoute}:{}),...(input.registrationEmail!==undefined?{suppliedEmail:input.registrationEmail}:{})});
      if(resolution.state!=='resolved')return resolution;
      const operationId=digest(id+'|register|'+input.idempotencyKey);
      const op:RegistrationOperation={version:1,kind:'register',phase:'prepared',ref:target.ref,scope:target.scope,
        coverageKeys:target.coverageKeys,identity:resolution.identity,idempotencyKey:input.idempotencyKey,beforeProviderIds:[]};
      const row:RegistrationRecord={id,sessionId:target.sessionId,occurrenceId:target.occurrenceId,
        accountId:account.accountId,personId:account.personId,identityRoute:resolution.identity.source,
        privateIdentityReference:this.options.codec.seal(resolution.identity,id+'|identity'),
        providerRegistrantId:'',privateJoinReference:'',state:'pending',revision:randomUUID(),coverageScope:target.scope,
        coveredOccurrenceIds:target.coveredOccurrenceIds,operationId,operationState:'prepared-register',
        encryptedOperation:this.options.codec.seal(op,id+'|operation|'+operationId),replacedRegistrationId:''};
      return this.result(await this.dispatchCreate(request,await this.options.repository.create(ctx,row)));
    });
  }
  async previewIdentityChange(ctx:Context,id:string,input:{route:IdentityRoute;suppliedEmail?:string}):Promise<IdentityChangePreview>{
    input=structuredClone(input);
    ctx=await this.options.admit(ctx,'write');
    const account=await this.account(ctx),row=await this.options.repository.read(ctx,id);
    if(!row)throw denied();this.own(row,account);
    if(!['ready','cancel-rejected'].includes(row.operationState)||row.state==='cancelled')throw conflict('registrationInProgress');
    const target=await this.options.repository.target(ctx,{applicationId:ctx.applicationId,occurrenceId:row.occurrenceId},row.coverageScope);
    const policy=await this.options.repository.policy(ctx,target);
    await this.options.audience.authorize(ctx,{account,target,policy,action:'register'});
    const resolved=await this.identity.resolve(ctx,account,policy,{route:input.route,...(input.suppliedEmail!==undefined?{suppliedEmail:input.suppliedEmail}:{})});
    if(resolved.state!=='resolved')throw new RegistrationError('invalid-input','sessions.registration.emailRequired');
    const old=this.identityOf(row),previewId=this.options.repository.id(ctx,'registration-preview',randomUUID());
    const display:IdentityChangePreview={id:previewId,personId:account.personId,registrationId:id,registrationRevision:row.revision,
      policyRevision:policy.revision,oldEmail:old.providerEmail,newEmail:resolved.identity.providerEmail,route:input.route,
      coveredOccurrenceIds:[...target.coveredOccurrenceIds],providerLinkMayChange:old.providerEmail!==resolved.identity.providerEmail,
      expiresAt:new Date(this.now().getTime()+this.options.previewMs).toISOString()};
    const privateData:PreviewPrivateData&{display:IdentityChangePreview}={version:1,identity:resolved.identity,ref:target.ref,coverageKeys:target.coverageKeys,display};
    await this.options.repository.preview(ctx,{...display,actorId:ctx.actorId,
      encryptedPreview:this.options.codec.seal(privateData,previewId+'|preview'),used:false,operationId:''});
    return display;
  }
  async confirmIdentityChange(ctx:Context,previewId:string,idempotencyKey:string):Promise<RegistrationResult>{
    ctx=await this.options.admit(ctx,'write');
    if(!idempotencyKey?.trim())throw new RegistrationError('invalid-input','sessions.registration.idempotencyKeyRequired');
    const account=await this.account(ctx),preview=await this.options.repository.readPreview(ctx,previewId);
    if(!preview||preview.actorId!==ctx.actorId||preview.personId!==account.personId)throw denied();
    const row=await this.options.repository.read(ctx,preview.registrationId);if(!row)throw denied();this.own(row,account);
    const target=await this.options.repository.target(ctx,{applicationId:ctx.applicationId,occurrenceId:row.occurrenceId},row.coverageScope);
    return this.held(ctx,account,target,async request=>{
      await this.options.audience.authorize(ctx,{account,target,policy:request.policy,action:'register'});
      const preview=await this.options.repository.readPreview(ctx,previewId);
      if(!preview||preview.actorId!==ctx.actorId||preview.personId!==account.personId||preview.registrationId!==row.id)throw denied();
      let current=await this.options.repository.read(ctx,row.id);if(!current)throw denied();this.own(current,account);
      const opId=digest(previewId+'|'+idempotencyKey);
      if(preview.used&&preview.operationId!==opId)throw conflict('previewAlreadyUsed');
      if(preview.used&&current.operationId===opId){
        current=await this.reconcile(request,current);
        if(current.operationState==='cancel-rejected')throw cancellationError();
        return this.result(current);
      }
      const data=this.options.codec.open<PreviewPrivateData>(preview.encryptedPreview,previewId+'|preview');
      if(this.now().getTime()>=Date.parse(preview.expiresAt)||current.revision!==preview.registrationRevision||
        request.policy.revision!==preview.policyRevision||!equalSet(preview.coveredOccurrenceIds,target.coveredOccurrenceIds)||
        !equalSet(data.coverageKeys,target.coverageKeys)||JSON.stringify(data.ref)!==JSON.stringify(target.ref)||
        data.identity.personId!==account.personId||data.identity.accountId!==current.accountId)throw conflict('stalePreview');
      await this.noOtherCoverage(request,current);
      const old=this.identityOf(current),previousOp=this.op(current);
      const op:RegistrationOperation={version:1,kind:'replace',phase:'confirmed-intent',ref:target.ref,scope:target.scope,
        coverageKeys:target.coverageKeys,identity:data.identity,idempotencyKey,beforeProviderIds:[],
        previous:{ref:{...previousOp.ref,providerRegistrantId:current.providerRegistrantId},email:old.providerEmail,
          state:current.state as ProviderRegistration['state'],
          ...(current.privateJoinReference?{joinUrl:this.options.codec.open<string>(current.privateJoinReference,current.id+'|join')}:{})}};
      const original=current;let consumed=preview.used;
      request.confirmation={committed:false,assertCurrent:async()=>{
        const fresh=await this.options.repository.readPreview(ctx,previewId),registration=await this.options.repository.read(ctx,original.id);
        if(!fresh||fresh.actorId!==ctx.actorId||fresh.personId!==account.personId||fresh.registrationId!==original.id||
          fresh.encryptedPreview!==preview.encryptedPreview||fresh.registrationRevision!==preview.registrationRevision||
          fresh.policyRevision!==preview.policyRevision||fresh.expiresAt!==preview.expiresAt||
          !equalSet(fresh.coveredOccurrenceIds,preview.coveredOccurrenceIds)||fresh.used!==consumed||(!request.confirmation!.committed&&this.now().getTime()>=Date.parse(fresh.expiresAt))||
          (fresh.used&&fresh.operationId!==opId)||!registration)throw conflict('stalePreview');
        this.own(registration,account);
        if(registration.revision!==original.revision&&registration.operationId!==opId)throw conflict('stalePreview');
      }};
      // No preview consumption, destructive cancellation or provenance write may use the policy captured before the audience wait.
      await this.currentRegistrationTarget(request,op);
      if(!preview.used&&!await this.options.repository.consumePreview(ctx,preview,opId))throw conflict('stalePreview');
      consumed=true;
      await this.currentRegistrationTarget(request,op);
      current=await this.changed(request,current,{operationId:opId},op);
      if(old.providerEmail===data.identity.providerEmail){
        try{await this.currentRegistrationTarget(request,op);}catch(error){await this.changed(request,current,original);throw error;}
        return this.result(await this.changed(request,current,{identityRoute:data.identity.source,
          privateIdentityReference:this.options.codec.seal(data.identity,current.id+'|identity'),operationState:'ready'},{...op,phase:'confirmed'}));
      }
      current=await this.dispatchCancel(request,current,op,original);
      if(current.operationState==='cancel-rejected')throw cancellationError();
      return this.result(current);
    });
  }
  async cancelRegistration(ctx:Context,id:string):Promise<void>{
    ctx=await this.options.admit(ctx,'write');
    const account=await this.account(ctx),found=await this.options.repository.read(ctx,id);if(!found)throw denied();this.own(found,account);
    const target=await this.options.repository.target(ctx,{applicationId:ctx.applicationId,occurrenceId:found.occurrenceId},found.coverageScope);
    await this.held(ctx,account,target,async request=>{
      let row=await this.options.repository.read(ctx,id);if(!row)throw denied();this.own(row,account);
      if(row.state==='cancelled'&&row.operationState==='ready')return;
      if(preparedCreate.has(row.operationState)){
        await this.changed(request,row,{state:'cancelled',operationState:'ready',privateJoinReference:''},{...this.op(row),phase:'abandoned-before-dispatch'});return;
      }
      if(row.operationState==='binding-conflict'||terminalFailure.has(row.operationState))throw conflict('repairRequiresReview');
      if(pendingCancel.has(row.operationState)&&this.op(row).kind==='replace'){
        row=await this.changed(request,row,{}, {...this.op(row),kind:'cancel',identity:this.identityOf(row),phase:'cancel-requested'});
      }
      if(pendingCreate.has(row.operationState)||pendingCancel.has(row.operationState)||preparedCreate.has(row.operationState)){
        row=await this.reconcile(request,row);
        if(row.state==='cancelled'&&row.operationState==='ready')return;
        if(row.operationState!=='ready'&&row.operationState!=='cancel-rejected')throw new RegistrationError('uncertain-operation','sessions.registration.operationUncertain',row.operationId);
      }
      if(!row.providerRegistrantId)throw conflict('missingProviderRegistration');
      const old=this.op(row),identity=this.identityOf(row);
      const op:RegistrationOperation={...old,kind:'cancel',phase:'confirmed-intent',identity,beforeProviderIds:[],
        idempotencyKey:randomUUID(),previous:{ref:{...old.ref,providerRegistrantId:row.providerRegistrantId},email:identity.providerEmail,state:row.state as ProviderRegistration['state']}};
      const original=row;
      row=await this.changed(request,row,{operationId:randomUUID()},op);
      row=await this.dispatchCancel(request,row,op,original);
      if(row.operationState==='cancel-rejected')throw cancellationError();
      if(row.operationState!=='ready')throw new RegistrationError('uncertain-operation','sessions.registration.operationUncertain',row.operationId);
    });
  }
  async reconcileRegistration(ctx:Context,id:string):Promise<RegistrationResult>{
    ctx=await this.options.admit(ctx,'write');
    const account=await this.account(ctx),found=await this.options.repository.read(ctx,id);if(!found)throw denied();this.own(found,account);
    const target=await this.options.repository.target(ctx,{applicationId:ctx.applicationId,occurrenceId:found.occurrenceId},found.coverageScope);
    return this.held(ctx,account,target,async request=>{
      await this.options.audience.authorize(ctx,{account,target,policy:request.policy,action:'register'});
      const current=await this.options.repository.read(ctx,id);if(!current)throw denied();this.own(current,account);
      return this.result(await this.reconcile(request,current));
    });
  }
  /** Existing provider IDs are associated only after a trusted, independently verified claim. */
  async claimImportedRegistration(ctx:Context,ref:SessionRef,input:{
    scope:'occurrence'|'series';providerRegistrantId:string;identityRoute:IdentityRoute;
    registrationEmail?:string;idempotencyKey:string;proof:unknown;
  }):Promise<RegistrationResult>{
    ref=structuredClone(ref);input=structuredClone(input);
    ctx=await this.options.admit(ctx,'write');
    if(!input.idempotencyKey?.trim()||!input.providerRegistrantId?.trim())throw new RegistrationError('invalid-input','sessions.registration.invalidClaim');
    const account=await this.account(ctx),target=await this.options.repository.target(ctx,ref,input.scope);
    return this.held(ctx,account,target,async request=>{
      await this.options.audience.authorize(ctx,{account,target,policy:request.policy,action:'claim'});
      const rows=(await this.options.repository.list(ctx,target,account.personId)).filter(row=>this.effective(row)&&this.matches(target,row));
      if(rows.length){
        if(rows.length!==1||rows[0]!.providerRegistrantId!==input.providerRegistrantId||!coverageIncludes(this.op(rows[0]!).coverageKeys,target.coverageKeys))throw conflict('scopeOverlapRequiresConfirmation');
        return this.result(await this.reconcile(request,rows[0]!));
      }
      if(!this.options.claimVerifier)throw denied();
      const verified=await this.options.claimVerifier.verify(ctx,{account,target,providerRegistrantId:input.providerRegistrantId,proof:input.proof});
      if(!verified?.evidenceReference?.trim())throw denied();
      const identity=await this.identity.resolve(ctx,account,request.policy,{route:input.identityRoute,
        ...(input.registrationEmail!==undefined?{suppliedEmail:input.registrationEmail}:{})});
      if(identity.state!=='resolved')return identity;
      const provider=(await this.providerRows(request,target.ref)).find(value=>value.ref.providerRegistrantId===input.providerRegistrantId);
      if(!provider||normalizeEmail(provider.email)!==identity.identity.providerEmail)throw conflict('importedRegistrationUnavailable');
      const id=this.options.repository.id(ctx,'registration-import',JSON.stringify([canonicalMeeting(target),account.personId,input.providerRegistrantId,input.idempotencyKey]));
      const operationId=digest(id+'|import');
      const op:RegistrationOperation={version:1,kind:'import',phase:'verified-claim',ref:target.ref,scope:target.scope,
        coverageKeys:target.coverageKeys,identity:identity.identity,idempotencyKey:input.idempotencyKey,beforeProviderIds:[],claimEvidenceReference:verified.evidenceReference};
      const row:RegistrationRecord={id,sessionId:target.sessionId,occurrenceId:target.occurrenceId,
        accountId:account.accountId,personId:account.personId,identityRoute:identity.identity.source,
        privateIdentityReference:this.options.codec.seal(identity.identity,id+'|identity'),providerRegistrantId:provider.ref.providerRegistrantId,
        privateJoinReference:'',state:provider.state,revision:randomUUID(),coverageScope:target.scope,coveredOccurrenceIds:target.coveredOccurrenceIds,
        operationId,operationState:'prepared-import',encryptedOperation:this.options.codec.seal(op,id+'|operation|'+operationId),replacedRegistrationId:''};
      return this.result(await this.confirmed(request,await this.options.repository.create(ctx,row),op,provider));
    });
  }
  async retryDefinitiveFailure(ctx:Context,id:string):Promise<RegistrationResult>{
    ctx=await this.options.admit(ctx,'write');
    const account=await this.account(ctx),found=await this.options.repository.read(ctx,id);if(!found)throw denied();this.own(found,account);
    const target=await this.options.repository.target(ctx,{applicationId:ctx.applicationId,occurrenceId:found.occurrenceId},found.coverageScope);
    return this.held(ctx,account,target,async request=>{
      await this.options.audience.authorize(ctx,{account,target,policy:request.policy,action:'register'});
      let row=await this.options.repository.read(ctx,id);if(!row)throw denied();this.own(row,account);
      if(!terminalFailure.has(row.operationState)||this.op(row).phase!=='definitive-failure')throw conflict('unsafeRegistrationRetry');
      row=await this.changed(request,row,{operationState:this.op(row).kind==='replace'?'prepared-replacement-register':'prepared-register'},{...this.op(row),phase:'prepared'});
      return this.result(await this.dispatchCreate(request,row));
    });
  }
  async resolveJoin(ctx:Context,ref:SessionRef):Promise<JoinResult>{
    ref=structuredClone(ref);
    ctx=await this.options.admit(ctx,'read');
    const account=await this.account(ctx),target=await this.options.repository.target(ctx,ref,'occurrence');
    const policy=await this.options.repository.policy(ctx,target);
    const authorizeJoin=()=>this.options.audience.authorize(ctx,structuredClone({account,target,policy,action:'join'}));
    await authorizeJoin();
    if(target.state==='cancelled'||target.state==='ended')return {ok:false,reason:target.state};
    ctx=await this.options.admit(ctx,'read');
    await authorizeJoin();
    const resolveCurrent=async():Promise<JoinResult>=>{
      const currentAccount=await this.account(ctx);
      if(currentAccount.accountId!==account.accountId||currentAccount.personId!==account.personId)throw denied();
      const current=await this.options.repository.target(ctx,ref,'occurrence');
      if(current.sessionId!==target.sessionId||canonicalMeeting(current)!==canonicalMeeting(target)||
        current.ref.providerOccurrenceId!==target.ref.providerOccurrenceId||
        !equalSet(current.coverageKeys,target.coverageKeys)||!equalSet(current.coveredOccurrenceIds,target.coveredOccurrenceIds)){
        return {ok:false,reason:'repair-required'};
      }
      if(current.state==='cancelled'||current.state==='ended')return {ok:false,reason:current.state};
      const currentPolicy=await this.options.repository.policy(ctx,current);
      if(currentPolicy.revision!==policy.revision)return {ok:false,reason:'repair-required'};
      const rows=(await this.options.repository.list(ctx,current,account.personId)).filter(row=>this.matches(current,row)&&row.state!=='cancelled');
      if(!rows.length)return {ok:false,reason:'not-registered'};
      if(rows.length!==1)return {ok:false,reason:'repair-required'};
      const row=rows[0]!;this.own(row,account);
      if(!['ready','cancel-rejected'].includes(row.operationState))return {ok:false,reason:'repair-required'};
      if(row.state==='pending'||row.state==='waitlisted')return {ok:false,reason:'pending'};
      if(row.state==='rejected')return {ok:false,reason:'rejected'};
      if(row.state!=='approved'||!row.privateJoinReference)return {ok:false,reason:'repair-required'};
      if(currentPolicy.joinEarlyMinutes!==undefined&&this.now().getTime()<Date.parse(current.startsAt)-currentPolicy.joinEarlyMinutes*60_000){
        return {ok:false,reason:'too-early',startsAtUtc:current.startsAt};
      }
      // An audience decision made for a changed schedule must be obtained again on the next request.
      if(current.state!==target.state||current.startsAt!==target.startsAt||current.endsAt!==target.endsAt||
        await this.options.repository.joinScheduleHeld?.(ctx,current))return {ok:false,reason:'repair-required'};
      return {ok:true,url:authorizedJoinUrl(this.options.codec.open(row.privateJoinReference,row.id+'|join'))};
    };
    return this.options.run.readJoin
      ? this.options.run.readJoin(ctx,account,target,resolveCurrent)
      : this.options.run.run(ctx,account,target,resolveCurrent);
  }
}
