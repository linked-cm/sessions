import type {RuntimeContext} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from './runtime.js';
export const identityRoutes = ['webid-email', 'account-email', 'user-provided'] as const;
export type IdentityRoute = typeof identityRoutes[number];
export interface RegistrationIdentityPolicy {
  allowedRoutes: readonly IdentityRoute[];
  defaultRoute?: IdentityRoute;
}
export interface ResolvedRegistrationIdentity {
  accountId: string; personId: string; providerEmail: string;
  source: IdentityRoute; mappingId?: string;
}
export interface RegistrationIdentityAdapter<Context extends RuntimeContext = AuthorizedMainContext> {
  resolve(ctx: Context, input: {
    personId: string; route: IdentityRoute; suppliedEmail?: string;
  }): Promise<ResolvedRegistrationIdentity>;
}
export interface GeneratedAddressService<Context extends RuntimeContext = AuthorizedMainContext> {
  ensure(ctx: Context, person: {personId: string; accountId: string}):
    Promise<{mappingId: string; address: string}>;
}
export interface RegistrationAccount {accountId:string;personId:string;displayName:string;storedEmail?:string}
export interface RegistrationAccountAdapter<Context extends RuntimeContext = AuthorizedMainContext> {
  /** Trusted read-only host resolver. It never takes a browser-provided person ID. */
  current(ctx:Context):Promise<RegistrationAccount>;
}
export interface IdentityChangePreview {
  id: string; personId: string; registrationId: string;
  registrationRevision: string; policyRevision: string;
  oldEmail: string; newEmail: string; route: IdentityRoute;
  coveredOccurrenceIds: readonly string[];
  providerLinkMayChange: boolean; expiresAt: string;
}
