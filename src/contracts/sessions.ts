import type {IdentityRoute, IdentityChangePreview} from './identity.js';
import type {EditScope, RegistrationState} from './provider.js';
export interface SessionRef { applicationId: string; occurrenceId: string }
export type RegistrationResult =
  | {state: RegistrationState; registrationId: string}
  | {state: 'replacement-pending'; registrationId: string; operationId: string}
  | {state: 'repair-required'; registrationId: string; operationId: string; code: string}
  | {state: 'uncertain'; operationId: string}
  | {state: 'identity_choice_required'; allowedRoutes: readonly IdentityRoute[]}
  | {state: 'identity_input_required'; route: IdentityRoute};
export type JoinResult =
  | {ok: true; url: string}
  | {ok: false; reason: 'pending' | 'rejected' | 'too-early' | 'cancelled' | 'ended' |
      'not-registered' | 'repair-required'; startsAtUtc?: string};
export type SessionErrorCode =
  'unsupported-capability' | 'provider-disconnected' | 'access-denied' |
  'invalid-input' | 'conflict' | 'uncertain-operation' | 'setup-required';
export interface SessionDomainError { code: SessionErrorCode; messageKey: string }
export interface SessionCommands {
  register(ref: SessionRef, input: {
    scope: EditScope; identityRoute?: IdentityRoute;
    registrationEmail?: string; idempotencyKey: string;
  }): Promise<RegistrationResult>;
  previewIdentityChange(registrationId: string, input: {
    route: IdentityRoute; suppliedEmail?: string;
  }): Promise<IdentityChangePreview>;
  confirmIdentityChange(previewId: string, idempotencyKey: string): Promise<RegistrationResult>;
  cancelRegistration(registrationId: string): Promise<void>;
  resolveJoin(ref: SessionRef): Promise<JoinResult>;
  reschedule(ref: SessionRef, input: {
    expectedRevision: string; scope: EditScope;
    startUtc: string; endUtc: string; timezone: string;
  }): Promise<{revision: string} | {conflict: true; currentRevision: string}>;
}
export interface CommittedSessionChange {
  occurrenceId: string; revision: string;
  changed: Array<'schedule' | 'settings' | 'registration' | 'recordings' | 'cancelled'>;
}
