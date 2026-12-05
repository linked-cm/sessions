import type {RuntimeContext, RuntimeScope} from '@linked.cm/notifications';

/** Host-resolved and authorized context. A type/validator is not authentication. */
export interface AuthorizedMainContext extends RuntimeContext { readonly branchId: 'main' }
export interface SessionRuntimeBinding extends RuntimeScope {
  branchId: 'main';
  datasetConnectionId: string;
  automationActorId: string;
}
export type MainContextAdmission =
  | {ok: true; context: AuthorizedMainContext}
  | {ok: false; reason: 'main-required' | 'invalid-context' | 'access-denied' | 'resource-disabled'};
export interface SessionMainAuthorizer {
  /** Verify the authenticated actor and exact org/app/environment before I/O. No default grant. */
  authorize(context: AuthorizedMainContext): Promise<void>;
}
export interface SessionOrganizerAuthorizer extends SessionMainAuthorizer {
  /** Server capability admission/activation, independent of delivery activation. Default off. */
  managementEnabled: boolean;
}
const identifier = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const isSessionRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Only call with a context resolved by the host, never browser JSON. The host must
 * admit the actual main branch IRI before normalizing it to branchId:'main'.
 * Exact literal checking here cannot establish the provenance of that resolution.
 */
export async function admitSessionMainContext(value: unknown, host: SessionMainAuthorizer): Promise<MainContextAdmission> {
  if (!isSessionRecord(value)) return {ok:false, reason:'invalid-context'};
  if (value.branchId !== 'main') return {ok:false, reason:'main-required'};
  const {organizationId, applicationId, environmentId, actorId} = value;
  if (![organizationId, applicationId, environmentId, actorId].every(identifier)) return {ok:false, reason:'invalid-context'};
  const context: AuthorizedMainContext = Object.freeze({organizationId:organizationId as string,
    applicationId:applicationId as string, environmentId:environmentId as string, actorId:actorId as string, branchId:'main'});
  try {
    if (!host || typeof host.authorize !== 'function') return {ok:false, reason:'access-denied'};
    await host.authorize(context);
    return {ok:true, context};
  } catch { return {ok:false, reason:'access-denied'}; }
}

/** Disabled management does not disable background delivery or erase domain data. */
export async function admitSessionOrganizerContext(value: unknown, host: SessionOrganizerAuthorizer): Promise<MainContextAdmission> {
  if (!host || host.managementEnabled !== true) return {ok:false, reason:'resource-disabled'};
  const admitted = await admitSessionMainContext(value, host);
  if (admitted.ok && host.managementEnabled !== true) return {ok:false, reason:'resource-disabled'};
  return admitted;
}
