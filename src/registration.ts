/** Main-only registration with shared identity and workflow contracts. Import is inert. */
export {MainRegistrationService} from './backend/main/registration.js';
export type {MainRegistrationOptions} from './backend/main/registration.js';
export {MainGraphRegistrationRepository} from './backend/main/registrationRepository.js';
export type {WorkflowRegistrationRecord,WorkflowRegistrationRepository} from './backend/main/registrationTypes.js';
export {RegistrationIdentityResolver} from './backend/registration/IdentityResolver.js';
export {RegistrationError,registrationAllowsReminders} from './backend/registration/values.js';
export type {RegistrationAccount,RegistrationRecord,RegistrationPrivateCodec,RegistrationTarget,RegistrationPolicy,RegistrationPreviewRecord,RegistrationOperation,PreviewPrivateData,RegistrationClaimVerifier,RegistrationAudience} from './backend/registration/types.js';
