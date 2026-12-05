import type {RuntimeContext} from '@linked.cm/notifications';
import type {RegistrationIdentityPolicy,ResolvedRegistrationIdentity,IdentityChangePreview} from '../../contracts/identity.js';
import type {EditScope,ProviderRegistration,ProviderSessionRef} from '../../contracts/provider.js';

import type {RegistrationAccount} from '../../contracts/identity.js';
export type {RegistrationAccount} from '../../contracts/identity.js';
export interface RegistrationPrivateCodec {seal(value:unknown,aad:string):string;open<T>(value:string,aad:string):T}
export interface RegistrationTarget {
  sessionId:string;occurrenceId:string;ref:ProviderSessionRef;
  coveredOccurrenceIds:string[];coverageKeys:string[];scope:EditScope;
  state:string;startsAt:string;endsAt:string;
}
export interface RegistrationPolicy extends RegistrationIdentityPolicy {
  id:string;revision:string;joinEarlyMinutes?:number;requireRecordingConsent:boolean;publication:string;
}
export interface RegistrationRecord {
  id:string;sessionId:string;occurrenceId:string;accountId:string;personId:string;
  identityRoute:string;privateIdentityReference:string;providerRegistrantId:string;privateJoinReference:string;
  state:string;revision:string;coverageScope:EditScope;coveredOccurrenceIds:string[];
  operationId:string;operationState:string;encryptedOperation:string;replacedRegistrationId:string;
}
export interface RegistrationPreviewRecord extends IdentityChangePreview {
  actorId:string;encryptedPreview:string;used:boolean;operationId:string;
}
export interface RegistrationOperation {
  version:1;kind:'register'|'replace'|'cancel'|'import';phase:string;
  ref:ProviderSessionRef;scope:EditScope;coverageKeys:string[];
  identity:ResolvedRegistrationIdentity;idempotencyKey:string;
  beforeProviderIds:string[];previous?:ProviderRegistration;providerOperationId?:string;
  replacementRegistrationId?:string;failureCode?:string;claimEvidenceReference?:string;
  verificationEvidenceReference?:string;
}
export interface PreviewPrivateData {
  version:1;identity:ResolvedRegistrationIdentity;ref:ProviderSessionRef;coverageKeys:string[];
}
export interface RegistrationClaimVerifier {
  verify(ctx:RuntimeContext,input:{
    account:RegistrationAccount;target:RegistrationTarget;providerRegistrantId:string;proof:unknown;
  }):Promise<{evidenceReference:string}|null>;
}
export interface RegistrationAudience {
  authorize(ctx:RuntimeContext,input:{account:RegistrationAccount;target:RegistrationTarget;policy:RegistrationPolicy;action:'register'|'join'|'claim'}):Promise<void>;
}
