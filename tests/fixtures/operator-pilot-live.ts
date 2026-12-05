import '@_linked/core/ontologies/linked-core.register';
import '@_linked/fuseki/ontologies/fuseki.register';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {lstat, open, rename, unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import type {Readable} from 'node:stream';
import {inspect} from 'node:util';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {syncOntologies} from '@_linked/core/ontology/syncOntologies';
import {syncShapeGraphs} from '@_linked/core/shapes/syncShapeGraphs';
import {getShapeGraphs, setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {FusekiStore, type FusekiStoreConfig} from '@_linked/fuseki/shapes/FusekiStore';
import {deliveryKey, type RuntimeContext} from '@linked.cm/notifications';
import {NotificationTemplates, type ChannelHttp, type NotificationTemplateDefinition} from '@linked.cm/notifications/channels';
import {notificationsModelShapes, NotificationDestination, DeliveryAttempt} from '@linked.cm/notifications/models';
import {validateSessionConfiguration, type SessionStartupConfiguration} from '../../src/backend/configuration.js';
import {SessionMainAccessError, type MainSessionBinding} from '../../src/backend/main/context.js';
import type {MainProviderOperation, MainProviderTarget} from '../../src/backend/main/provider.js';
import {ProviderRegistrySetupRequiredError,type ProviderRegistryDiagnostic} from '../../src/backend/main/registryReconciliation.js';
import type {ProviderAudienceSelection, ReminderPolicyWrite} from '../../src/backend/main/reminderPolicies.js';
import {validateReminderPolicy} from '../../src/backend/reminders/projectSessionReminders.js';
import type {ReadySessionRuntime} from '../../src/backend/host/composition.js';
import type {SessionOrganizerOperation} from '../../src/contracts/management.js';
import type {ProviderRegistration} from '../../src/contracts/provider.js';
import type {AuthorizedMainContext} from '../../src/contracts/runtime.js';
import {MainProviderRegistryStore} from '../../src/backend/main/registry.js';
import {mainScope, sessionSchedulePath} from '../../src/backend/main/context.js';
import {ZoomPrivateCodec} from '../../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {Session, SessionOccurrence, SessionProviderRegistrant, SessionRegistration, SessionReminderAudience, SessionReminderPolicy, SessionSyncCheckpoint} from '../../src/shapes/models.js';
import {sessionsModelShapes} from '../../src/shapes/models.js';
import {createOperatorPilot, parseOAuthCallback, EMAIL_TRANSPORT_REFUSED, OAUTH_CALLBACK_REFUSED, type OperatorPilot} from './operator-pilot.js';

export const LIVE_PROFILE_REFUSED = 'Live profile refused';
export const LIVE_HOST_REFUSED = 'Live host refused';
const MAX_BYTES = 65536;
const NATURAL_LEDGER_MAX_BYTES = 1048576;
const DEFAULT_PORT = 4598;
const SUCCESS_HTML = '<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body>Authorization complete</body></html>';
const REFUSAL_HTML = '<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body>Authorization refused</body></html>';
const ORGANIZER_ALLOWED = new Set<SessionOrganizerOperation>(['overview', 'beginConnection', 'completeConnection', 'listImportable', 'importSession', 'preview', 'setConnectionReminderPolicy', 'getConnectionReminderPolicy', 'setSeriesReminderPolicy', 'getSeriesReminderPolicy', 'setProviderAudience', 'getProviderAudience', 'reconcileProviderRegistrants']);
const PROVIDER_READ = new Set<MainProviderOperation>(['listImportable', 'read', 'listRegistrants', 'attendance', 'recordings']);
const PROVIDER_MEETING = new Set<MainProviderOperation>(['read', 'listRegistrants', 'attendance', 'recordings']);
const PROVIDER_AUDIT = new Set<MainProviderOperation>(['read', 'listRegistrants']);

export interface LiveProfileRuntime {
  readonly organizationId: string;
  readonly applicationId: string;
  readonly environmentId: string;
  readonly branchId: 'main';
  readonly datasetConnectionId: string;
  readonly automationActorId: string;
}
export interface LiveProfileCapture {
  readonly stage: 'read' | 'send';
  readonly runtime: LiveProfileRuntime;
  readonly operatorActorId: string;
  readonly connectionKey: string;
  readonly keyId: string;
  readonly selectedMeetingIds: readonly string[];
  readonly availableSecretNames: ReadonlySet<string>;
  readonly resolvedReferences: readonly string[];
  readonly resolverCalls: number;
  readPersistentKey(id: string): Uint8Array;
}
export type DiscoverySelection = {titles: readonly string[]; titlePrefix?: never} | {titlePrefix: string; titles?: never};
export type DiscoveredMeeting = {title: string; state: 'matched'; meetingId: string} | {title: string; state: 'missing' | 'ambiguous'};
export interface ReadFailure {
  stage: 'admission' | 'grant' | 'list' | 'import' | 'audience-get' | 'audience-set' | 'registry' | 'overview' | 'preview';
  category: 'unavailable' | 'setup-required' | 'stale' | 'repair-required';
  registry?: ProviderRegistryDiagnostic;
}
function registryObservation(value: unknown): ProviderRegistryDiagnostic | undefined {
  const member = <T extends string>(item: unknown, allowed: readonly T[]): item is T => allowed.some(candidate => candidate === item);
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'site') || !Object.hasOwn(value, 'kind') || Object.keys(value).some(key => !['site', 'kind', 'code'].includes(key))) return;
    const site: unknown = Reflect.get(value, 'site'), kind: unknown = Reflect.get(value, 'kind'), code: unknown = Object.hasOwn(value, 'code') ? Reflect.get(value, 'code') : undefined;
    if (!member(site, ['domain-admission', 'session-read', 'connection-read', 'policy-read', 'audience-read', 'occurrence-read', 'checkpoint-read', 'snapshot-check', 'health-write', 'provider-read', 'provider-list', 'collector', 'projection', 'result'] as const) || !member(kind, ['access-denied', 'setup-required', 'registry-unavailable', 'snapshot-changed', 'collection-incomplete', 'zoom-api', 'unexpected'] as const)) return;
    let safeCode: ProviderRegistryDiagnostic['code'];
    if (Object.hasOwn(value, 'code')) {
      if (kind !== 'zoom-api' || !member(code, ['network-unavailable', 'grant-disconnected', 'invalid-response', 'provider-backoff', 'http-401', 'http-403', 'http-429', 'http-other-4xx', 'http-5xx', 'other'] as const)) return;
      safeCode = code;
    }
    return Object.freeze({site, kind, ...(safeCode !== undefined ? {code: safeCode} : {})});
  } catch { return; }
}
export interface DeliveryCounts {expected: number; accepted: number; uncertain: number; failed: number; attempting: number; blocked: boolean}
export interface MonitoringStatus {
  deadline: string; state: 'running' | 'stopped' | 'expired' | 'failed';
  approval: 'not-supplied' | 'expired' | 'schedule-changed' | 'matches';
  sessions: {meetingId: string; startUtc: string; endUtc: string; timeZone: string; lastSyncedAt: string; nextAuditAt: string; syncState: string}[];
}
type Monitoring = {deadline: string; expected?: {deadline: string; starts: {meetingId: string; startUtc: string}[]}};
export interface PilotStatus {monitoring?: MonitoringStatus; stage: 'read' | 'send'; prepared: boolean; running: boolean; stopped: boolean; failures: number; lastReadFailure?: ReadFailure; delivery?: DeliveryCounts}
export interface ProviderTestResult {state: 'confirmed' | 'recorded' | 'uncertain' | 'refused'; registered: 0 | 1; rooms: 0 | 2; unchanged: boolean; readOnly: boolean}
export interface ProviderPreflightResult {
  state: 'ready' | 'refused';
  phase: 'approval' | 'grant' | 'state-directory' | 'meeting-read' | 'breakout-shape' | 'breakout-conflict' | 'registrant-list' | 'registrant-witness' | 'session-read' | 'complete';
  category: 'ready' | 'invalid-approval' | 'unavailable' | 'invalid-grant' | 'invalid-state-path' | 'existing-evidence' | 'missing-breakout' | 'missing-rooms' | 'unrepresented-fields' | 'invalid-shape' | 'name-conflict' | 'member-conflict' | 'invalid-registrants' | 'existing-recipient' | 'ambiguous-original' | 'nonapproved-original' | 'invalid-personal-link' | 'ambiguous-session';
}
type ProviderPreflightTrace = Pick<ProviderPreflightResult, 'phase' | 'category'>;
export interface OperatorPilotHost {
  providerPreflight(): Promise<ProviderPreflightResult>;
  providerTest(): Promise<ProviderTestResult>;
  readonly port: number;
  discover(input: DiscoverySelection): Promise<{meetings: DiscoveredMeeting[]}>;
  read(): Promise<{imported: number; reconciled: number; disabled: number; preview: number}>;
  prepareDelivery(input?: {applyApprovedCohort?: boolean}): Promise<{state: 'prepared' | 'refused' | 'partial'; changed: number}>;
  startDelivery(): Promise<void>;
  status(): PilotStatus | Promise<PilotStatus>;
  begin(): Promise<{connectionId: string; authorizationUrl: string}>;
  stop(): Promise<void>;
}
export interface LiveDatasetFactory {(config: FusekiStoreConfig & {readonly dataRoot: string}): IDataset}
export interface OperatorPilotHostOptions {
  readonly profilePath: string;
  readonly port?: number;
  readonly signal?: AbortSignal;
  readonly stdin?: Readable;
  readonly fetch?: typeof fetch;
  readonly dataset?: LiveDatasetFactory;
  readonly setupBarrier?: Promise<void>;
  readonly stopRuntime?: (runtime: ReadySessionRuntime) => Promise<void>;
}

class OperatorFusekiStore extends FusekiStore {
  constructor(private readonly root: string, config: FusekiStoreConfig) { super(config); }
  override dataRoot(): string { return this.root; }
}
function refuse(): never { throw new Error(LIVE_PROFILE_REFUSED); }
function hostRefused(): never { throw new Error(LIVE_HOST_REFUSED); }
function denied(): never { throw new SessionMainAccessError(); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...keys, ...optional]);
  if (Object.keys(value).some(key => !allowed.has(key)) || keys.some(key => !Object.hasOwn(value, key))) refuse();
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) refuse();
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) refuse();
  return value;
}
function webUrl(value: unknown, https: boolean): string {
  const raw = text(value);
  let url: URL;
  try { url = new URL(raw); } catch { refuse(); }
  if ((https ? url.protocol !== 'https:' : !['https:', 'http:'].includes(url.protocol)) || url.username || url.password || url.search || url.hash) refuse();
  return raw;
}
function reference(value: unknown): string {
  const raw = text(value);
  if (!/^[A-Z][A-Z0-9_]*$/.test(raw)) refuse();
  return raw;
}
async function readProtected(path: string, maxBytes = MAX_BYTES): Promise<string> {
  if (typeof path !== 'string' || !path.startsWith('/')) refuse();
  let listed;
  try { listed = await lstat(path); } catch { refuse(); }
  const uid = process.getuid?.();
  if (!listed.isFile() || listed.isSymbolicLink() || listed.uid !== uid || (listed.mode & 0o777) !== 0o600 || listed.size <= 0 || listed.size > maxBytes) refuse();
  const handle = await open(path, 'r');
  try {
    const current = await handle.stat();
    if (current.dev !== listed.dev || current.ino !== listed.ino || !current.isFile() || current.uid !== listed.uid || (current.mode & 0o777) !== 0o600 || current.size !== listed.size) refuse();
    const bytes = Buffer.alloc(current.size);
    if ((await handle.read(bytes, 0, current.size, 0)).bytesRead !== current.size) refuse();
    return bytes.toString('utf8');
  } catch (error) {
    if (error instanceof Error && error.message === LIVE_PROFILE_REFUSED) throw error;
    refuse();
  } finally { await handle.close(); }
}
function decodeKey(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) refuse();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) refuse();
  return Uint8Array.from(bytes);
}
function copyTemplates(value: unknown): NotificationTemplateDefinition[] {
  if (!Array.isArray(value) || value.length === 0) refuse();
  const templates = value.map(item => {
    const template = record(item);
    exact(template, ['key', 'version', 'locales']);
    text(template.key); text(template.version);
    const locales = record(template.locales);
    if (Object.keys(locales).length === 0) refuse();
    for (const locale of Object.values(locales)) {
      const body = record(locale);
      if (typeof body.title !== 'string' || typeof body.text !== 'string' || !Array.isArray(body.requiredVariables)) refuse();
    }
    return structuredClone(template) as unknown as NotificationTemplateDefinition;
  });
  new NotificationTemplates(templates);
  return templates;
}
function copyPolicy(value: unknown, templates: readonly NotificationTemplateDefinition[]): ReminderPolicyWrite {
  const policy = record(value);
  exact(policy, ['enabled', 'offsetsMinutes', 'channels', 'reminderTemplate', 'changeTemplate', 'notifyChanges', 'lateGraceMinutes', 'expiryMinutesAfterStart', 'staleData']);
  if (typeof policy.enabled !== 'boolean' || typeof policy.notifyChanges !== 'boolean' || !Array.isArray(policy.offsetsMinutes) || policy.offsetsMinutes.some(item => typeof item !== 'number') || !Array.isArray(policy.channels) || policy.channels.some(item => typeof item !== 'string') || typeof policy.lateGraceMinutes !== 'number' || typeof policy.expiryMinutesAfterStart !== 'number' || (policy.staleData !== 'suppress' && policy.staleData !== 'last-known')) refuse();
  const one = (input: unknown) => { const template = record(input); exact(template, ['key', 'version']); return {key: text(template.key), version: text(template.version)}; };
  const copied: ReminderPolicyWrite = {enabled: policy.enabled, offsetsMinutes: [...policy.offsetsMinutes], channels: [...policy.channels], reminderTemplate: one(policy.reminderTemplate), changeTemplate: one(policy.changeTemplate), notifyChanges: policy.notifyChanges, lateGraceMinutes: policy.lateGraceMinutes, expiryMinutesAfterStart: policy.expiryMinutesAfterStart, staleData: policy.staleData};
  if (![copied.reminderTemplate, copied.changeTemplate].every(item => templates.some(template => template.key === item.key && template.version === item.version))) refuse();
  try { validateReminderPolicy({...copied, revision: 'pending'}); } catch { refuse(); }
  return copied;
}
function copyAudience(value: unknown): ProviderAudienceSelection {
  const audience = record(value);
  exact(audience, ['source', 'enabled', 'revision']);
  if (audience.source !== 'provider-registry' || typeof audience.enabled !== 'boolean') refuse();
  return {source: 'provider-registry', enabled: audience.enabled, revision: text(audience.revision)};
}
interface SecretFile {readonly values: ReadonlyMap<string, string>; readonly webhookReference: string}
function parseSecrets(raw: string): SecretFile {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { refuse(); }
  const body = record(parsed);
  exact(body, ['values', 'registry']);
  const registry = record(body.registry);
  exact(registry, ['webhook']);
  const webhook = record(registry.webhook);
  exact(webhook, ['reference']);
  const webhookReference = reference(webhook.reference);
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(record(body.values))) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || value.length === 0) refuse();
    values.set(key, value);
  }
  if (!values.has(webhookReference)) refuse();
  return {values, webhookReference};
}
function senderOf(value: unknown): {address: string; name?: string} {
  const sender = record(value);
  exact(sender, ['address'], ['name']);
  return {address: text(sender.address), ...(sender.name === undefined ? {} : {name: text(sender.name)})};
}

