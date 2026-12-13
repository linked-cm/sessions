import type {Page, RuntimeContext} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from './runtime.js';
import type {CommonSessionData, EditScope, ProviderSessionSummary, SeriesOccurrenceWindow} from './provider.js';
import type {SessionErrorCode} from './sessions.js';
import type {OrganizerZoomSettings} from './zoom.js';

/** Explicit project configuration. Omission disables delivery, including stale-data behavior. */
export interface ReminderPolicy {
  revision:string;enabled:boolean;offsetsMinutes:readonly number[];channels:readonly string[];
  reminderTemplate:{key:string;version:string};changeTemplate:{key:string;version:string};
  notifyChanges:boolean;lateGraceMinutes:number;expiryMinutesAfterStart:number;
  staleData:'suppress'|'last-known';
}
export type SessionOrganizerOperation = 'overview' | 'beginConnection' | 'completeConnection' |
  'listImportable' | 'importSession' | 'createSession' | 'updateSettings' | 'commandStatus' | 'connectionGrants' | 'preview' |
  'setConnectionReminderPolicy' | 'setProviderAudience' | 'getConnectionReminderPolicy' | 'getProviderAudience' |
  'setSeriesReminderPolicy' | 'getSeriesReminderPolicy' |
  'reconcileProviderRegistrants' | 'getOccurrenceReminders' | 'setOccurrenceRemindersPaused';
export type OccurrenceReminderStatus =
  | {state:'unprepared';generation:null}
  | {state:'ready'|'paused'|'invalidated';generation:string};
export interface SessionWorkerStatus { enabled: boolean; running: boolean }
export interface OrganizerConnection {
  id: string; providerKind: string; providerAccountId: string; health: string;
  grantedApplicationIds: readonly string[];
}
/** Safe schedule projection; excludes registrant identities, private join links and host URLs. */
export interface PublicSessionSchedule {
  id: string; title: string; startUtc: string; endUtc: string; timezone: string;
  state: string; revision: string;
}
export interface OrganizerSession {
  id: string; title: string; connectionId: string; providerSessionId: string; revision: string;
  occurrences: readonly PublicSessionSchedule[]; registrationCounts: Readonly<Record<string, number>>;
  syncState: string;
}
export interface SessionOrganizerOverview {
  scope: {organizationId: string; applicationId: string; environmentId: string; branchId: 'main'};
  connections: readonly OrganizerConnection[]; sessions: readonly OrganizerSession[];
  authorizationRedirectUris: readonly string[]; worker: SessionWorkerStatus;
}
/** Safe registry status. No contacts, ciphertext, provider refs, or scope. */
export interface SessionProviderRegistryResult {
  state: 'synced' | 'stale' | 'repair-required' | 'setup-required';
  counts: {present: number; approved: number; pending: number; rejected: number; missing: number};
  lastCompleteAt?: string;
}
export interface SessionDeliveryPreview {
  total: number; recipients: number; byChannel: Readonly<Record<string, number>>;
  staleOccurrenceIds: readonly string[];
}
/** Domain operation evidence, never a raw provider result or a queue acknowledgement. */
export type SessionOperationStatus = {
  operationId: string; actorId: string; requestedAt: string;
} & (
  | {state: 'processing'}
  | {state: 'confirmed'; sessionId: string; revision: string}
  | {state: 'mapping-review'; sessionId: string; missingProviderOccurrenceIds: readonly string[]}
  | {state: 'uncertain'; reason: 'provider-outcome-unknown' | 'persistence-unconfirmed'}
  | {state: 'failed'; code: SessionErrorCode}
);
/**
 * Injected PRIVATE app backend methods, not a generic query catalog or URL/method gateway.
 * Every call requires current host organizer/resource admission before data/provider I/O.
 * Operation attribution comes from the admitted context, never request body actor fields.
 * The app retains credentials, storage, worker and hub. CN forwards only these fixed operations.
 */
export interface SessionOrganizerAPI {
  overview(ctx: AuthorizedMainContext): Promise<SessionOrganizerOverview>;
  beginConnection(ctx: AuthorizedMainContext, input: {connectionId: string; redirectUri?: string}): Promise<{authorizationUrl: string; connectionId: string}>;
  completeConnection(ctx: AuthorizedMainContext, input: {state: string; code: string}): Promise<{connectionId: string}>;
  listImportable(ctx: AuthorizedMainContext, input: {connectionId: string; cursor?: string}): Promise<Page<ProviderSessionSummary>>;
  importSession(ctx: AuthorizedMainContext, input: {operationId: string; connectionId: string; providerSessionId: string}): Promise<SessionOperationStatus>;
  createSession(ctx: AuthorizedMainContext, input: {operationId: string; connectionId: string; common: CommonSessionData; providerSettings: OrganizerZoomSettings}): Promise<SessionOperationStatus>;
  updateSettings(ctx: AuthorizedMainContext, input: {operationId: string; occurrenceId: string; expectedRevision: string; scope: EditScope;
    common?: Partial<CommonSessionData>; providerSettings?: Partial<OrganizerZoomSettings>;
    expectedOccurrences?: readonly SeriesOccurrenceWindow[]}): Promise<SessionOperationStatus>;
  commandStatus(ctx: AuthorizedMainContext, input: {operationId: string}): Promise<SessionOperationStatus>;
  connectionGrants(ctx: AuthorizedMainContext, input: {connectionId: string; grantedApplicationIds: readonly string[]}): Promise<{id: string; grantedApplicationIds: readonly string[]}>;
  preview(ctx: AuthorizedMainContext, input: {occurrenceId: string}): Promise<SessionDeliveryPreview>;
  setConnectionReminderPolicy(ctx: AuthorizedMainContext, input: {connectionId: string; expectedRevision: string | null; policy: Omit<ReminderPolicy, 'revision'>}): Promise<{revision: string}>;
  setProviderAudience(ctx: AuthorizedMainContext, input: {sessionId: string; expectedRevision: string | null; enabled: boolean}): Promise<{revision: string}>;
  getConnectionReminderPolicy(ctx: AuthorizedMainContext, input: {connectionId: string}): Promise<{policy: ReminderPolicy | null}>;
  setSeriesReminderPolicy(ctx: AuthorizedMainContext, input: {sessionId: string; expectedRevision: string | null; policy: Omit<ReminderPolicy, 'revision'>}): Promise<{revision: string}>;
  getSeriesReminderPolicy(ctx: AuthorizedMainContext, input: {sessionId: string}): Promise<{policy: ReminderPolicy | null}>;
  getProviderAudience(ctx: AuthorizedMainContext, input: {sessionId: string}): Promise<{audience: null | {source: 'provider-registry'; enabled: boolean; revision: string}}>;
  reconcileProviderRegistrants(ctx: AuthorizedMainContext, input: {sessionId: string}): Promise<SessionProviderRegistryResult>;
  getOccurrenceReminders(ctx: AuthorizedMainContext, input: {occurrenceId: string}): Promise<OccurrenceReminderStatus>;
  setOccurrenceRemindersPaused(ctx: AuthorizedMainContext, input: {occurrenceId: string; expectedGeneration: string | null; paused: boolean}): Promise<OccurrenceReminderStatus>;
}
/** Public projection still applies the host's ordinary read authorization. */
export interface SessionScheduleReader {
  read(ctx: RuntimeContext, input: {occurrenceIds: readonly string[]}): Promise<readonly PublicSessionSchedule[]>;
}
