import type {RuntimeContext} from '@linked.cm/notifications';
import {identityRoutes,type GeneratedAddressService,type IdentityRoute,type ResolvedRegistrationIdentity} from '../../contracts/identity.js';
import type {RegistrationAccount,RegistrationPolicy} from './types.js';
import {RegistrationError,normalizeEmail} from './values.js';

export type IdentityResolution={state:'resolved';identity:ResolvedRegistrationIdentity}|
  {state:'identity_choice_required';allowedRoutes:readonly IdentityRoute[]}|
  {state:'identity_input_required';route:IdentityRoute};
export class RegistrationIdentityResolver {
  /** @deprecated Broad backend context until S3 main-only service admission. */
  constructor(readonly generated:GeneratedAddressService<RuntimeContext>){}
  async resolve(ctx:RuntimeContext,account:RegistrationAccount,policy:RegistrationPolicy,input:{route?:IdentityRoute;suppliedEmail?:string}):Promise<IdentityResolution>{
    const allowed=[...new Set(policy.allowedRoutes)];
    if(!allowed.length||allowed.some(route=>!identityRoutes.includes(route))||
      (policy.defaultRoute!==undefined&&!allowed.includes(policy.defaultRoute)))throw new RegistrationError('invalid-input','sessions.registration.invalidIdentityPolicy');
    const route=input.route??policy.defaultRoute??(allowed.length===1?allowed[0]:undefined);
    if(!route)return {state:'identity_choice_required',allowedRoutes:allowed};
    if(!allowed.includes(route))throw new RegistrationError('access-denied','sessions.registration.identityRouteNotAllowed');
    let email:string|undefined,mappingId:string|undefined;
    if(route==='webid-email'){
      const mapping=await this.generated.ensure(ctx,{personId:account.personId,accountId:account.accountId});
      email=mapping.address;mappingId=mapping.mappingId;
    }else email=route==='account-email'?account.storedEmail:input.suppliedEmail;
    if(!email?.trim())return {state:'identity_input_required',route};
    return {state:'resolved',identity:{accountId:account.accountId,personId:account.personId,providerEmail:normalizeEmail(email),source:route,...(mappingId?{mappingId}:{})}};
  }
}