const lifetimes = new WeakMap<Capture, {owned: boolean; delivery: boolean; maintenance: boolean}>();
function freezeDto<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDto(child);
    Object.freeze(value);
  }
  return value;
}
class Capture implements LiveProfileCapture {
  readonly stage: 'read' | 'send';
  readonly runtime: LiveProfileRuntime;
  readonly operator: AuthorizedMainContext;
  readonly operatorActorId: string;
  readonly connectionKey: string;
  readonly keyId: string;
  readonly selectedMeetingIds: readonly string[];
  #availableSecretNames: ReadonlySet<string>;
  get availableSecretNames(): ReadonlySet<string> { return new Set(this.#availableSecretNames); }
  readonly resolvedReferences: readonly string[];
  resolverCalls = 0;
  readonly configuration: SessionStartupConfiguration;
  readonly email: {providerAccountId: string; endpoint: string; sender: {address: string; name?: string}; replyTo?: readonly {address: string; name?: string}[]; authorizationRef: string};
  readonly templates: readonly NotificationTemplateDefinition[];
  readonly limits: {requestMs: number; streamMs: number; authorizationIntervalMs: number; maxBodyBytes: number};
  readonly automation: {auditLoopMs: number; pollMs: number};
  readonly oauthStateLifetimeMs: number;
  readonly endpoint: string;
  readonly dataRoot: string;
  readonly defaultGraph: string;
  readonly mainBranchId: string;
  readonly executionBranchId: string;
  readonly usernameRef: string;
  readonly passwordRef: string;
  readonly audience: ProviderAudienceSelection;
  readonly reminderPolicy: ReminderPolicyWrite;
  readonly deliveryApproval?: {runId: string; envelope: string; statePath: string; deadline: string; sendAt?: string};
  readonly deliveryContinuation?: {envelope: string; statePath: string; deadline: string};
  readonly monitoring?: Monitoring;
  readonly providerCapabilityTest?: {runId: string; envelope: string; statePath: string; deadline: string};
  readonly deliveryNatural?: {runId: string; envelope: string; statePath: string; deadline: string};
  #secrets: ReadonlyMap<string, string>;
  #keyBytes: Uint8Array;
  get owned(): boolean { return lifetimes.get(this)?.owned === true; }
  toJSON() { return {kind: 'operator-pilot-profile'}; }
  [inspect.custom]() { return 'OperatorPilotProfile'; }
  constructor(raw: string, secrets: SecretFile) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { refuse(); }
    const body = record(parsed);
    exact(body, ['version', 'runtime', 'operatorActorId', 'connectionKey', 'privateStore', 'configuration', 'keyId', 'email', 'selectedMeetingIds', 'audience', 'reminderPolicy', 'templates', 'limits', 'automation', 'oauthStateLifetimeMs', 'secretsFile'], ['stage', 'deliveryApproval', 'deliveryContinuation', 'deliveryNatural', 'monitoring', 'providerCapabilityTest']);
    if (body.version !== 1 || (body.stage !== undefined && body.stage !== 'read' && body.stage !== 'send')) refuse();
    this.stage = body.stage === 'send' ? 'send' : 'read';
    if (body.deliveryApproval !== undefined) {
      const approval = record(body.deliveryApproval);
      exact(approval, ['runId', 'envelope', 'statePath', 'deadline'], ['sendAt']);
      const deadline = text(approval.deadline), statePath = text(approval.statePath);
      if (!Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline || !statePath.startsWith('/')) refuse();
      const sendAt = approval.sendAt === undefined ? undefined : text(approval.sendAt);
      if (sendAt !== undefined && (!Number.isFinite(Date.parse(sendAt)) || new Date(sendAt).toISOString() !== sendAt || Date.parse(sendAt) % 60000 !== 0 || Date.parse(deadline) !== Date.parse(sendAt) + 300000)) refuse();
      this.deliveryApproval = Object.freeze({runId: text(approval.runId), envelope: text(approval.envelope), statePath, deadline, ...(sendAt ? {sendAt} : {})});
    }
    if (body.deliveryContinuation !== undefined) {
      const next = record(body.deliveryContinuation); exact(next, ['envelope', 'statePath', 'deadline']);
      const deadline = text(next.deadline), statePath = text(next.statePath);
      if (!this.deliveryApproval?.sendAt || !statePath.startsWith('/') || statePath === this.deliveryApproval.statePath || !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline) refuse();
      this.deliveryContinuation = Object.freeze({envelope: text(next.envelope), statePath, deadline});
    }
    if (body.deliveryNatural !== undefined) {
      const next = record(body.deliveryNatural); exact(next, ['runId', 'envelope', 'statePath', 'deadline']);
      const deadline = text(next.deadline), statePath = text(next.statePath);
      if (this.deliveryApproval || this.deliveryContinuation || this.stage !== 'send' || !statePath.startsWith('/') || !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline) refuse();
      this.deliveryNatural = Object.freeze({runId: text(next.runId), envelope: text(next.envelope), statePath, deadline});
    }
    if (body.providerCapabilityTest !== undefined) {
      const value = record(body.providerCapabilityTest); exact(value, ['runId', 'envelope', 'statePath', 'deadline']);
      const deadline = text(value.deadline), statePath = text(value.statePath);
      if (this.stage !== 'read' || this.deliveryApproval || this.deliveryContinuation || this.deliveryNatural || body.monitoring !== undefined || !statePath.startsWith('/') || !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline || Date.parse(deadline) <= Date.now()) refuse();
      this.providerCapabilityTest = Object.freeze({runId: text(value.runId), envelope: text(value.envelope), statePath, deadline});
    }
    const runtime = record(body.runtime);
    exact(runtime, ['organizationId', 'applicationId', 'environmentId', 'branchId', 'datasetConnectionId', 'automationActorId']);
    if (runtime.branchId !== 'main') refuse();
    this.runtime = Object.freeze({organizationId: text(runtime.organizationId), applicationId: text(runtime.applicationId), environmentId: text(runtime.environmentId), branchId: 'main', datasetConnectionId: text(runtime.datasetConnectionId), automationActorId: text(runtime.automationActorId)});
    this.operatorActorId = text(body.operatorActorId);
    if (this.operatorActorId === this.runtime.automationActorId) refuse();
    this.operator = Object.freeze({...this.runtime, actorId: this.operatorActorId});
    this.connectionKey = text(body.connectionKey);
    const store = record(body.privateStore);
    exact(store, ['endpoint', 'dataRoot', 'defaultGraph', 'mainBranchId', 'executionBranchId', 'usernameRef', 'passwordRef']);
    this.mainBranchId = text(store.mainBranchId);
    this.executionBranchId = text(store.executionBranchId);
    if (this.mainBranchId !== this.executionBranchId || typeof store.defaultGraph !== 'string') refuse();
    this.endpoint = webUrl(store.endpoint, false);
    this.dataRoot = webUrl(store.dataRoot, false);
    this.defaultGraph = store.defaultGraph;
    this.usernameRef = reference(store.usernameRef);
    this.passwordRef = reference(store.passwordRef);
    this.keyId = text(body.keyId);
    const email = record(body.email);
    exact(email, ['providerAccountId', 'endpoint', 'sender', 'authorizationRef'], ['replyTo']);
    const replyTo = email.replyTo === undefined ? undefined : (Array.isArray(email.replyTo) ? email.replyTo.map(senderOf) : refuse());
    this.email = {providerAccountId: text(email.providerAccountId), endpoint: webUrl(email.endpoint, true), sender: senderOf(email.sender), authorizationRef: reference(email.authorizationRef), ...(replyTo ? {replyTo} : {})};
    if (!Array.isArray(body.selectedMeetingIds) || body.selectedMeetingIds.some(item => typeof item !== 'string' || item.trim() === '')) refuse();
    this.selectedMeetingIds = Object.freeze([...body.selectedMeetingIds]);
    if (body.monitoring !== undefined) {
      const monitor = record(body.monitoring); exact(monitor, ['deadline'], ['expected']);
      const instant = (value: unknown) => { const v = text(value); if (!Number.isFinite(Date.parse(v)) || new Date(v).toISOString() !== v) refuse(); return v; };
      const deadline = instant(monitor.deadline);
      if (this.stage !== 'read' || this.deliveryApproval || this.deliveryContinuation || this.deliveryNatural || Date.parse(deadline) <= Date.now() || Date.parse(deadline) > Date.now() + 86400000 || this.selectedMeetingIds.length !== 2 || new Set(this.selectedMeetingIds).size !== 2 || this.selectedMeetingIds.some(id => !/^[0-9]+$/.test(id)) || secrets.values.has(this.email.authorizationRef)) refuse();
      let expected: Monitoring['expected'];
      if (monitor.expected !== undefined) {
        const e = record(monitor.expected); exact(e, ['deadline', 'starts']);
        if (!Array.isArray(e.starts) || e.starts.length !== 2) refuse();
        const starts = e.starts.map(value => { const row = record(value); exact(row, ['meetingId', 'startUtc']); return {meetingId: text(row.meetingId), startUtc: instant(row.startUtc)}; });
        if (new Set(starts.map(row => row.meetingId)).size !== 2 || starts.some(row => !this.selectedMeetingIds.includes(row.meetingId))) refuse();
        expected = {deadline: instant(e.deadline), starts};
      }
      this.monitoring = freezeDto({deadline, ...(expected ? {expected} : {})});
    }
    if (this.providerCapabilityTest && secrets.values.has(this.email.authorizationRef)) refuse();
    this.templates = copyTemplates(body.templates);
    const audience = copyAudience(body.audience);
    this.audience = audience;
    this.reminderPolicy = copyPolicy(body.reminderPolicy, this.templates);
    if (this.stage === 'send' && (this.selectedMeetingIds.length === 0 || audience.enabled !== true)) refuse();
    const limits = record(body.limits);
    exact(limits, ['requestMs', 'streamMs', 'authorizationIntervalMs', 'maxBodyBytes']);
    this.limits = Object.freeze({requestMs: positive(limits.requestMs), streamMs: positive(limits.streamMs), authorizationIntervalMs: positive(limits.authorizationIntervalMs), maxBodyBytes: positive(limits.maxBodyBytes)});
    const automation = record(body.automation);
    exact(automation, ['auditLoopMs', 'pollMs']);
    this.automation = Object.freeze({auditLoopMs: positive(automation.auditLoopMs), pollMs: positive(automation.pollMs)});
    this.oauthStateLifetimeMs = positive(body.oauthStateLifetimeMs);
    if (typeof body.secretsFile !== 'string' || !body.secretsFile.startsWith('/')) refuse();
    this.#availableSecretNames = new Set(secrets.values.keys());
    const credentialRefs = record(record(record(body.configuration).zoom).credentialRefs);
    const clientSecret = reference(credentialRefs.clientSecret);
    const encryptionKey = reference(credentialRefs.credentialEncryptionKey);
    if (reference(credentialRefs.webhookSecret) !== secrets.webhookReference || [clientSecret, encryptionKey, this.usernameRef, this.passwordRef].includes(secrets.webhookReference)) refuse();
    const purposeRefs = [this.usernameRef, this.passwordRef, clientSecret, encryptionKey, secrets.webhookReference, this.email.authorizationRef];
    if (new Set(purposeRefs).size !== purposeRefs.length) refuse();
    const names = [this.usernameRef, this.passwordRef, clientSecret, encryptionKey];
    if (this.stage === 'send') names.push(this.email.authorizationRef);
    const resolved: string[] = [];
    const chosen = new Map<string, string>();
    for (const name of names) {
      const value = secrets.values.get(name);
      if (value === undefined) refuse();
      this.resolverCalls += 1;
      chosen.set(name, value);
      resolved.push(name);
    }
    const configuration = record(body.configuration), zoom = record(configuration.zoom);
    if (!Array.isArray(zoom.scopes) || zoom.scopes.some(scope => typeof scope !== 'string' || !scope.trim())) refuse();
    text(record(configuration.providerRegistry).locale);
    const startup = structuredClone(configuration) as unknown as SessionStartupConfiguration;
    if (this.stage === 'read' && startup.channels) delete startup.channels.email;
    if (!validateSessionConfiguration(startup, this.runtime, this.availableSecretNames).ok) refuse();
    this.configuration = startup;
    this.#secrets = chosen;
    this.#keyBytes = decodeKey(chosen.get(encryptionKey)!);
    this.resolvedReferences = Object.freeze(resolved);
    lifetimes.set(this, {owned: true, delivery: false, maintenance: false});
    for (const key of Object.keys(this)) {
      const value: unknown = Reflect.get(this, key);
      freezeDto(value);
      Object.defineProperty(this, key, {enumerable: false, writable: false, configurable: false});
    }
    Object.freeze(this);
  }
  readPersistentKey(id: string): Uint8Array {
    if (!this.owned || id !== this.keyId) throw new Error(LIVE_PROFILE_REFUSED);
    return Uint8Array.from(this.#keyBytes);
  }
  secret(name: string): string {
    const value = this.#secrets.get(name);
    if (value === undefined) throw new Error(LIVE_PROFILE_REFUSED);
    return value;
  }
}

export async function loadLiveProfile(profilePath: string): Promise<LiveProfileCapture> {
  try {
    const raw = await readProtected(profilePath);
    const parsed: unknown = JSON.parse(raw);
    const secretsFile = record(parsed).secretsFile;
    if (typeof secretsFile !== 'string') refuse();
    return new Capture(raw, parseSecrets(await readProtected(secretsFile)));
  } catch { throw new Error(LIVE_PROFILE_REFUSED); }
}

function openDataset(capture: Capture, factory: LiveDatasetFactory | undefined): {dataset: IDataset; routes: string} {
  const credentials = {type: 'basic' as const, username: capture.secret(capture.usernameRef), password: capture.secret(capture.passwordRef)};
  const config = {endpoint: capture.endpoint, defaultGraph: capture.defaultGraph, credentials, dataRoot: capture.dataRoot};
  const dataset = factory ? factory(config) : new OperatorFusekiStore(capture.dataRoot, config);
  const root = capture.dataRoot.replace(/\/+$/, '');
  setShapeGraphs(dataset, Object.fromEntries([...sessionsModelShapes.map(shape => [shape.shape.id, root + '/graph/sessions']), ...notificationsModelShapes.map(shape => [shape.shape.id, root + '/graph/notifications'])]));
  if (typeof dataset.dataRoot === 'function' && dataset.dataRoot() !== capture.dataRoot) refuse();
  return {dataset, routes: JSON.stringify(getShapeGraphs(dataset))};
}

export function createFusekiMainSessionBinding(capture: LiveProfileCapture): MainSessionBinding {
  const live = capture instanceof Capture ? capture : hostRefused();
  const opened = openDataset(live, undefined);
  return bind(live, opened.dataset, opened.routes);
}

function bind(capture: Capture, dataset: IDataset, routes: string): MainSessionBinding {
  const sameActor = (actorId: string) => actorId === capture.operatorActorId || actorId === capture.runtime.automationActorId;
  const exactMain = (ctx: RuntimeContext): ctx is AuthorizedMainContext => ctx.branchId === 'main' && ctx.organizationId === capture.runtime.organizationId && ctx.applicationId === capture.runtime.applicationId && ctx.environmentId === capture.runtime.environmentId;
  const physical = () => capture.owned && binding.dataset === dataset && binding.mainBranchId === capture.mainBranchId && binding.executionBranchId === capture.executionBranchId && binding.graphRouting === 'host' && dataset.dataRoot?.() === capture.dataRoot && JSON.stringify(getShapeGraphs(dataset)) === routes;
  const admit = async (ctx: RuntimeContext) => { if (!sameActor(ctx.actorId) || !exactMain(ctx) || !physical() || (ctx.actorId === capture.runtime.automationActorId && lifetimes.get(capture)?.delivery !== true && !(lifetimes.get(capture)?.maintenance === true && capture.monitoring && Date.now() < Date.parse(capture.monitoring.deadline)))) denied(); };
  const binding: MainSessionBinding = {dataset, dataRoot: capture.dataRoot, graphRouting: 'host', scope: {organizationId: capture.runtime.organizationId, applicationId: capture.runtime.applicationId, environmentId: capture.runtime.environmentId, branchId: 'main'}, mainBranchId: capture.mainBranchId, executionBranchId: capture.executionBranchId, automationActorId: capture.runtime.automationActorId, authorize: async (ctx, _operation) => { await admit(ctx); }, verifyPrivateAccess: admit};
  return binding;
}

function channelHttp(fetchImpl: typeof fetch): ChannelHttp {
  return async request => {
    try {
      const response = await fetchImpl(request.url, {method: request.method, headers: {...request.headers}, body: JSON.stringify(request.body), ...(request.signal !== undefined ? {signal: request.signal} : {})});
      const textBody = await response.text();
      let body: unknown = textBody;
      try { body = JSON.parse(textBody); } catch { body = textBody; }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      return {status: response.status, body, headers};
    } catch { throw new Error(EMAIL_TRANSPORT_REFUSED); }
  };
}

export async function startOperatorPilotHost(options: OperatorPilotHostOptions): Promise<OperatorPilotHost> {
  if (options.port !== undefined && (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535)) hostRefused();
  const input = options.stdin;
  const inputTerminated = () => input !== undefined && (input.readableEnded || input.closed || input.destroyed || input.errored !== null);
  let abandoned = options.signal?.aborted === true || inputTerminated();
  let server: Server | undefined;
  let runtime: ReadySessionRuntime | undefined;
  let capture: Capture | undefined;
  let stopping: Promise<void> | undefined;
  let monitorTimer: ReturnType<typeof setTimeout> | undefined;
  let monitorFailed = false;
  let finishSetup = () => {};
  const setupDone = new Promise<void>(resolve => { finishSetup = resolve; });
  const faults: {operation: string; code: string}[] = [];
  const closeListener = () => new Promise<void>((resolve, reject) => {
    if (!server) return resolve();
    server.close(error => error ? reject(error) : resolve());
  });
  const stopLifetime = (): Promise<void> => {
    if (stopping) return stopping;
    abandoned = true;
    if (monitorTimer) clearTimeout(monitorTimer);
    if (capture) { const life = lifetimes.get(capture); if (life) { life.owned = false; life.delivery = false; life.maintenance = false; } }
    stopping = (async () => {
      await setupDone;
      if (capture) { const life = lifetimes.get(capture); if (life) { life.owned = false; life.delivery = false; life.maintenance = false; } }
      if (runtime) {
        try { await (options.stopRuntime ?? (value => value.stop()))(runtime); }
        catch { throw new Error(LIVE_HOST_REFUSED); }
      }
      try { await closeListener(); }
      catch { throw new Error(LIVE_HOST_REFUSED); }
      options.signal?.removeEventListener('abort', onAbort);
      input?.off('end', onInputTermination);
      input?.off('close', onInputTermination);
      input?.off('error', onInputTermination);
    })().catch(() => {
      if (capture?.monitoring) monitorFailed = true;
      throw new Error(LIVE_HOST_REFUSED);
    });
    return stopping;
  };
  const onAbort = () => { void stopLifetime().catch(() => undefined); };
  // Error values are deliberately ignored; only the lifetime transition is observable.
  const onInputTermination = () => { void stopLifetime().catch(() => undefined); };
  options.signal?.addEventListener('abort', onAbort);
  input?.on('end', onInputTermination);
  input?.on('close', onInputTermination);
  input?.on('error', onInputTermination);
  // Recheck after subscribing so a terminal event cannot be lost before the first await.
  if (inputTerminated() || options.signal?.aborted) abandoned = true;
  const release = (error: unknown): Error => error instanceof Error && error.message === LIVE_PROFILE_REFUSED ? new Error(LIVE_PROFILE_REFUSED) : new Error(LIVE_HOST_REFUSED);
  let failure: unknown;
  let setupFailed = false;
  try {
    if (abandoned) hostRefused();
    server = createServer();
    // The owned callback listener keeps this executable alive until successful drain.
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(options.port ?? DEFAULT_PORT, '127.0.0.1', () => { server!.off('error', reject); resolve(); });
    });
    await (options.setupBarrier ?? Promise.resolve());
    if (abandoned) hostRefused();
    const loaded = await loadLiveProfile(options.profilePath);
    if (!(loaded instanceof Capture) || abandoned) hostRefused();
    capture = loaded;
    const profile = capture;
    const opened = openDataset(profile, options.dataset);
    const sameStore = () => profile.owned && !abandoned && opened.dataset.dataRoot?.() === profile.dataRoot && JSON.stringify(getShapeGraphs(opened.dataset)) === opened.routes;
    if (!sameStore()) hostRefused();
    try { await syncOntologies(opened.dataset); } catch { hostRefused(); }
    if (!sameStore()) hostRefused();
    try { await syncShapeGraphs(opened.dataset); } catch { hostRefused(); }
    if (!sameStore()) hostRefused();
    const connection: {id: string | undefined} = {id: undefined};
    const binding = bind(profile, opened.dataset, opened.routes);
    const physical = () => sameStore() && binding.dataset === opened.dataset && binding.mainBranchId === profile.mainBranchId && binding.executionBranchId === profile.executionBranchId && binding.graphRouting === 'host';
    const meetings = new Set(profile.selectedMeetingIds);
    const life = lifetimes.get(profile);
    if (!life) hostRefused();
    let verifyDelivery: (ctx: RuntimeContext) => Promise<void> = async () => denied();
    const mailAllowed = () => physical() && profile.stage === 'send' && life.delivery;
    const sendHttp = channelHttp(options.fetch ?? globalThis.fetch);
    const guardedMail: ChannelHttp = request => {
      if (!mailAllowed()) throw new Error(EMAIL_TRANSPORT_REFUSED);
      // The last scoped read may cross the cutoff. Nothing asynchronous separates
      // this final test deadline check from entering the actual mail transport.
      const deadline = profile.deliveryNatural?.deadline ?? profile.deliveryContinuation?.deadline ?? profile.deliveryApproval?.deadline;
      if (!deadline || Date.now() >= Date.parse(deadline) || naturalOverdue()) { latch(); throw new Error(EMAIL_TRANSPORT_REFUSED); }
      return sendHttp(request);
    };
    const mailAuthorization = async () => { if (!mailAllowed()) throw new Error(EMAIL_TRANSPORT_REFUSED); return profile.secret(profile.email.authorizationRef); };
    let inspectProvider: ((input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], response: Response) => Promise<void>) | undefined;
    let guardProvider: ((input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => Promise<void>) | undefined;
    let authorizeCapability: ((operation: MainProviderOperation, target: Readonly<MainProviderTarget>) => Promise<boolean>) | undefined;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const provider: typeof fetch = async (input, init) => {
      try { await guardProvider?.(input, init); const response = await fetchImpl(input, init); await inspectProvider?.(input, init, response); return response; } catch { throw new Error(LIVE_HOST_REFUSED); }
    };
    let observingRead = false;
    let registryFailure: ProviderRegistryDiagnostic | undefined;
    const pilot: OperatorPilot = createOperatorPilot({
      stage: profile.stage,
      maintenanceOnly: profile.monitoring !== undefined,
      binding,
      operator: profile.operator,
      provider,
      allowedOperations: [...ORGANIZER_ALLOWED, ...(profile.providerCapabilityTest ? ['updateSettings' as const] : [])],
      transport: {authorization: mailAuthorization, http: guardedMail},
      options: {
        onProviderRegistryDiagnostic: event => { if (observingRead && !registryFailure) registryFailure = registryObservation(event); },
        configuration: profile.configuration,
        binding,
        runtime: profile.runtime,
        runtimeInstanceId: 'operator-pilot-live',
        isCurrent: () => physical(),
        availableSecretNames: profile.availableSecretNames,
        verifier: {authenticate: async () => denied(), webhook: async () => denied()},
        clock: {now: () => Date.now(), setTimer: (callback, delayMs) => setTimeout(callback, delayMs), clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)},
        limits: profile.limits,
        keyring: {activeKeyId: profile.keyId, readKey: id => profile.readPersistentKey(id)},
        oauth: {stateLifetimeMs: profile.oauthStateLifetimeMs, resolveClientSecret: async () => profile.secret(profile.configuration.zoom.credentialRefs.clientSecret), fetcher: provider},
        authorizeOrganizer: async (ctx, operation) => {
          if (!physical() || ctx.actorId !== profile.operatorActorId || ctx.branchId !== 'main' || !(ORGANIZER_ALLOWED.has(operation) || profile.providerCapabilityTest && operation === 'updateSettings')) denied();
        },
        authorizeProvider: async (ctx, operation: MainProviderOperation, target: Readonly<MainProviderTarget>) => {
          if (!physical() || ctx.branchId !== 'main' || ctx.organizationId !== profile.runtime.organizationId || ctx.applicationId !== profile.runtime.applicationId || ctx.environmentId !== profile.runtime.environmentId) denied();
          if (!connection.id || target.connectionId !== connection.id) denied();
          const meeting = target.providerSessionId !== undefined && meetings.has(target.providerSessionId);
          if (ctx.actorId === profile.runtime.automationActorId) {
            if (!(life.delivery || life.maintenance && profile.monitoring && Date.now() < Date.parse(profile.monitoring.deadline)) || !PROVIDER_AUDIT.has(operation) || !meeting) denied();
            return;
          }
          if (ctx.actorId !== profile.operatorActorId) denied();
          if (!PROVIDER_READ.has(operation) && !await authorizeCapability?.(operation, target)) denied();
          if (PROVIDER_MEETING.has(operation) && !meeting) denied();
          if (operation !== 'listImportable' && target.providerSessionId !== undefined && !meeting) denied();
        },
        registration: {accounts: {current: async () => denied()}, generatedAddresses: {ensure: async () => denied()}, audience: {authorize: async () => denied()}, previewMs: profile.limits.requestMs},
        authorizeNotification: async ctx => { if (!life.delivery || !physical() || ctx.actorId !== profile.runtime.automationActorId || ctx.branchId !== 'main' || ctx.organizationId !== profile.runtime.organizationId || ctx.applicationId !== profile.runtime.applicationId || ctx.environmentId !== profile.runtime.environmentId) denied(); await verifyDelivery(ctx); },
        channels: {repository: {authorizePerson: async () => denied(), privateValue: async () => denied()}, templates: profile.templates, adapters: profile.monitoring || profile.providerCapabilityTest ? [] : [{kind: 'zeptomail', options: {providerAccountId: profile.email.providerAccountId, endpoint: profile.email.endpoint, sender: profile.email.sender, ...(profile.email.replyTo ? {replyTo: profile.email.replyTo} : {}), authorization: mailAuthorization, http: guardedMail}}]},
        automation: {auditLoopMs: profile.automation.auditLoopMs, pollMs: profile.automation.pollMs, onError: () => { faults.push({operation: 'session-maintenance', code: 'failed'}); }},
      },
    });
    if (!physical()) hostRefused();
    const openedRuntime = pilot.open();
    if (openedRuntime.status !== 'ready' || !physical()) hostRefused();
    runtime = openedRuntime;
    if (!physical()) hostRefused();
    const operator = profile.operator;
    const native = <T>(work: (components: ReadySessionRuntime['components']) => Promise<T>) => openedRuntime.runNative(operator, work);
    const existing = await native(c => c.services.grants.connection(operator, profile.connectionKey));
    connection.id = existing?.id ?? await native(async c => c.services.grants.connectionId(operator, profile.connectionKey));
    if (!physical() || !connection.id) hostRefused();
    let prepared = false, running = false, commandActive = false, beginning = false;
    let lastReadFailure: ReadFailure | undefined;
    let pending: {state: string; connectionId: string; claimed: boolean} | undefined;
    const currentConnection = () => { if (!physical() || !connection.id) hostRefused(); return connection.id; };
    const command = async <T>(work: () => Promise<T>): Promise<T> => {
      if (!physical() || commandActive || beginning || pending) hostRefused();
      commandActive = true;
      try { return await work(); } catch { throw new Error(LIVE_HOST_REFUSED); }
      finally { commandActive = false; }
    };
    const overview = () => native(c => c.services.organizer.overview(operator));
    const grantReady = async () => {
      const grant = await native(c => c.services.grants.read(operator, currentConnection()));
      if (grant.state !== 'ready' || !physical()) hostRefused();
    };
    const policyValue = (policy: ReminderPolicyWrite) => JSON.stringify({
      enabled: policy.enabled, offsetsMinutes: [...new Set(policy.offsetsMinutes)].sort((a, b) => a - b),
      channels: [...new Set(policy.channels)].sort(), reminderTemplate: {key: policy.reminderTemplate.key, version: policy.reminderTemplate.version},
      changeTemplate: {key: policy.changeTemplate.key, version: policy.changeTemplate.version}, notifyChanges: policy.notifyChanges,
      lateGraceMinutes: policy.lateGraceMinutes, expiryMinutesAfterStart: policy.expiryMinutesAfterStart, staleData: policy.staleData,
    });
    // Inspect the whole scope, but never change settings belonging to another connection.
    // Conflicting unrelated rows require separate operator resolution; they are not silently disabled.
    const settings = async (apply: boolean, changed: {count: number}): Promise<boolean> => {
      const state = await overview(), selectedId = currentConnection();
      if (!state.connections.some(row => row.id === selectedId && row.providerKind === 'zoom' && row.grantedApplicationIds.includes(operator.applicationId))) hostRefused();
      const selected = state.sessions.filter(row => row.connectionId === selectedId && meetings.has(row.providerSessionId));
      if (selected.length !== meetings.size || new Set(selected.map(row => row.providerSessionId)).size !== meetings.size) hostRefused();
      // Validate unrelated scope before any selected settings writes.
      for (const row of state.connections.filter(row => row.id !== selectedId)) {
        const actual = await native(c => c.services.organizer.getConnectionReminderPolicy(operator, {connectionId: row.id}));
        if (actual.policy?.enabled) hostRefused();
      }
      const selectedSeries = new Set(selected.map(row => row.id));
      for (const row of state.sessions.filter(row => !selectedSeries.has(row.id))) {
        const actual = await native(c => c.services.organizer.getProviderAudience(operator, {sessionId: row.id}));
        if (actual.audience?.enabled) hostRefused();
        const rule = await native(c => c.services.organizer.getSeriesReminderPolicy(operator, {sessionId: row.id}));
        if (rule.policy?.enabled) hostRefused();
      }
      let matches = true;
      for (const row of selected) {
        const desired = profile.audience.enabled;
        const actual = await native(c => c.services.organizer.getProviderAudience(operator, {sessionId: row.id}));
        if ((actual.audience?.enabled ?? false) === desired) continue;
        matches = false;
        if (!apply) continue;
        await native(c => c.services.organizer.setProviderAudience(operator, {sessionId: row.id, expectedRevision: actual.audience?.revision ?? null, enabled: desired}));
        changed.count += 1;
        if (desired) {
          const refreshed = await native(c => c.services.organizer.reconcileProviderRegistrants(operator, {sessionId: row.id}));
          if (refreshed.state !== 'synced') hostRefused();
        }
      }
      for (const row of selected) {
        const actual = await native(c => c.services.organizer.getSeriesReminderPolicy(operator, {sessionId: row.id}));
        if (actual.policy && policyValue(actual.policy) === policyValue(profile.reminderPolicy)) continue;
        matches = false;
        if (!apply) continue;
        await native(c => c.services.organizer.setSeriesReminderPolicy(operator, {sessionId: row.id, expectedRevision: actual.policy?.revision ?? null, policy: profile.reminderPolicy}));
        changed.count += 1;
      }
      if (!physical()) hostRefused();
      return matches;
    };
    // The pin is private, scoped and encrypted. Native notification dispatch already owns
    // the schedule coordinator: its check below performs SELECTs only, never re-enters it.
    const codec = new ZoomPrivateCodec({activeKeyId: profile.keyId, readKey: id => profile.readPersistentKey(id)});
    const approval = profile.deliveryApproval;
    const continuation = profile.deliveryContinuation;
    const natural = profile.deliveryNatural;
    const deliveryDeadline = () => natural?.deadline ?? continuation?.deadline ?? approval?.deadline;
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const purpose = (name: string) => JSON.stringify([name, profile.runtime.organizationId, profile.runtime.applicationId, profile.runtime.environmentId, 'main', profile.connectionKey, natural?.runId ?? approval?.runId]);
    type Pin = {version: 1; snapshot: string; keys: string[]};
    let pin: Pin | undefined, blocked = false;
    let delivery: DeliveryCounts = {expected: 0, accepted: 0, uncertain: 0, failed: 0, attempting: 0, blocked: false};
    const latch = () => { blocked = true; life.delivery = false; prepared = false; delivery = {...delivery, blocked: true}; };
    const admission = async (ctx: RuntimeContext) => { if (!physical()) hostRefused(); await binding.authorize(ctx, 'read'); if (ctx.branchId !== 'main') denied(); await binding.verifyPrivateAccess({...ctx, branchId: 'main'}); };
    const projected = (row: object, fields: string[]) => Object.fromEntries(fields.map(key => [key, Reflect.get(row, key) ?? null]));
    const ordered = (rows: object[], fields: string[]) => rows.map(row => projected(row, fields)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const captureCohort = async (ctx: RuntimeContext, requireSynced = false) => {
      await admission(ctx);
      const sessions = await Session.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      const selected = sessions.filter(row => row.connection?.id === currentConnection() && meetings.has(row.providerSessionId));
      if (selected.length !== 2 || meetings.size !== 2 || new Set(selected.map(row => row.providerSessionId)).size !== 2) hostRefused();
      const ids = new Set(selected.map(row => row.id));
      const occurrences = (await SessionOccurrence.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset)).filter(row => ids.has(row.session?.id));
      const registrants = (await SessionProviderRegistrant.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset)).filter(row => ids.has(row.session?.id));
      const expected = naturalBody ? naturalBody.aAddresses.length + naturalBody.bAddresses.length : 4;
      if (occurrences.length !== 2 || registrants.length !== expected || new Set(registrants.map(row => row.id)).size !== expected) hostRefused();
      for (const session of selected) {
        if (occurrences.filter(row => row.session?.id === session.id).length !== 1 || registrants.filter(row => row.session?.id === session.id).length !== (naturalBody && session.providerSessionId === naturalBody.aMeetingId ? naturalBody.aAddresses.length : 2)) hostRefused();
      }
      for (const row of registrants) if (row.connection?.id !== currentConnection() || row.state !== 'approved' || row.present !== true || typeof row.completedObservationRevision !== 'string' || !/^[0-9a-f]{64}$/.test(row.completedObservationRevision) || !occurrences.some(o => o.id === row.occurrence?.id && o.session?.id === row.session?.id)) hostRefused();
      const people = new Set(registrants.map(row => row.personId));
      const destinations = (await NotificationDestination.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset)).filter(row => people.has(row.personId));
      if (destinations.length !== expected || people.size !== expected) hostRefused();
      for (const row of registrants) {
        const dest = destinations.filter(d => d.personId === row.personId);
        if (dest.length !== 1 || dest[0]!.channel !== 'email' || dest[0]!.enabled !== true || dest[0]!.verified !== true || dest[0]!.permission !== 'granted' || dest[0]!.revokedAt != null || dest[0]!.privateDestinationReference !== 'urn:linked:sessions:provider-registry:email:v1:' + row.aliasId) hostRefused();
      }
      const registrations = (await SessionRegistration.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset)).filter(row => occurrences.some(o => o.id === row.occurrence?.id));
      const audiences = await SessionReminderAudience.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      const policies = await SessionReminderPolicy.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      if (audiences.some(row => row.enabled === true && !ids.has(row.session?.id)) ||
          policies.some(row => row.enabled === true && (row.connection?.id !== currentConnection() || (row.session && !ids.has(row.session.id))))) hostRefused();
      const selectedPolicies = policies.filter(row => row.session && ids.has(row.session.id));
      if (new Set(selectedPolicies.map(row => row.session?.id)).size !== selectedPolicies.length) hostRefused();
      const selectedAudiences = audiences.filter(row => ids.has(row.session?.id));
      if (selectedAudiences.length !== 2 || selectedAudiences.some(row => row.enabled !== true || row.audienceSource !== 'provider-registry' || (requireSynced && row.health !== 'synced') || !(row.lastCompleteAt instanceof Date) || !Number.isFinite(row.lastCompleteAt.getTime()) || !row.coverageRevision)) hostRefused();
      const snapshot = JSON.stringify([
        {policy: profile.reminderPolicy, templates: profile.templates, email: profile.email, sendAt: approval?.sendAt ?? null, deadline: approval?.deadline ?? null},
        ordered(selected, ['id', 'connection', 'providerSessionId', 'providerRegistrationMode', 'title']),
        ordered(occurrences, ['id', 'session', 'startUtc', 'endUtc', 'timezone', 'state', 'scheduleRevision', 'providerOccurrenceId']),
        ordered(registrants, ['id', 'connection', 'session', 'occurrence', 'providerRegistrantId', 'providerAccountId', 'personId', 'aliasId', 'revision', 'dataRevision', 'state', 'present', 'completedObservationRevision', 'encryptedRegistrant']),
        ordered(destinations, ['id', 'personId', 'channel', 'privateDestinationReference', 'enabled', 'verified', 'permission', 'locale', 'platform', 'revokedAt']),
        ordered(registrations, ['id', 'occurrence', 'personId', 'state', 'revision', 'destinationId']),
        ordered(selectedAudiences, ['id', 'session', 'enabled', 'revision', 'coverageRevision', 'health']),
        ordered(selectedPolicies, ['id', 'connection', 'session', 'enabled', 'revision', 'offsetsMinutes', 'channels', 'reminderTemplateKey', 'reminderTemplateVersion', 'changeTemplateKey', 'changeTemplateVersion', 'notifyChanges', 'lateGraceMinutes', 'expiryMinutesAfterStart', 'staleData'])]);
      await admission(ctx);
      return {snapshot, registrants, occurrences};
    };
    const comparable = (snapshot: string, grace = false, selectedPolicies?: ReadonlySet<string>) => {
      const groups: unknown = JSON.parse(snapshot);
      if (!Array.isArray(groups) || groups.length !== 8 || !Array.isArray(groups[6]) || !Array.isArray(groups[7])) hostRefused();
      for (const row of groups[6]) delete record(row).health;
      if (grace) delete record(record(groups[0]).policy).lateGraceMinutes;
      if (selectedPolicies) for (const row of groups[7]) {
        const policy = record(row);
        if (selectedPolicies.has(text(policy.id))) { delete policy.lateGraceMinutes; delete policy.revision; }
      }
      return JSON.stringify(groups);
    };
    let continued: {original: Pin; originalHash: string; policyIds: ReadonlySet<string>; saved?: Pin & {originalPinSha256: string; approvalSha256: string}} | undefined;
    const loadContinuation = async () => {
      if (!continuation || !approval?.sendAt) hostRefused();
      const now = Date.now(), until = Date.parse(continuation.deadline);
      if (until <= now || until > now + 300000 || until <= Date.parse(approval.deadline)) hostRefused();
      const encrypted = await readProtected(approval.statePath), originalHash = digest(encrypted);
      const value = record(codec.open(encrypted, purpose('operator-pilot-four-reminder-pin')));
      exact(value, ['version', 'snapshot', 'keys']);
      if (value.version !== 1 || typeof value.snapshot !== 'string' || !Array.isArray(value.keys) || value.keys.length !== 4 || new Set(value.keys.map(text)).size !== 4) hostRefused();
      const original: Pin = {version: 1, snapshot: value.snapshot, keys: value.keys.map(text)};
      const body = record(codec.open(continuation.envelope, purpose('operator-pilot-four-reminder-continuation-approval')));
      exact(body, ['version', 'originalPinSha256', 'sendAt', 'originalDeadline', 'recoveryDeadline', 'lateGraceMinutes', 'keys', 'expectedAccepted', 'expectedUnattempted']);
      const neededGrace = Math.ceil((until - Date.parse(approval.sendAt)) / 60000);
      if (body.version !== 1 || body.originalPinSha256 !== originalHash || body.sendAt !== approval.sendAt || body.originalDeadline !== approval.deadline || body.recoveryDeadline !== continuation.deadline || body.expectedAccepted !== 3 || body.expectedUnattempted !== 1 || body.lateGraceMinutes !== neededGrace || profile.reminderPolicy.lateGraceMinutes !== neededGrace || !Number.isSafeInteger(neededGrace) || neededGrace <= 5 || !Array.isArray(body.keys) || JSON.stringify(body.keys) !== JSON.stringify(original.keys)) hostRefused();
      const groups: unknown = JSON.parse(original.snapshot);
      if (!Array.isArray(groups) || groups.length !== 8 || !Array.isArray(groups[7])) hostRefused();
      const selected = groups[7].map(record).filter(row => record(row.connection).id === currentConnection());
      if (selected.length !== 2 || selected.some(row => typeof row.id !== 'string' || row.lateGraceMinutes !== 5)) hostRefused();
      const policyIds = new Set(selected.map(row => text(row.id)));
      if (policyIds.size !== 2) hostRefused();
      const parent = await lstat(dirname(continuation.statePath));
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) hostRefused();
      let saved: (Pin & {originalPinSha256: string; approvalSha256: string}) | undefined;
      let exists = true;
      try { await lstat(continuation.statePath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else hostRefused(); }
      if (exists) {
        const state = record(codec.open(await readProtected(continuation.statePath), purpose('operator-pilot-four-reminder-continuation-pin')));
        exact(state, ['version', 'snapshot', 'keys', 'originalPinSha256', 'approvalSha256']);
        if (state.version !== 1 || typeof state.snapshot !== 'string' || state.originalPinSha256 !== originalHash || state.approvalSha256 !== digest(continuation.envelope) || JSON.stringify(state.keys) !== JSON.stringify(original.keys)) hostRefused();
        saved = {version: 1, snapshot: state.snapshot, keys: original.keys, originalPinSha256: originalHash, approvalSha256: digest(continuation.envelope)};
      }
      continued = {original, originalHash, policyIds, ...(saved ? {saved} : {})};
      pin = saved ?? original;
      const counts = await native(() => historyCounts(operator));
      if (counts.uncertain || counts.failed || counts.attempting || (counts.accepted !== 3 && !(saved && counts.accepted === 4))) hostRefused();
      return continued;
    };
    const preflightContinuation = async () => {
      const state = await loadContinuation();
      const current = await native(() => captureCohort(operator, true));
      // First continuation may change only the profile's requested grace; graph policy
      // must still be the original exact revision. An existing continuation is immutable.
      if (state.saved ? comparable(current.snapshot) !== comparable(state.saved.snapshot) : comparable(current.snapshot, true) !== comparable(state.original.snapshot, true)) hostRefused();
      await verifyApprovedRecipients(current);
    };
    const historyCounts = async (ctx: RuntimeContext) => {
      const counts: DeliveryCounts = {expected: pin?.keys.length ?? 0, accepted: 0, uncertain: 0, failed: 0, attempting: 0, blocked};
      if (pin) for (const key of pin.keys) {
        const rows = await openedRuntime.components.history.read(ctx, key);
        if (rows.some(row => row.outcome === 'uncertain')) counts.uncertain += 1;
        else if (rows.some(row => row.outcome === 'accepted' || row.outcome === 'delivered')) counts.accepted += 1;
        else if (rows.some(row => row.outcome === 'attempting')) counts.attempting += 1;
        else if (rows.length) counts.failed += 1;
      }
      delivery = counts;
      return counts;
    };
    verifyDelivery = async ctx => {
      try {
        if (!pin || (!approval && !natural) || blocked || Date.now() >= Date.parse(deliveryDeadline()!) || naturalOverdue()) hostRefused();
        const current = await captureCohort(ctx);
        if (natural ? !matchesNatural(current.snapshot) : comparable(current.snapshot) !== comparable(pin.snapshot)) hostRefused();
        const counts = await historyCounts(ctx);
        if (counts.uncertain || counts.failed) hostRefused();
      } catch { latch(); denied(); }
    };
    const verifyApprovedRecipients = async (before: Awaited<ReturnType<typeof captureCohort>>) => {
      if (!approval) hostRefused();
      const approved: unknown = codec.open(approval.envelope, purpose('operator-pilot-four-reminder-approval'));
      const body = record(approved); exact(body, ['version', 'addresses', 'meetingIds', 'deadline'], ['sendAt']);
      if (body.version !== 1 || body.sendAt !== approval.sendAt || body.deadline !== approval.deadline || !Array.isArray(body.addresses) || body.addresses.length !== 2 || !Array.isArray(body.meetingIds) || JSON.stringify([...body.meetingIds].sort()) !== JSON.stringify([...meetings].sort())) hostRefused();
      const addresses = body.addresses.map(text);
      if (new Set(addresses).size !== 2) hostRefused();
      const store = new MainProviderRegistryStore(binding, codec, openedRuntime.components.services.coordinator, async ctx => {
        await admission(ctx); if (ctx.actorId !== operator.actorId) denied();
      });
      const urls = new Set<string>();
      for (const occurrence of before.occurrences) {
        const seen = new Set<string>();
        for (const row of before.registrants.filter(row => row.occurrence.id === occurrence.id)) {
          const value = await native(() => store.open(operator, {id: row.id, personId: row.personId, aliasId: row.aliasId, connectionId: row.connection.id, sessionId: row.session.id, occurrenceId: row.occurrence.id, providerRegistrantId: row.providerRegistrantId}));
          if (!addresses.includes(value.email) || seen.has(value.email) || urls.has(value.joinUrl)) hostRefused();
          seen.add(value.email); urls.add(value.joinUrl);
        }
        if (seen.size !== 2) hostRefused();
      }
      if (urls.size !== 4 || comparable((await native(() => captureCohort(operator, true))).snapshot) !== comparable(before.snapshot)) hostRefused();
    };
    // This test-only ledger follows native keys. Projection runs as the operator,
    // outside the dispatch coordinator; notification authorization below remains SELECT-only.
    type NaturalApproval = {version: 1 | 2; addresses: string[]; aAddresses: string[]; bAddresses: string[]; aMeetingId: string; bMeetingId: string; aStart: string; bInitialStart: string; bRescheduledStart: string; observeBy: string; deadline: string};
    type NaturalLedger = {version: 1 | 2; approvalSha256: string; originalSnapshot: string; snapshot: string; aKeys: string[]; bKeys: string[]; obsoleteBKeys: string[]; acceptedAKeys: string[]; phase: 'initial' | 'rescheduled'};
    let naturalBody: NaturalApproval | undefined, naturalState: NaturalLedger | undefined, naturalBytes: string | undefined;
    let refreshingNatural: Promise<void> | undefined;
    const naturalOverdue = () => !!naturalBody && naturalState?.phase !== 'rescheduled' && Date.now() >= Date.parse(naturalBody.observeBy);
    const iso = (value: unknown) => { const result = text(value); if (!Number.isFinite(Date.parse(result)) || new Date(result).toISOString() !== result || Date.parse(result) % 60000 !== 0) hostRefused(); return result; };
    const naturalKeys = (value: unknown, count: number) => {
      if (!Array.isArray(value) || value.length !== count) hostRefused();
      const keys = Array.from(value, text); if (new Set(keys).size !== count) hostRefused(); return keys;
    };
    const readNaturalApproval = () => {
      if (!natural || blocked || Date.now() >= Date.parse(natural.deadline)) hostRefused();
      const b = record(codec.open(natural.envelope, purpose('operator-pilot-natural-approval')));
      exact(b, ['version', 'addresses', 'aMeetingId', 'bMeetingId', 'leadMinutes', 'aStart', 'bInitialStart', 'bRescheduledStart', 'observeBy', 'deadline', ...(b.version === 2 ? ['aAddresses', 'bAddresses'] : [])]);
      if (b.version !== 1 && b.version !== 2) hostRefused();
      const addresses = naturalKeys(b.addresses, b.version === 2 ? 3 : 2);
      const aAddresses = b.version === 2 ? naturalKeys(b.aAddresses, 3) : [...addresses];
      const bAddresses = b.version === 2 ? naturalKeys(b.bAddresses, 2) : [...addresses];
      if (addresses.some(value => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) || aAddresses.some(value => !addresses.includes(value)) || bAddresses.some(value => !addresses.includes(value))) hostRefused();
      const aMeetingId = text(b.aMeetingId), bMeetingId = text(b.bMeetingId);
      const aStart = iso(b.aStart), bInitialStart = iso(b.bInitialStart), bRescheduledStart = iso(b.bRescheduledStart), observeBy = iso(b.observeBy), deadline = iso(b.deadline);
      const at = Date.parse(aStart);
      if (b.leadMinutes !== 10 || aMeetingId === bMeetingId || meetings.size !== 2 || !meetings.has(aMeetingId) || !meetings.has(bMeetingId) || Date.parse(bInitialStart) !== at + 900000 || Date.parse(bRescheduledStart) !== at + 1800000 || observeBy !== aStart || Date.parse(deadline) !== at + 2100000 || deadline !== natural.deadline || profile.reminderPolicy.offsetsMinutes.length !== 1 || profile.reminderPolicy.offsetsMinutes[0] !== 10 || !profile.reminderPolicy.enabled || profile.reminderPolicy.notifyChanges || JSON.stringify(profile.reminderPolicy.channels) !== '["email"]' || profile.reminderPolicy.lateGraceMinutes !== 5 || profile.reminderPolicy.expiryMinutesAfterStart !== 10 || profile.reminderPolicy.staleData !== 'suppress' || profile.automation.auditLoopMs !== 60000 || profile.automation.pollMs !== 60000) hostRefused();
      naturalBody = {version: b.version, addresses, aAddresses, bAddresses, aMeetingId, bMeetingId, aStart, bInitialStart, bRescheduledStart, observeBy, deadline};
      return naturalBody;
    };
    const naturalRows = (snapshot: string) => {
      const groups: unknown = JSON.parse(snapshot);
      if (!Array.isArray(groups) || groups.length !== 8 || groups.slice(1).some(group => !Array.isArray(group))) hostRefused();
      return groups as [Record<string, unknown>, ...Record<string, unknown>[][]];
    };
    const naturalSchedule = (snapshot: string) => {
      const b = naturalBody; if (!b) hostRefused();
      const groups = naturalRows(snapshot), sessions = groups[1]!, occurrences = groups[2]!;
      const a = sessions.find(row => row.providerSessionId === b.aMeetingId), changed = sessions.find(row => row.providerSessionId === b.bMeetingId);
      if (!a || !changed) hostRefused();
      const occurrence = (session: Record<string, unknown>) => {
        const rows = occurrences.filter(row => record(row.session).id === session.id);
        if (rows.length !== 1) hostRefused(); return rows[0]!;
      };
      const ao = occurrence(a), bo = occurrence(changed);
      if (ao.startUtc !== b.aStart || (bo.startUtc !== b.bInitialStart && bo.startUtc !== b.bRescheduledStart)) hostRefused();
      return {a, b: changed, ao, bo, rescheduled: bo.startUtc === b.bRescheduledStart};
    };
    const naturalComparable = (snapshot: string) => {
      const schedule = naturalSchedule(snapshot), groups = naturalRows(snapshot);
      for (const row of groups[6]!) delete row.health;
      // Only B's approved native schedule evolution is mutable. Contact ciphertext,
      // alias, person, destination, consent, policy and A's schedule remain byte-bound.
      for (const row of groups[2]!) if (row.id === schedule.bo.id) {
        row.endUtc = Date.parse(text(row.endUtc)) - Date.parse(text(row.startUtc));
        delete row.startUtc; delete row.scheduleRevision;
      }
      for (const row of groups[3]!) if (record(row.session).id === schedule.b.id) { delete row.revision; delete row.completedObservationRevision; }
      for (const row of groups[5]!) if (record(row.occurrence).id === schedule.bo.id) delete row.revision;
      for (const row of groups[6]!) if (record(row.session).id === schedule.b.id) delete row.coverageRevision;
      return JSON.stringify(groups);
    };
    const matchesNatural = (snapshot: string) => {
      if (!naturalState) return false;
      const schedule = naturalSchedule(snapshot);
      if (naturalState.phase === 'rescheduled' && !schedule.rescheduled) return false;
      // The transition allowance is consumed by the atomic rotation. Its settled
      // metadata becomes strict on every subsequent dispatch, status and restart.
      return naturalState.phase === 'initial' && schedule.rescheduled
        ? naturalComparable(snapshot) === naturalComparable(naturalState.snapshot)
        : comparable(snapshot) === comparable(naturalState.snapshot);
    };
    const naturalHistory = async (keys: readonly string[]) => native(c => c.services.coordinator.runSchedule([sessionSchedulePath(operator)], async () => {
      const accepted: string[] = [];
      for (const key of keys) {
        const rows = await c.history.read(operator, key);
        if (rows.some(row => row.outcome === 'uncertain' || row.outcome === 'attempting' || row.outcome === 'failed')) hostRefused();
        if (rows.some(row => row.outcome === 'accepted' || row.outcome === 'delivered')) accepted.push(key);
        else if (rows.length) hostRefused();
      }
      return accepted;
    }));
    const saveNatural = async (next: NaturalLedger) => {
      if (!natural || !physical()) hostRefused();
      const parent = await lstat(dirname(natural.statePath));
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) hostRefused();
      const bytes = codec.seal(next, purpose('operator-pilot-natural-ledger'));
      if (Buffer.byteLength(bytes, 'utf8') > NATURAL_LEDGER_MAX_BYTES) hostRefused();
      if (naturalBytes === undefined) {
        const handle = await open(natural.statePath, 'wx', 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      } else {
        if (await readProtected(natural.statePath, NATURAL_LEDGER_MAX_BYTES) !== naturalBytes) hostRefused();
        const temporary = natural.statePath + '.' + randomUUID();
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(bytes); await handle.sync(); await handle.close();
          if (!physical() || await readProtected(natural.statePath, NATURAL_LEDGER_MAX_BYTES) !== naturalBytes) hostRefused();
          await rename(temporary, natural.statePath);
        } finally { await handle.close().catch(() => {}); await unlink(temporary).catch(() => {}); }
      }
      const directory = await open(dirname(natural.statePath), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
      naturalBytes = bytes; naturalState = next;
      pin = {version: 1, snapshot: next.snapshot, keys: [...next.aKeys, ...next.bKeys]};
    };
    const loadNatural = async () => {
      readNaturalApproval(); if (!natural) hostRefused();
      let exists = true;
      try { await lstat(natural.statePath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else hostRefused(); }
      if (!exists) { if (naturalBytes !== undefined) hostRefused(); return; }
      const bytes = await readProtected(natural.statePath, NATURAL_LEDGER_MAX_BYTES), value = record(codec.open(bytes, purpose('operator-pilot-natural-ledger')));
      exact(value, ['version', 'approvalSha256', 'originalSnapshot', 'snapshot', 'aKeys', 'bKeys', 'obsoleteBKeys', 'acceptedAKeys', 'phase']);
      const aCount = naturalBody!.aAddresses.length, total = aCount + 2;
      if (value.version !== naturalBody!.version || value.approvalSha256 !== digest(natural.envelope) || typeof value.originalSnapshot !== 'string' || typeof value.snapshot !== 'string' || (value.phase !== 'initial' && value.phase !== 'rescheduled') || !Array.isArray(value.acceptedAKeys) || value.acceptedAKeys.length > aCount) hostRefused();
      const aKeys = naturalKeys(value.aKeys, aCount), bKeys = naturalKeys(value.bKeys, 2), obsoleteBKeys = naturalKeys(value.obsoleteBKeys, value.phase === 'initial' ? 0 : 2), acceptedAKeys = naturalKeys(value.acceptedAKeys, value.acceptedAKeys.length);
      if (new Set([...aKeys, ...bKeys, ...obsoleteBKeys]).size !== total + obsoleteBKeys.length || acceptedAKeys.some(key => !aKeys.includes(key)) || (value.phase === 'rescheduled' && acceptedAKeys.length !== aCount)) hostRefused();
      if (naturalBytes !== undefined && naturalBytes !== bytes) hostRefused();
      if (naturalSchedule(value.originalSnapshot).rescheduled || naturalSchedule(value.snapshot).rescheduled !== (value.phase === 'rescheduled') || (value.phase === 'initial' ? value.snapshot !== value.originalSnapshot : naturalComparable(value.snapshot) !== naturalComparable(value.originalSnapshot))) hostRefused();
      naturalState = {version: naturalBody!.version, approvalSha256: value.approvalSha256, originalSnapshot: value.originalSnapshot, snapshot: value.snapshot, aKeys, bKeys, obsoleteBKeys, acceptedAKeys, phase: value.phase}; naturalBytes = bytes;
      pin = {version: 1, snapshot: value.snapshot, keys: [...aKeys, ...bKeys]};
    };
    const naturalRecipients = async (before: Awaited<ReturnType<typeof captureCohort>>) => {
      const b = naturalBody; if (!b) hostRefused();
      const store = new MainProviderRegistryStore(binding, codec, openedRuntime.components.services.coordinator, async ctx => { await admission(ctx); if (ctx.actorId !== operator.actorId) denied(); });
      const urls = new Set<string>();
      const schedule = naturalSchedule(before.snapshot);
      for (const occurrence of before.occurrences) {
        const approved = occurrence.id === schedule.ao.id ? b.aAddresses : b.bAddresses;
        const seen = new Set<string>();
        for (const row of before.registrants.filter(row => row.occurrence.id === occurrence.id)) {
          const value = await native(() => store.open(operator, {id: row.id, personId: row.personId, aliasId: row.aliasId, connectionId: row.connection.id, sessionId: row.session.id, occurrenceId: row.occurrence.id, providerRegistrantId: row.providerRegistrantId}));
          if (!approved.includes(value.email) || seen.has(value.email) || urls.has(value.joinUrl)) hostRefused();
          seen.add(value.email); urls.add(value.joinUrl);
        }
        if (seen.size !== approved.length) hostRefused();
      }
      if (urls.size !== b.aAddresses.length + b.bAddresses.length || naturalComparable((await native(() => captureCohort(operator))).snapshot) !== naturalComparable(before.snapshot)) hostRefused();
    };
    const preflightNatural = async () => {
      await loadNatural();
      const before = await native(() => captureCohort(operator, !naturalState));
      const schedule = naturalSchedule(before.snapshot);
      if (naturalState?.phase === 'rescheduled' && !schedule.rescheduled) hostRefused();
      if (!naturalState && (schedule.rescheduled || Date.now() >= Date.parse(naturalBody!.aStart) - 600000)) hostRefused();
      if (naturalState && !matchesNatural(before.snapshot)) hostRefused();
      await naturalRecipients(before);
    };
    const refreshNatural = () => {
      if (refreshingNatural) return refreshingNatural;
      refreshingNatural = (async () => {
        const state = naturalState, b = naturalBody; if (!state || !b || blocked || !physical()) hostRefused();
        const before = await native(() => captureCohort(operator));
        if (!matchesNatural(before.snapshot)) hostRefused();
        const schedule = naturalSchedule(before.snapshot);
        if (state.phase === 'rescheduled' && !schedule.rescheduled) hostRefused();
        const acceptedAKeys = await naturalHistory(state.aKeys);
        if (state.acceptedAKeys.some(key => !acceptedAKeys.includes(key)) || (await naturalHistory(state.obsoleteBKeys)).length) hostRefused();
        // Native projection may omit temporarily unready or already accepted work.
        // It never fetches Zoom. Actual import is performed only by native maintenance.
        const work = await native(c => c.source.read(operator, new Date().toISOString()));
        const aWork = work.filter(item => item.source.id === schedule.ao.id);
        const bWork = work.filter(item => item.source.id === schedule.bo.id);
        if (work.length !== aWork.length + bWork.length || work.some(item => item.channel !== 'email' || !before.registrants.some(row => row.personId === item.recipientId && row.occurrence.id === item.source.id))) hostRefused();
        if (aWork.some(item => !state.aKeys.includes(deliveryKey(item)) || Date.parse(item.dueAt) !== Date.parse(b.aStart) - 600000)) hostRefused();
        let next = {...state, acceptedAKeys};
        if (state.phase === 'initial' && schedule.rescheduled && bWork.length === 2) {
          if (Date.now() >= Date.parse(b.observeBy) || acceptedAKeys.length !== b.aAddresses.length || (await naturalHistory(state.bKeys)).length || bWork.some(item => Date.parse(item.dueAt) !== Date.parse(b.bRescheduledStart) - 600000)) hostRefused();
          const replacement = bWork.map(deliveryKey);
          if (new Set([...state.aKeys, ...state.bKeys, ...replacement]).size !== state.aKeys.length + 4) hostRefused();
          next = {...next, phase: 'rescheduled', snapshot: before.snapshot, bKeys: replacement, obsoleteBKeys: state.bKeys};
        } else if (bWork.some(item => !state.bKeys.includes(deliveryKey(item)))) hostRefused();
        if (next.phase === 'initial' && Date.now() >= Date.parse(b.observeBy)) hostRefused();
        // No derived-field drift may be hidden between projection and the atomic
        // settled-baseline/key commit. Normal health phases alone remain mutable.
        if (comparable((await native(() => captureCohort(operator))).snapshot) !== comparable(before.snapshot)) hostRefused();
        if (JSON.stringify(next) !== JSON.stringify(state)) await saveNatural(next);
        const counts = await native(() => historyCounts(operator));
        if (counts.uncertain || counts.failed || faults.length) hostRefused();
      })().finally(() => { refreshingNatural = undefined; });
      return refreshingNatural;
    };
    const prepareNatural = async () => {
      await preflightNatural();
      if (!natural || !naturalBody || blocked) hostRefused();
      if (!naturalState) {
        const before = await native(() => captureCohort(operator, true)), schedule = naturalSchedule(before.snapshot);
        const work = await native(c => c.source.read(operator, new Date().toISOString()));
        const choose = (id: unknown, start: string) => work.filter(item => item.source.id === id && Date.parse(item.dueAt) === Date.parse(start) - 600000);
        const a = choose(schedule.ao.id, naturalBody.aStart), b = choose(schedule.bo.id, naturalBody.bInitialStart);
        if (work.length !== naturalBody.aAddresses.length + 2 || a.length !== naturalBody.aAddresses.length || b.length !== 2 || work.some(item => item.channel !== 'email' || !before.registrants.some(row => row.personId === item.recipientId && row.occurrence.id === item.source.id))) hostRefused();
        const keys = work.map(deliveryKey); if (new Set(keys).size !== naturalBody.aAddresses.length + 2 || (await naturalHistory(keys)).length) hostRefused();
        if (naturalComparable((await native(() => captureCohort(operator, true))).snapshot) !== naturalComparable(before.snapshot)) hostRefused();
        await saveNatural({version: naturalBody.version, approvalSha256: digest(natural.envelope), originalSnapshot: before.snapshot, snapshot: before.snapshot, aKeys: a.map(deliveryKey), bKeys: b.map(deliveryKey), obsoleteBKeys: [], acceptedAKeys: [], phase: 'initial'});
      }
      await refreshNatural();
    };
    const preparePin = async () => {
      if (natural) { await prepareNatural(); return; }
      if (!approval || blocked || Date.now() >= Date.parse(deliveryDeadline()!) || profile.reminderPolicy.notifyChanges || profile.reminderPolicy.channels.length !== 1 || profile.reminderPolicy.channels[0] !== 'email' || profile.reminderPolicy.offsetsMinutes.length !== (approval.sendAt ? 2 : 1)) hostRefused();
      const before = await native(() => captureCohort(operator, true));
      if (approval.sendAt) {
        const offsets = before.occurrences.map(row => (row.startUtc.getTime() - Date.parse(approval.sendAt!)) / 60000);
        if ((!continuation && profile.reminderPolicy.lateGraceMinutes !== 5) || profile.reminderPolicy.expiryMinutesAfterStart !== 10 || offsets.some(value => !Number.isSafeInteger(value) || value < 0) || new Set(offsets).size !== 2 || JSON.stringify(offsets.sort((a,b)=>a-b)) !== JSON.stringify([...profile.reminderPolicy.offsetsMinutes].sort((a,b)=>a-b))) hostRefused();
      }
      await verifyApprovedRecipients(before);
      if (continuation) {
        const state = continued; if (!state) hostRefused();
        if (comparable(before.snapshot, true, state.policyIds) !== comparable(state.original.snapshot, true, state.policyIds)) hostRefused();
        if (state.saved && comparable(before.snapshot) !== comparable(state.saved.snapshot)) hostRefused();
        pin = state.saved ?? state.original;
        const counts = await native(() => historyCounts(operator));
        if (counts.uncertain || counts.failed || counts.attempting || (counts.accepted !== 3 && !(state.saved && counts.accepted === 4))) hostRefused();
        const pendingKeys: string[] = [];
        for (const key of state.original.keys) {
          const rows = await native(c => c.history.read(operator, key));
          if (!rows.length) pendingKeys.push(key);
          else if (!rows.some(row => row.outcome === 'accepted' || row.outcome === 'delivered') || rows.some(row => row.outcome === 'uncertain')) hostRefused();
        }
        if (pendingKeys.length !== 4 - counts.accepted) hostRefused();
        const projected = await native(c => c.source.read(operator, new Date().toISOString()));
        const due = projected.filter(item => Date.parse(item.dueAt) <= Date.parse(continuation.deadline));
        if (due.length !== pendingKeys.length || due.some(item => item.dueAt !== approval.sendAt || !pendingKeys.includes(deliveryKey(item))) || new Set(due.map(deliveryKey)).size !== pendingKeys.length) hostRefused();
        if (!state.saved) {
          const next = {version: 1 as const, snapshot: before.snapshot, keys: state.original.keys, originalPinSha256: state.originalHash, approvalSha256: digest(continuation.envelope)};
          const file = await open(continuation.statePath, 'wx', 0o600);
          try { await file.writeFile(codec.seal(next, purpose('operator-pilot-four-reminder-continuation-pin'))); await file.sync(); } finally { await file.close(); }
          state.saved = next;
        }
        pin = state.saved;
        return;
      }
      const parent = await lstat(dirname(approval.statePath));
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) hostRefused();
      let exists = true;
      try { await lstat(approval.statePath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else hostRefused(); }
      if (exists) {
        const decoded: unknown = codec.open(await readProtected(approval.statePath), purpose('operator-pilot-four-reminder-pin'));
        const saved = record(decoded); exact(saved, ['version', 'snapshot', 'keys']);
        if (saved.version !== 1 || comparable(text(saved.snapshot)) !== comparable(before.snapshot) || !Array.isArray(saved.keys) || saved.keys.length !== 4 || new Set(saved.keys.map(text)).size !== 4) hostRefused();
        pin = {version: 1, snapshot: before.snapshot, keys: saved.keys.map(text)};
      } else {
        const old = await native(() => DeliveryAttempt.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset));
        if (old.length) hostRefused(); // A missing pin never resets durable delivery evidence.
        const projected = await native(c => c.source.read(operator, new Date().toISOString()));
        const work = approval.sendAt ? projected.filter(item => item.dueAt === approval.sendAt) : projected;
        if (approval.sendAt && projected.some(item => item.dueAt !== approval.sendAt && Date.parse(item.dueAt) <= Date.parse(approval.deadline))) hostRefused();
        if (work.length !== 4 || work.some(item => item.channel !== 'email' || !before.registrants.some(row => row.personId === item.recipientId && row.occurrence.id === item.source.id))) hostRefused();
        const keys = work.map(deliveryKey); if (new Set(keys).size !== 4) hostRefused();
        const next: Pin = {version: 1, snapshot: before.snapshot, keys};
        const file = await open(approval.statePath, 'wx', 0o600);
        try { await file.writeFile(codec.seal(next, purpose('operator-pilot-four-reminder-pin'))); await file.sync(); } finally { await file.close(); }
        pin = next;
      }
      const counts = await native(() => historyCounts(operator));
      if (counts.uncertain || counts.failed || counts.attempting) { latch(); hostRefused(); }
    };
    // One isolated provider proof. It never represents the recipient as an app account.
    async function runProviderTest(): Promise<ProviderTestResult>;
    async function runProviderTest(diagnostic: ProviderPreflightTrace): Promise<ProviderPreflightResult>;
    async function runProviderTest(diagnostic?: ProviderPreflightTrace): Promise<ProviderTestResult | ProviderPreflightResult> {
      const mark = (phase: ProviderPreflightResult['phase'], category: ProviderPreflightResult['category']) => { if (diagnostic) { diagnostic.phase = phase; diagnostic.category = category; } };
      const test = profile.providerCapabilityTest;
      if (!test || profile.stage !== 'read' || running || !physical() || Date.now() >= Date.parse(test.deadline)) hostRefused();
      const aad = (kind: string) => JSON.stringify([kind, profile.runtime.organizationId, profile.runtime.applicationId, profile.runtime.environmentId, 'main', profile.connectionKey, test.runId]);
      const body = record(codec.open(test.envelope, aad('operator-pilot-provider-approval')));
      exact(body, ['version', 'meetingId', 'email', 'displayName', 'rooms', 'deadline', 'statePath'], ['confirmedNoPreassignedRooms']);
      if (Object.hasOwn(body, 'confirmedNoPreassignedRooms') && body.confirmedNoPreassignedRooms !== true) hostRefused();
      const meetingId = text(body.meetingId), email = text(body.email), displayName = text(body.displayName);
      const validEmail = (value: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
      const normalized = (value: string) => value.trim().toLowerCase();
      if (body.version !== 1 || body.deadline !== test.deadline || body.statePath !== test.statePath || !meetings.has(meetingId) || !/^[0-9]+$/.test(meetingId) || !validEmail(email) || !Array.isArray(body.rooms) || body.rooms.length !== 2) hostRefused();
      const approvedRooms = body.rooms.map(value => {
        const room = record(value); exact(room, ['name', 'participants']);
        if (!Array.isArray(room.participants) || room.participants.length !== 1) hostRefused();
        const participant = text(room.participants[0]); if (!validEmail(participant) || normalized(participant) === normalized(email)) hostRefused();
        return {name: text(room.name), participants: [participant]};
      });
      if (new Set(approvedRooms.map(row => row.name)).size !== 2 || new Set(approvedRooms.flatMap(row => row.participants).map(normalized)).size !== 2) hostRefused();
      const connectionId = currentConnection(), ref = {connectionId, providerSessionId: meetingId};
      mark('grant', 'unavailable');
      const grant = await native(c => c.services.grants.read(operator, connectionId));
      const accountId = grant.grant.accountId, hostUserId = grant.grant.hostUserId;
      const scopes = ['meeting:write:registrant:admin', 'meeting:update:meeting:admin'];
      const currentGrant = async () => {
        mark('approval', 'invalid-approval');
        if (!physical() || Date.now() >= Date.parse(test.deadline)) hostRefused();
        mark('grant', 'unavailable');
        const value = await native(c => c.services.grants.read(operator, connectionId));
        mark('grant', 'invalid-grant');
        if (value.state !== 'ready' || value.grant.accountId !== accountId || value.grant.hostUserId !== hostUserId || scopes.some(scope => !value.grant.scopes.includes(scope))) hostRefused();
      };
      await currentGrant();
      mark('state-directory', 'invalid-state-path');
      const parent = await lstat(dirname(test.statePath));
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) hostRefused();
      const approvalHash = digest(test.envelope);
      type Evidence = {version: 1; approvalHash: string; actorId: string; connectionId: string; accountId: string; hostUserId: string; phase: 'prepared' | 'registering' | 'registered' | 'updating' | 'confirmed' | 'uncertain'; beforeIds: string[]; registration?: ProviderRegistration; result?: ProviderTestResult};
      let evidence: Evidence | undefined, savedBytes: string | undefined;
      let exists = true;
      try { await lstat(test.statePath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else hostRefused(); }
      if (exists) {
        if (diagnostic) { mark('state-directory', 'existing-evidence'); hostRefused(); }
        savedBytes = await readProtected(test.statePath);
        const value = record(codec.open(savedBytes, aad('operator-pilot-provider-evidence')));
        exact(value, ['version', 'approvalHash', 'actorId', 'connectionId', 'accountId', 'hostUserId', 'phase', 'beforeIds'], ['registration', 'result']);
        if (value.version !== 1 || value.approvalHash !== approvalHash || value.actorId !== operator.actorId || value.connectionId !== connectionId || value.accountId !== accountId || value.hostUserId !== hostUserId || !['prepared', 'registering', 'registered', 'updating', 'confirmed', 'uncertain'].includes(String(value.phase)) || !Array.isArray(value.beforeIds) || value.beforeIds.some(id => typeof id !== 'string')) hostRefused();
        // Never resume a POST or PATCH from an existing evidence file. Uncertain means read only.
        const seen = await listProofRegistrants();
        const found = seen.filter(row => normalized(row.email) === normalized(email));
        if (value.phase === 'confirmed') {
          const result = record(value.result); exact(result, ['state', 'registered', 'rooms', 'unchanged', 'readOnly']);
          const registration = record(value.registration), registrationRef = record(registration.ref);
          if (result.state !== 'confirmed' || result.registered !== 1 || result.rooms !== 2 || result.unchanged !== true || typeof result.readOnly !== 'boolean' || found.length !== 1 || found[0]!.ref.providerRegistrantId !== registrationRef.providerRegistrantId || found[0]!.email !== registration.email || found[0]!.joinUrl !== registration.joinUrl) hostRefused();
          // The sealed proof is historical; only the new registration was re-read now.
          return {state: 'recorded', registered: 1, rooms: 0, unchanged: false, readOnly: true};
        }
        return {state: 'uncertain', registered: found.length === 1 && !value.beforeIds.includes(found[0]!.ref.providerRegistrantId) ? 1 : 0, rooms: 0, unchanged: false, readOnly: true};
      }
      async function listProofRegistrants(): Promise<ProviderRegistration[]> {
        const all: ProviderRegistration[] = [], cursors = new Set<string>(); let cursor: string | undefined;
        do {
          const page = await native(c => c.services.provider.listRegistrants(operator, ref, cursor));
          all.push(...page.items); cursor = page.nextCursor;
          if (cursor) { if (cursors.has(cursor)) hostRefused(); cursors.add(cursor); }
        } while (cursor);
        mark('registrant-list', 'invalid-registrants');
        if (new Set(all.map(row => row.ref.providerRegistrantId)).size !== all.length || all.some(row => row.ref.connectionId !== connectionId || row.ref.providerSessionId !== meetingId)) hostRefused();
        return all;
      }
      const persist = async () => {
        if (!evidence || !physical()) hostRefused();
        const bytes = codec.seal(evidence, aad('operator-pilot-provider-evidence'));
        if (savedBytes === undefined) {
          const file = await open(test.statePath, 'wx', 0o600);
          try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
        } else {
          if (await readProtected(test.statePath) !== savedBytes) hostRefused();
          const temporary = test.statePath + '.' + randomUUID();
          try {
            const file = await open(temporary, 'wx', 0o600);
            try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
            if (!physical() || await readProtected(test.statePath) !== savedBytes) hostRefused();
            await rename(temporary, test.statePath);
          } finally { await unlink(temporary).catch(() => undefined); }
        }
        const directory = await open(dirname(test.statePath), 'r'); try { await directory.sync(); } finally { await directory.close(); }
        savedBytes = bytes;
      };
      const canonical = (value: unknown): string => {
        const ordered = (item: unknown): unknown => Array.isArray(item) ? item.map(ordered) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => [key, ordered(val)])) : item;
        return JSON.stringify(ordered(value));
      };
      let baseline: Record<string, unknown> | undefined, latest: Record<string, unknown> | undefined;
      let combinedRooms: {name: string; participants: string[]}[] = [];
      let mutation: 'registration' | 'breakouts' | undefined;
      const invariant = (value: Record<string, unknown>) => {
        const settings = {...record(value.settings)}; delete settings.breakout_room;
        return canonical({fields: Object.fromEntries(['id', 'type', 'topic', 'agenda', 'start_time', 'duration', 'timezone', 'recurrence', 'password', 'encrypted_password'].map(key => [key, value[key]])), settings});
      };
      inspectProvider = async (input, init, response) => {
        const url = new URL(String(input));
        if ((init?.method ?? 'GET') !== 'GET' || url.origin !== 'https://api.zoom.us' || url.pathname !== '/v2/meetings/' + meetingId || !response.ok) return;
        const value = record(await response.clone().json());
        if (String(value.id) !== meetingId) hostRefused();
        latest = value;
        if (!baseline) baseline = structuredClone(value);
        else if (invariant(value) !== invariant(baseline)) hostRefused();
      };
      if (!diagnostic) authorizeCapability = async (operation, target) => {
        if (target.connectionId !== connectionId || target.providerSessionId !== meetingId || target.providerOccurrenceId !== undefined || target.providerRegistrantId !== undefined || target.providerInstanceId !== undefined || (operation !== 'register' || mutation !== 'registration') && (operation !== 'update' || mutation !== 'breakouts')) return false;
        await currentGrant(); return true;
      };
      guardProvider = async (input, init) => {
        const url = new URL(String(input)), method = init?.method ?? 'GET';
        if (url.origin === 'https://zoom.us' && url.pathname === '/oauth/token') return;
        if (method === 'GET') return;
        if (diagnostic) hostRefused(); // Read-only entry never authorizes a provider mutation.
        await currentGrant();
        if (url.origin !== 'https://api.zoom.us' || url.search || typeof init?.body !== 'string') hostRefused();
        const posted: unknown = JSON.parse(init.body);
        if (mutation === 'registration' && evidence?.phase === 'registering' && method === 'POST' && url.pathname === '/v2/meetings/' + meetingId + '/registrants') {
          const names = displayName.split(/\s+/);
          if (canonical(posted) !== canonical({email, first_name: names[0], last_name: names.slice(1).join(' ')})) hostRefused();
        } else if (mutation === 'breakouts' && evidence?.phase === 'updating' && method === 'PATCH' && url.pathname === '/v2/meetings/' + meetingId) {
          if (!baseline || !latest || invariant(latest) !== invariant(baseline) || canonical(record(latest.settings).breakout_room) !== canonical(record(baseline.settings).breakout_room) || canonical(posted) !== canonical({settings: {breakout_room: {enable: true, rooms: combinedRooms}}})) hostRefused();
        } else hostRefused();
        if (!physical() || Date.now() >= Date.parse(test.deadline)) hostRefused();
      };
      try {
        mark('meeting-read', 'unavailable');
        const snapshot = await native(c => c.services.provider.read(operator, ref));
        if (!baseline || !latest) hostRefused();
        mark('breakout-shape', 'missing-breakout');
        const breakoutValue = record(baseline.settings).breakout_room;
        if (breakoutValue === undefined || breakoutValue === null) hostRefused();
        mark('breakout-shape', 'invalid-shape'); const breakout = record(breakoutValue);
        mark('breakout-shape', 'unrepresented-fields'); if (Object.keys(breakout).some(key => key !== 'enable' && key !== 'rooms')) hostRefused();
        mark('breakout-shape', 'invalid-shape');
        if (typeof breakout.enable !== 'boolean') hostRefused();
        const hasRooms = Object.hasOwn(breakout, 'rooms');
        mark('breakout-shape', 'missing-rooms');
        // This private test witness is not an API-wide omission default. Keep the raw
        // baseline untouched for the later expected-revision and pre-PATCH checks.
        if (!hasRooms && !(body.confirmedNoPreassignedRooms === true && breakout.enable === false)) hostRefused();
        const roomValues = hasRooms ? breakout.rooms : [];
        mark('breakout-shape', 'invalid-shape');
        if (!Array.isArray(roomValues) || body.confirmedNoPreassignedRooms === true && roomValues.length !== 0) hostRefused();
        const priorRooms = roomValues.map(value => {
          const room = record(value); exact(room, ['name', 'participants']);
          if (!Array.isArray(room.participants) || room.participants.some(value => typeof value !== 'string' || !validEmail(value))) hostRefused();
          return {name: text(room.name), participants: room.participants.map(text)};
        });
        mark('breakout-conflict', 'name-conflict');
        if (new Set(priorRooms.map(row => row.name)).size !== priorRooms.length || approvedRooms.some(row => priorRooms.some(old => old.name === row.name))) hostRefused();
        const assigned = priorRooms.flatMap(room => room.participants).map(normalized);
        mark('breakout-conflict', 'member-conflict');
        if (new Set(assigned).size !== assigned.length || assigned.includes(normalized(email)) || approvedRooms.some(room => assigned.includes(normalized(room.participants[0]!)))) hostRefused();
        combinedRooms = [...priorRooms, ...approvedRooms];
        mark('registrant-list', 'unavailable');
        const before = await listProofRegistrants();
        mark('registrant-witness', 'existing-recipient');
        if (before.some(row => normalized(row.email) === normalized(email))) {
          if (diagnostic) hostRefused();
          return {state: 'refused', registered: 0, rooms: 0, unchanged: true, readOnly: true};
        }
        const originalLinks: string[] = [];
        for (const room of approvedRooms) {
          const matching = before.filter(row => normalized(row.email) === normalized(room.participants[0]!));
          mark('registrant-witness', 'ambiguous-original'); if (matching.length !== 1) hostRefused();
          mark('registrant-witness', 'nonapproved-original'); if (matching[0]!.state !== 'approved') hostRefused();
          mark('registrant-witness', 'invalid-personal-link'); if (typeof matching[0]!.joinUrl !== 'string') hostRefused();
          originalLinks.push(matching[0]!.joinUrl);
          try { const link = new URL(matching[0]!.joinUrl); if (link.protocol !== 'https:' || link.username || link.password || !link.hostname) hostRefused(); } catch { hostRefused(); }
        }
        if (new Set(originalLinks).size !== 2) hostRefused();
        mark('session-read', 'unavailable');
        const state = await overview(), sessions = state.sessions.filter(row => row.connectionId === connectionId && row.providerSessionId === meetingId);
        mark('session-read', 'ambiguous-session');
        if (sessions.length !== 1 || sessions[0]!.occurrences.length !== 1) hostRefused();
        if (diagnostic) {
          mark('grant', 'unavailable'); await currentGrant();
          mark('approval', 'invalid-approval');
          if (!physical() || Date.now() >= Date.parse(test.deadline)) hostRefused();
          return {state: 'ready', phase: 'complete', category: 'ready'};
        }
        const occurrenceId = sessions[0]!.occurrences[0]!.id;
        evidence = {version: 1, approvalHash, actorId: operator.actorId, connectionId, accountId, hostUserId, phase: 'prepared', beforeIds: before.map(row => row.ref.providerRegistrantId)};
        await persist(); await currentGrant();
        evidence.phase = 'registering'; await persist(); mutation = 'registration';
        const registered = await native(c => c.services.provider.register(operator, {ref, scope: 'series', personId: 'external-provider-proof:' + test.runId, email, displayName, idempotencyKey: test.runId + ':registration'}));
        mutation = undefined;
        if (registered.state !== 'confirmed') { evidence.phase = 'uncertain'; await persist(); return {state: 'uncertain', registered: 0, rooms: 0, unchanged: false, readOnly: false}; }
        if (registered.value.ref.connectionId !== connectionId || registered.value.ref.providerSessionId !== meetingId || normalized(registered.value.email) !== normalized(email) || before.some(row => row.ref.providerRegistrantId === registered.value.ref.providerRegistrantId)) hostRefused();
        evidence.registration = registered.value; evidence.phase = 'registered'; await persist();
        if (registered.value.state !== 'approved' || typeof registered.value.joinUrl !== 'string' || before.some(row => row.joinUrl === registered.value.joinUrl)) hostRefused();
        try { const link = new URL(registered.value.joinUrl); if (link.protocol !== 'https:' || link.username || link.password || !link.hostname) hostRefused(); } catch { hostRefused(); }
        const afterRegistration = await listProofRegistrants();
        const unchangedRegistrants = (rows: ProviderRegistration[]) => before.every(old => rows.some(row => canonical(row) === canonical(old))) && rows.length === before.length + 1 && rows.some(row => canonical(row) === canonical(registered.value));
        if (!unchangedRegistrants(afterRegistration)) hostRefused();
        evidence.phase = 'updating'; await persist(); mutation = 'breakouts';
        const updated = await native(c => c.services.organizer.updateSettings(operator, {operationId: 'operator-provider-proof:' + test.runId + ':breakouts', occurrenceId, expectedRevision: snapshot.revision, scope: 'series', providerSettings: {version: 1, settings: {breakout_room: {enable: true, rooms: combinedRooms}}}}));
        mutation = undefined;
        if (updated.state !== 'confirmed' || !latest || invariant(latest) !== invariant(baseline) || canonical(record(latest.settings).breakout_room) !== canonical({enable: true, rooms: combinedRooms})) hostRefused();
        if (!unchangedRegistrants(await listProofRegistrants())) hostRefused();
        evidence.phase = 'confirmed'; evidence.result = {state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: false}; await persist();
        return {...evidence.result};
      } catch {
        if (evidence) { evidence.phase = 'uncertain'; await persist().catch(() => undefined); return {state: 'uncertain', registered: evidence.registration ? 1 : 0, rooms: 0, unchanged: false, readOnly: false}; }
        throw new Error(LIVE_HOST_REFUSED);
      } finally { mutation = undefined; inspectProvider = undefined; guardProvider = undefined; authorizeCapability = undefined; baseline = undefined; latest = undefined; }
    }
    let monitorRows: MonitoringStatus['sessions'] = [];
    const observeMonitor = async () => native(c => c.services.coordinator.runSchedule([sessionSchedulePath(operator)], async () => {
      await admission(operator);
      const sessions = await Session.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      const selected = sessions.filter(row => row.connection?.id === currentConnection() && meetings.has(row.providerSessionId));
      const checkpoints = await SessionSyncCheckpoint.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      const occurrences = await SessionOccurrence.selectAll().where(p => mainScope(p, operator)).exec(binding.dataset);
      if (selected.length !== 2 || new Set(selected.map(row => row.providerSessionId)).size !== 2 || checkpoints.length !== 2 || checkpoints.some(row => row.connection?.id !== currentConnection() || !selected.some(session => session.id === row.session?.id && session.providerSessionId === row.providerSessionId))) hostRefused();
      const iso = (value: unknown): string => { if (!(value instanceof Date) || !Number.isFinite(value.getTime())) hostRefused(); return value.toISOString(); };
      const rows = selected.map(session => {
        const slots = occurrences.filter(row => row.session?.id === session.id), checks = checkpoints.filter(row => row.session?.id === session.id);
        if (slots.length !== 1 || checks.length !== 1) hostRefused();
        const slot = slots[0]!, check = checks[0]!;
        if (!['synced', 'syncing', 'retry-needed', 'mapping-review'].includes(check.state) || typeof slot.timezone !== 'string') hostRefused();
        try { new Intl.DateTimeFormat('en', {timeZone: slot.timezone}); } catch { hostRefused(); }
        return {meetingId: session.providerSessionId, startUtc: iso(slot.startUtc), endUtc: iso(slot.endUtc), timeZone: slot.timezone, lastSyncedAt: iso(slot.lastSyncedAt), nextAuditAt: iso(check.nextAuditAt), syncState: check.state};
      });
      if (!physical()) hostRefused();
      monitorRows = rows;
    }));
    const monitorStatus = (): MonitoringStatus => {
      const monitor = profile.monitoring!;
      const expected = monitor.expected;
      return {deadline: monitor.deadline, state: monitorFailed ? 'failed' : Date.now() >= Date.parse(monitor.deadline) ? 'expired' : physical() ? 'running' : 'stopped',
        approval: !expected ? 'not-supplied' : Date.now() >= Date.parse(expected.deadline) ? 'expired' : monitorRows.some(row => expected.starts.find(item => item.meetingId === row.meetingId)?.startUtc !== row.startUtc) ? 'schedule-changed' : 'matches',
        sessions: monitorRows.map(row => ({...row}))};
    };
    const redirect = new URL(openedRuntime.configuration.zoom.oauthRedirectUrl);
    const reply = (response: ServerResponse, status: number, body: string) => {
      response.writeHead(status, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'});
      response.end(body);
    };
    server.removeAllListeners('request');
    server.on('request', (request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        let admitted: typeof pending;
        let claimed = false;
        try {
          const raw = request.url ?? '';
          if (!physical() || beginning || commandActive || running || request.method !== 'GET' || raw.startsWith('//') || raw.includes('://') || raw.split('?')[0] !== redirect.pathname) throw new Error(OAUTH_CALLBACK_REFUSED);
          const parsed = parseOAuthCallback(redirect.toString(), redirect.origin + raw);
          admitted = pending;
          if (!admitted || admitted.claimed || parsed.state !== admitted.state || admitted.connectionId !== currentConnection()) throw new Error(OAUTH_CALLBACK_REFUSED);
          admitted.claimed = true;
          claimed = true;
          const completed = await pilot.complete(openedRuntime, redirect.toString(), redirect.origin + raw);
          if (!physical() || completed.connectionId !== admitted.connectionId) throw new Error(OAUTH_CALLBACK_REFUSED);
          reply(response, 200, SUCCESS_HTML);
        } catch { reply(response, 403, REFUSAL_HTML); }
        finally { if (claimed && pending === admitted) pending = undefined; }
      })();
    });
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : options.port ?? DEFAULT_PORT;
    const host: OperatorPilotHost = {
      port,
      providerTest: () => command(() => runProviderTest()),
      providerPreflight: () => command(async () => {
        const diagnostic: ProviderPreflightTrace = {phase: 'approval', category: 'invalid-approval'};
        try { return await runProviderTest(diagnostic); }
        catch { return {state: 'refused', ...diagnostic}; }
      }),
      status: async () => {
        if (profile.monitoring && physical()) { try { await observeMonitor(); } catch { monitorFailed = true; await stopLifetime(); } }
        if (natural && pin && physical()) try { await refreshNatural(); } catch { latch(); }
        if (!natural && pin && physical()) try { await native(c => c.services.coordinator.runSchedule([sessionSchedulePath(operator)], async () => { if (comparable((await captureCohort(operator)).snapshot) !== comparable(pin!.snapshot)) { latch(); return; } const counts = await historyCounts(operator); if (counts.uncertain || counts.failed || faults.length) latch(); })); } catch { latch(); }
        return {...(profile.monitoring ? {monitoring: monitorStatus()} : {}), stage: profile.stage, prepared: prepared && physical(), running: running && physical(), stopped: !physical(), failures: faults.length, ...(pin ? {delivery: {...delivery, blocked}} : {}), ...(lastReadFailure ? {lastReadFailure: {...lastReadFailure, ...(lastReadFailure.registry ? {registry: {...lastReadFailure.registry}} : {})}} : {})};
      },
      async begin() {
        if (!physical() || beginning || commandActive || pending || running) hostRefused();
        beginning = true;
        prepared = false;
        try {
          const result = await pilot.begin(openedRuntime, profile.connectionKey);
          const url = new URL(result.authorizationUrl), state = url.searchParams.get('state');
          if (!physical() || !state || url.searchParams.getAll('state').length !== 1 || result.connectionId !== currentConnection()) hostRefused();
          pending = {state, connectionId: result.connectionId, claimed: false};
          return {connectionId: result.connectionId, authorizationUrl: result.authorizationUrl};
        } catch { throw new Error(LIVE_HOST_REFUSED); }
        finally { beginning = false; }
      },
      discover: input => command(async () => {
        if (profile.stage !== 'read' || running) hostRefused();
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'titles' && key !== 'titlePrefix') || Object.hasOwn(input, 'titles') === Object.hasOwn(input, 'titlePrefix')) hostRefused();
        const titles: string[] = [];
        let prefix: string | undefined;
        if (Object.hasOwn(input, 'titles')) {
          const requested = input.titles;
          if (!Array.isArray(requested)) hostRefused();
          const length = requested.length;
          if (!length) hostRefused();
          for (let index = 0; index < length; index += 1) {
            if (!Object.hasOwn(requested, index)) hostRefused();
            titles.push(requested[index]);
          }
          if (titles.some(title => typeof title !== 'string' || !title.trim() || /[\x00-\x1f\x7f]/.test(title)) || new Set(titles).size !== titles.length) hostRefused();
        } else {
          const captured = input.titlePrefix;
          if (typeof captured !== 'string') hostRefused();
          prefix = captured.trim().toLowerCase();
          if (!prefix || /[\x00-\x1f\x7f]/.test(prefix)) hostRefused();
        }
        // Selection never grants authority. Prefix output retains actual provider titles.
        const matches = new Map(titles.map(title => [title, new Set<string>()]));
        await grantReady();
        const id = currentConnection(), cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await native(c => c.services.organizer.listImportable(operator, {connectionId: id, ...(cursor ? {cursor} : {})}));
          if (!physical()) hostRefused();
          for (const item of page.items) {
            if (prefix !== undefined && item.title.toLowerCase().startsWith(prefix) && !matches.has(item.title)) matches.set(item.title, new Set());
            matches.get(item.title)?.add(item.ref.providerSessionId);
          }
          cursor = page.nextCursor;
          if (cursor) { if (cursors.has(cursor)) hostRefused(); cursors.add(cursor); }
        } while (cursor);
        const matched = (title: string, meetingId: string): DiscoveredMeeting => {
          if (typeof meetingId !== 'string' || !/^[0-9]+$/.test(meetingId)) hostRefused();
          return {title, state: 'matched', meetingId};
        };
        if (prefix !== undefined) return {meetings: [...matches].flatMap(([title, ids]) => [...ids].map(id => matched(title, id)))};
        return {meetings: titles.map((title): DiscoveredMeeting => {
          const ids = matches.get(title)!;
          if (ids.size !== 1) return {title, state: ids.size ? 'ambiguous' : 'missing'};
          return matched(title, [...ids][0]!);
        })};
      }),
      read: () => command(async () => {
        lastReadFailure = undefined;
        registryFailure = undefined;
        observingRead = true;
        let stage: ReadFailure['stage'] = 'admission';
        let category: ReadFailure['category'] = 'unavailable';
        try {
          if (running) hostRefused();
          prepared = false;
          stage = 'grant';
          await grantReady();
          const id = currentConnection(), available = new Set<string>(), cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            stage = 'list';
            const page = await native(c => c.services.organizer.listImportable(operator, {connectionId: id, ...(cursor ? {cursor} : {})}));
            for (const item of page.items) if (meetings.has(item.ref.providerSessionId)) available.add(item.ref.providerSessionId);
            cursor = page.nextCursor;
            if (cursor) { if (cursors.has(cursor)) hostRefused(); cursors.add(cursor); }
          } while (cursor);
          if ([...meetings].some(id => !available.has(id))) hostRefused();
          let imported = 0, reconciled = 0, disabled = 0, preview = 0;
          for (const providerSessionId of meetings) {
            stage = 'import';
            const result = await native(c => c.services.organizer.importSession(operator, {connectionId: id, providerSessionId, operationId: 'operator-pilot-import:' + id + ':' + providerSessionId}));
            if (result.state !== 'confirmed') hostRefused();
            imported += 1;
            stage = 'audience-get';
            const old = await native(c => c.services.organizer.getProviderAudience(operator, {sessionId: result.sessionId}));
            if (old.audience?.enabled !== profile.audience.enabled) {
              stage = 'audience-set';
              await native(c => c.services.organizer.setProviderAudience(operator, {sessionId: result.sessionId, expectedRevision: old.audience?.revision ?? null, enabled: profile.audience.enabled}));
            }
            if (!profile.audience.enabled) { disabled += 1; continue; }
            stage = 'registry';
            const registry = await native(c => c.services.organizer.reconcileProviderRegistrants(operator, {sessionId: result.sessionId}));
            const registryState = registry.state;
            if (registryState !== 'synced') {
              switch (registryState) {
                case 'setup-required': case 'stale': case 'repair-required': category = registryState; break;
              }
              hostRefused();
            }
            reconciled += 1;
          }
          stage = 'overview';
          const state = await overview();
          for (const row of state.sessions.filter(row => profile.audience.enabled && row.connectionId === id && meetings.has(row.providerSessionId))) {
            for (const occurrence of row.occurrences) {
              stage = 'preview';
              preview += (await native(c => c.services.organizer.preview(operator, {occurrenceId: occurrence.id}))).total;
            }
          }
          return {imported, reconciled, disabled, preview};
        } catch (error) {
          if (error instanceof ProviderRegistrySetupRequiredError) category = 'setup-required';
          const observedRegistry = registryObservation(registryFailure);
          lastReadFailure = {stage, category, ...(observedRegistry ? {registry: observedRegistry} : {})};
          throw error;
        } finally { observingRead = false; }
      }),
      prepareDelivery: (input = {}) => command(async () => {
        if (profile.stage !== 'send' || running || Object.keys(input).some(key => key !== 'applyApprovedCohort')) hostRefused();
        const requested = Object.hasOwn(input, 'applyApprovedCohort') ? input.applyApprovedCohort : undefined;
        if (requested !== undefined && typeof requested !== 'boolean') hostRefused();
        const apply = requested === true;
        prepared = false;
        const changed = {count: 0};
        try {
          await grantReady();
          if (continuation) await preflightContinuation();
          if (natural) await preflightNatural();
          await settings(apply, changed);
          prepared = await settings(false, {count: 0});
          if (prepared && (approval || natural)) await preparePin();
          return {state: prepared ? 'prepared' : changed.count ? 'partial' : 'refused', changed: changed.count};
        } catch {
          prepared = false;
          return {state: changed.count ? 'partial' : 'refused', changed: changed.count};
        }
      }),
      startDelivery: () => command(async () => {
        if (profile.stage !== 'send' || !prepared || running) hostRefused();
        prepared = false;
        if (continuation) await preflightContinuation();
        if (!await settings(false, {count: 0})) hostRefused();
        await grantReady();
        await preparePin();
        if (!physical() || blocked) hostRefused();
        prepared = true;
        life.delivery = true;
        try { await openedRuntime.start(); if (!physical()) hostRefused(); running = true; }
        catch { life.delivery = false; prepared = false; throw new Error(LIVE_HOST_REFUSED); }
      }),
      stop: () => stopLifetime(),
    };
    if (profile.monitoring) {
      await grantReady();
      await observeMonitor();
      if (Date.now() >= Date.parse(profile.monitoring.deadline) || !physical()) hostRefused();
      life.maintenance = true;
      await openedRuntime.start();
      if (!physical() || Date.now() >= Date.parse(profile.monitoring.deadline)) hostRefused();
      running = true;
      monitorTimer = setTimeout(() => { void stopLifetime().catch(() => { monitorFailed = true; }); }, Date.parse(profile.monitoring.deadline) - Date.now());
    }
    return Object.freeze(host);
  } catch (error) {
    setupFailed = true;
    failure = error;
  } finally {
    finishSetup();
  }
  if (setupFailed) {
    try { await stopLifetime(); } catch { throw new Error(LIVE_HOST_REFUSED); }
    throw release(failure);
  }
  hostRefused();
}
