import type {RuntimeContext} from '@linked.cm/notifications';
import type {ExpressionNode} from '@_linked/core/expressions/ExpressionNode';
import {scopeFields} from '@linked.cm/notifications/models';
import {identityRoutes,type IdentityRoute} from '../../contracts/identity.js';
import type {EditScope} from '../../contracts/provider.js';
import type {SessionRef} from '../../contracts/sessions.js';
import {Session,SessionOccurrence} from '../../shapes/models.js';
import type {SessionModelProvider} from '../models.js';
import type {RegistrationTarget,RegistrationPolicy} from './types.js';
import {conflict,denied,digest} from './values.js';
const object=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw conflict('invalidStoredRecord');return v as Record<string,unknown>;};
const string=(v:unknown):string=>{if(typeof v!=='string')throw conflict('invalidStoredRecord');return v;};
const strings=(v:unknown):string[]=>{if(!Array.isArray(v)||!v.every(x=>typeof x==='string'))throw conflict('invalidStoredRecord');return v as string[];};
const reference=(v:unknown)=>string(object(v).id);
type Equality<T>={equals(value:T):ExpressionNode};
const scope=(p:{organizationId:Equality<string>;applicationId:Equality<string>;environmentId:Equality<string>;branchId:Equality<string>},ctx:RuntimeContext)=>{
 const s=scopeFields(ctx);return p.organizationId.equals(s.organizationId).and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId)).and(p.branchId.equals(s.branchId));
};

export async function readRegistrationTarget(provider:SessionModelProvider,ctx:RuntimeContext,ref:SessionRef,coverage:EditScope):Promise<RegistrationTarget>{
    await provider.check(ctx,'read');
    if(ref.applicationId!==ctx.applicationId||!ref.occurrenceId)throw denied();
    const occurrence=await SessionOccurrence.selectAll().where(p=>scope(p,ctx).and(p.equals({id:ref.occurrenceId}))).one().exec(provider.binding.dataset);
    if(!occurrence)throw denied();
    const sessionId=reference(object(occurrence).session);
    const session=await Session.selectAll().where(p=>scope(p,ctx).and(p.equals({id:sessionId}))).one().exec(provider.binding.dataset);
    if(!session)throw denied();
    const connectionId=reference(object(session).connection);
    const connection=await provider.connection(ctx,connectionId);
    if(!connection||connection.health==='disconnected')throw denied();
    const providerSessionId=string(session.providerSessionId);
    const siblings=await SessionOccurrence.selectAll().where(p=>scope(p,ctx)
      .and(p.session.connection.equals({id:connectionId})).and(p.session.providerSessionId.equals(providerSessionId))).exec(provider.binding.dataset);
    const providerOccurrenceId=string(occurrence.providerOccurrenceId);
    const matching=siblings.filter(item=>item.state!=='cancelled'&&(coverage==='series'||item.providerOccurrenceId===providerOccurrenceId));
    const covered=[...new Set(matching.map(item=>item.id))].sort();
    if(!covered.length)covered.push(ref.occurrenceId);
    return {sessionId,occurrenceId:ref.occurrenceId,ref:{connectionId,providerSessionId,
      ...(coverage==='occurrence'&&providerOccurrenceId!=='single'?{providerOccurrenceId}:{})},
      coveredOccurrenceIds:covered,coverageKeys:coverage==='series'?['*']:[providerOccurrenceId],scope:coverage,
      state:string(occurrence.state),startsAt:occurrence.startUtc.toISOString(),endsAt:occurrence.endUtc.toISOString()};
  }

export async function readRegistrationPolicy(provider:SessionModelProvider,ctx:RuntimeContext,target:RegistrationTarget):Promise<RegistrationPolicy>{
    const rows=await provider.policies(ctx);
    const matching=rows.map(object).filter(row=>row.connection&&reference(row.connection)===target.ref.connectionId);
    const candidates=matching.length?matching:rows.map(object).filter(row=>!row.connection);
    if(candidates.length!==1)throw conflict('identityPolicyUnavailable');
    const row=candidates[0]!,allowed=[...new Set(strings(row.allowedIdentityRoutes))].sort();
    if(!allowed.length||allowed.some(v=>!identityRoutes.includes(v as IdentityRoute)))throw conflict('invalidIdentityPolicy');
    const defaultRoute=typeof row.defaultIdentityRoute==='string'&&row.defaultIdentityRoute?row.defaultIdentityRoute as IdentityRoute:undefined;
    if(defaultRoute&&!allowed.includes(defaultRoute))throw conflict('invalidIdentityPolicy');
    const early=row.joinEarlyMinutes;
    if(early!==undefined&&early!==null&&(typeof early!=='number'||!Number.isFinite(early)||early<0))throw conflict('invalidIdentityPolicy');
    const value={id:string(row.id),allowedRoutes:allowed as IdentityRoute[],...(defaultRoute?{defaultRoute}:{}),
      ...(typeof early==='number'?{joinEarlyMinutes:early}:{}),requireRecordingConsent:row.requireRecordingConsent===true,
      publication:typeof row.publication==='string'?row.publication:''};
    return {...value,revision:digest(JSON.stringify(value))};
  }
