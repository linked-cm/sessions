import type {Page, RuntimeContext} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from './runtime.js';
export type EditScope = 'occurrence' | 'series';
export interface ProviderSessionRef {
  connectionId: string; providerSessionId: string; providerOccurrenceId?: string;
}
export interface ProviderInstanceRef {
  connectionId: string; providerSessionId: string; providerInstanceId: string;
}
export interface ProviderRegistrationRef extends ProviderSessionRef { providerRegistrantId: string }
export interface CommonSessionData {
  title: string; description?: string; kind: 'meeting' | 'webinar';
  startUtc: string; endUtc: string; timezone: string;
}
export interface SessionDraft<Settings> {
  connectionId: string; common: CommonSessionData; providerSettings: Settings;
}
export type SeriesOccurrenceWindow = Pick<CommonSessionData,'startUtc'|'endUtc'>;
export interface SessionEdit<Settings> {
  scope: EditScope; expectedRevision: string;
  /** An occurrence edit can use the revision of the series snapshot that supplied it. */
  expectedRevisionScope?: 'series';
  /** Full expected set of active windows after a fixed-time series schedule edit. */
  expectedOccurrences?: readonly SeriesOccurrenceWindow[];
  common: Partial<CommonSessionData>; providerSettings?: Partial<Settings>;
}
export interface ProviderSessionSummary {
  ref: ProviderSessionRef; title: string; kind: 'meeting' | 'webinar';
}
export interface ProviderSnapshot {
  ref: ProviderSessionRef; common: CommonSessionData;
  revision: string; cancelled: boolean;
  occurrences: Array<{providerOccurrenceId: string; startUtc: string; endUtc: string; cancelled?:boolean}>;
  settings: Readonly<Record<string, unknown>>;
}
export type ProviderOperation<T> =
  | {state: 'confirmed'; value: T}
  | {state: 'uncertain'; operationId: string};
export type RegistrationState = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'waitlisted';
/** Server-only: personal join URLs are bearer credentials, never public DTO fields. */
export interface ProviderRegistration {
  ref: ProviderRegistrationRef; email: string; state: RegistrationState;
  joinUrl?: string;
}
export interface ProviderRegistrationInput {
  ref: ProviderSessionRef; personId: string; email: string;
  displayName: string; scope: EditScope; idempotencyKey: string;
}
export interface AttendanceObservation {
  providerParticipantId: string; providerRegistrantId?: string;
  email?: string; joinedAt: string; leftAt?: string;
}
export interface RecordingMetadata {
  id: string; providerInstanceId: string;
  state: 'processing' | 'available' | 'unavailable' | 'deleted';
  privateAccessReference?: string; expiresAt?: string;
}
export type AttendancePage = Page<AttendanceObservation>;
export type RecordingPage = Page<RecordingMetadata>;
export interface SessionProviderCapabilities {
  sessionKinds: Array<'meeting' | 'webinar'>;
  create: boolean; import: boolean; registration: boolean;
  personalJoinLinks: boolean; attendance: boolean; recordings: boolean;
  breakoutPreassign: boolean; hostSurface: boolean;
}
/** Context customization is transitional backend compatibility; portable consumers use the main-only default. */
export interface SessionProvider<Settings = unknown, Context extends RuntimeContext = AuthorizedMainContext> {
  readonly kind: string;
  readonly capabilities: SessionProviderCapabilities;
  listImportable(ctx: Context, connectionId: string, cursor?: string): Promise<Page<ProviderSessionSummary>>;
  read(ctx: Context, ref: ProviderSessionRef): Promise<ProviderSnapshot>;
  create(ctx: Context, draft: SessionDraft<Settings>): Promise<ProviderOperation<ProviderSnapshot>>;
  update(ctx: Context, ref: ProviderSessionRef, edit: SessionEdit<Settings>): Promise<ProviderOperation<ProviderSnapshot>>;
  cancel(ctx: Context, ref: ProviderSessionRef, scope: EditScope): Promise<ProviderOperation<ProviderSnapshot>>;
  listRegistrants(ctx: Context, ref: ProviderSessionRef, cursor?: string): Promise<Page<ProviderRegistration>>;
  register(ctx: Context, input: ProviderRegistrationInput): Promise<ProviderOperation<ProviderRegistration>>;
  cancelRegistration(ctx: Context, ref: ProviderRegistrationRef): Promise<ProviderOperation<void>>;
  attendance(ctx: Context, ref: ProviderInstanceRef, cursor?: string): Promise<AttendancePage>;
  recordings(ctx: Context, ref: ProviderInstanceRef, cursor?: string): Promise<RecordingPage>;
}
