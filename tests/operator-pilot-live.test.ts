import {chmod, mkdtemp, writeFile, readFile, unlink, readdir} from 'node:fs/promises';
import {createServer, request as httpRequest, type IncomingHttpHeaders} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {inspect} from 'node:util';
import {createHash} from 'node:crypto';
import {afterEach, expect, it, vi, type Mock} from 'vitest';
import {ctx, deferred, hostFixture} from './fixtures/host.js';
import {connectionId} from './fixtures/main-dsl.js';
import {createFusekiMainSessionBinding, loadLiveProfile, startOperatorPilotHost, type OperatorPilotHost, type OperatorPilotHostOptions} from './fixtures/operator-pilot-live.js';
import * as pilotModule from './fixtures/operator-pilot.js';
import type {ReadySessionRuntime} from '../src/backend/host/composition.js';
import type {SessionStartupConfiguration} from '../src/backend/configuration.js';
import {ProviderRegistrySetupRequiredError} from '../src/backend/main/registryReconciliation.js';
import {MainProviderRegistryStore} from '../src/backend/main/registry.js';
import {ZoomPrivateCodec} from '../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {Session, SessionReminderAudience, SessionOccurrence, SessionProviderRegistrant, SessionSyncCheckpoint, ZoomOAuthState} from '../src/shapes/models.js';

const meetingIds = ['90071992547409931231', '90071992547409931232', '90071992547409931233'];
const reminderTemplate = {key: 'fixture-reminder', version: '1'};
const changeTemplate = {key: 'fixture-change', version: '1'};
const title = '{{title}}';
const templates = [
  {key: reminderTemplate.key, version: reminderTemplate.version, locales: {en: {title, text: title, subject: 'Fixture reminder', html: '<p>' + title + '</p>', requiredVariables: ['title']}}},
  {key: changeTemplate.key, version: changeTemplate.version, locales: {en: {title, text: title, subject: 'Fixture change', html: '<p>' + title + '</p>', requiredVariables: ['title']}}},
];
const policyBase = {offsetsMinutes: [30], channels: ['email'], reminderTemplate, changeTemplate, notifyChanges: false, lateGraceMinutes: 2, expiryMinutesAfterStart: 15, staleData: 'suppress' as const};

type DatasetFactory = NonNullable<OperatorPilotHostOptions['dataset']>;
type MemoryDataset = {
  rows: Map<string, unknown[]>;
  queries: unknown[];
  all(shape: {shape: {id: string}}): unknown[];
  dataRoot: () => string;
  graphQuery: Mock<(query: {graph: unknown; contentHash: unknown}) => Promise<{graph: unknown; changed: boolean; contentHash: unknown; modified: string}>>;
};
type PilotProfile = {
  version: 1;
  stage: 'read' | 'send';
  providerCapabilityTest?: {runId: string; envelope: string; statePath: string; deadline: string};
  monitoring?: {deadline: string; expected?: {deadline: string; starts: {meetingId: string; startUtc: string}[]}};
  runtime: ReturnType<typeof hostFixture>['options']['runtime'];
  operatorActorId: string;
  connectionKey: string;
  keyId: string;
  privateStore: {endpoint: string; dataRoot: string; defaultGraph: string; mainBranchId: string; executionBranchId: string; usernameRef: string; passwordRef: string};
  configuration: Omit<SessionStartupConfiguration, 'zoom'> & {zoom: Omit<SessionStartupConfiguration['zoom'], 'scopes'> & {scopes?: readonly string[]}};
  email: {providerAccountId: string; endpoint: string; sender: {address: string}; replyTo: {address: string}[]; authorizationRef: string};
  selectedMeetingIds: string[];
  audience: {source: 'provider-registry'; enabled: boolean; revision: string};
  reminderPolicy: typeof policyBase & {enabled: boolean};
  templates: typeof templates;
  limits: NonNullable<ReturnType<typeof hostFixture>['options']['limits']>;
  automation: {auditLoopMs: number; pollMs: number};
  oauthStateLifetimeMs: number;
  secretsFile: string;
  deliveryApproval?: {runId: string; envelope: string; statePath: string; deadline: string; sendAt?: string};
  deliveryContinuation?: {envelope: string; statePath: string; deadline: string};
  deliveryNatural?: {runId: string; envelope: string; statePath: string; deadline: string};
};
type SecretFile = {values: Record<string, string>; registry: {webhook: {reference: string}}};
type SyntheticMail = {htmlbody?: string; reply_to?: {address: string}[]};
type Organizer = ReadySessionRuntime['components']['services']['organizer'];
const createRealPilot = pilotModule.createOperatorPilot;
const observedRuntimes = new WeakMap<OperatorPilotHost, ReadySessionRuntime>();
function runtimeOf(host: OperatorPilotHost): ReadySessionRuntime {
  const runtime = observedRuntimes.get(host);
  if (!runtime) throw new Error('unit runtime observation missing');
  return runtime;
}

function providerResponse(input: Parameters<typeof fetch>[0]): Response {
  const url = new URL(String(input));
  if (url.origin === 'https://zoom.us' && url.pathname === '/oauth/token') {
    return Response.json({access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600, scope: 'meeting:read'});
  }
  if (url.origin !== 'https://api.zoom.us') throw new Error('Unexpected synthetic target');
  if (url.pathname === '/v2/users/me') return Response.json({id: 'fixture-host', account_id: 'acct'});
  if (url.pathname === '/v2/users/fixture-host/meetings') {
    return Response.json({meetings: meetingIds.map(id => ({id, topic: 'Synthetic ' + id})), next_page_token: ''});
  }
  const parts = url.pathname.split('/');
  const id = parts[parts.indexOf('meetings') + 1];
  if (!id || !meetingIds.includes(id)) throw new Error('Unexpected synthetic target');
  if (url.pathname.endsWith('/registrants')) {
    const approved = url.searchParams.get('status') === 'approved';
    return Response.json({registrants: approved ? [0, 1].map(n => ({id: 'fixture-reg-' + n, email: ['first@example.test', 'second@example.test'][n], status: 'approved', join_url: 'https://zoom.us/j/' + id + '?tk=fixture-' + n})) : [], next_page_token: ''});
  }
  return Response.json({id, type: 8, topic: 'Synthetic ' + id, start_time: '2026-12-01T01:00:00Z', duration: 60, timezone: 'UTC', occurrences: [{occurrence_id: 'o1', start_time: '2026-12-01T01:00:00Z', duration: 60}], settings: {approval_type: 0, registration_type: 2}});
}

function request(port: number, path: string, method = 'GET', headers: Record<string, string> = {}): Promise<{status: number; body: string; headers: IncomingHttpHeaders}> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({method, hostname: '127.0.0.1', port, path, headers, agent: false}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; });
      response.on('end', () => resolve({status: response.statusCode ?? 0, body, headers: response.headers}));
    });
    outgoing.once('error', reject);
    outgoing.setTimeout(1000, () => outgoing.destroy(new Error('unit response timeout')));
    outgoing.end();
  });
}

async function oauth(host: OperatorPilotHost) {
  const began = await host.begin();
  const state = new URL(began.authorizationUrl).searchParams.get('state');
  if (!state) throw new Error('unit missing state');
  return {id: began.connectionId, path: '/callback?code=unit-code&state=' + encodeURIComponent(state), state};
}

async function unit(stage: 'read' | 'send' = 'read') {
  const folder = await mkdtemp(join(tmpdir(), 'operator-pilot-live-'));
  const file = join(folder, 'profile.json');
  const secrets = join(folder, 'registry.json');
  const f = hostFixture();
  const runtimes: ReadySessionRuntime[] = [];
  let authorizationHook: (() => Promise<void>) | undefined;
  vi.spyOn(pilotModule, 'createOperatorPilot').mockImplementation(ports => {
    const pilot = createRealPilot({...ports, transport: {...ports.transport, authorization: async () => { await authorizationHook?.(); return ports.transport.authorization(); }}});
    return {...pilot, open() { const runtime = pilot.open(); runtimes.push(runtime); return runtime; }};
  });
  const store = f.raw as unknown as MemoryDataset;
  store.graphQuery = vi.fn(async (query: {graph: unknown; contentHash: unknown}) => ({graph: query.graph, changed: true, contentHash: query.contentHash, modified: new Date().toISOString()}));
  const dataRoot = f.binding.dataRoot;
  const source = f.options.configuration;
  if (!source) throw new Error('unit missing configuration');
  const p: PilotProfile = {
    version: 1, stage, runtime: {...f.options.runtime}, operatorActorId: 'operator-unit', connectionKey: 'unit-key', keyId: 'unit-kid',
    privateStore: {endpoint: 'http://127.0.0.1:1/unused', dataRoot, defaultGraph: '', mainBranchId: 'physical-main', executionBranchId: 'physical-main', usernameRef: 'USER', passwordRef: 'PASS'},
    configuration: {...structuredClone(source), providerRegistry: {locale: 'en'}},
    email: {providerAccountId: 'fixture-mail', endpoint: 'https://mail.example.test/v1.1/email', sender: {address: 'sender@example.test'}, replyTo: [{address: 'reply@example.test'}], authorizationRef: 'MAIL'},
    selectedMeetingIds: meetingIds.slice(0, 2), audience: {source: 'provider-registry', enabled: true, revision: 'r'}, reminderPolicy: {...policyBase, enabled: true}, templates,
    limits: {...f.options.limits}, automation: {auditLoopMs: 60000, pollMs: 60000}, oauthStateLifetimeMs: 60000, secretsFile: secrets,
  };
  const keys: SecretFile = {values: {CLIENT: 'unit-client', KEY: Buffer.alloc(32, 11).toString('base64'), WEBHOOK: 'unit-webhook', USER: 'unit-user', PASS: 'unit-pass', ...(stage === 'send' ? {MAIL: 'unit-mail'} : {})}, registry: {webhook: {reference: 'WEBHOOK'}}};
  const save = async () => {
    if (p.stage === 'send' && !p.deliveryApproval && !p.deliveryNatural) {
      const deadline = new Date(Date.now() + 86400000).toISOString(), runId = 'synthetic-four';
      const codec = new ZoomPrivateCodec({activeKeyId: p.keyId, readKey: () => Buffer.alloc(32, 11)});
      const aad = JSON.stringify(['operator-pilot-four-reminder-approval', p.runtime.organizationId, p.runtime.applicationId, p.runtime.environmentId, 'main', p.connectionKey, runId]);
      p.deliveryApproval = {runId, deadline, statePath: join(folder, 'pin.aead'), envelope: codec.seal({version: 1, addresses: ['first@example.test', 'second@example.test'], meetingIds: p.selectedMeetingIds, deadline}, aad)};
    }
    await writeFile(file, JSON.stringify(p), {mode: 0o600});
    await writeFile(secrets, JSON.stringify(keys), {mode: 0o600});
  };
  await save();
  const fetchCalls: string[] = [];
  const mails: SyntheticMail[] = [];
  const provider = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    fetchCalls.push(url.pathname);
    if (url.hostname === 'mail.example.test') {
      mails.push(JSON.parse(String(init?.body)) as SyntheticMail);
      return Response.json({message: 'OK', request_id: 'synthetic-request-' + mails.length});
    }
    return providerResponse(input);
  });
  const factory = vi.fn<DatasetFactory>(config => {
    if (config.dataRoot !== dataRoot) throw new Error('unit unexpected root');
    return store as unknown as ReturnType<DatasetFactory>;
  });
  const start = async (opt: Partial<OperatorPilotHostOptions> = {}) => {
    const host = await startOperatorPilotHost({profilePath: file, port: 0, dataset: factory, fetch: provider, ...opt});
    const runtime = runtimes.at(-1);
    if (!runtime) throw new Error('unit runtime not observed');
    observedRuntimes.set(host, runtime);
    return host;
  };
  return {folder, file, secrets, save, keys, p, f, start, factory, store, provider, fetchCalls, mails, holdAuthorization: (hook: () => Promise<void>) => { authorizationHook = hook; }, operator: {...ctx, actorId: p.operatorActorId}, worker: {...ctx, actorId: p.runtime.automationActorId}};
}

type Unit = Awaited<ReturnType<typeof unit>>;

function listenPort(server: ReturnType<typeof createServer>) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('unit missing port');
  return address.port;
}

async function startScheduledSend(t: Unit) {
  const host = await t.start();
  expect((await host.status())).toMatchObject({prepared: false, running: false});
  expect(runtimeOf(host).components.worker.running).toBe(false);
  expect(runtimeOf(host).components.services.tasks.started).toBe(false);
  const before = structuredClone(t.store.rows);
  await expect(host.startDelivery()).rejects.toThrow('Live host refused');
  const verified = await host.prepareDelivery();
  // Valid approved preparation uses the SDK's normal schedule-observation write, never delivery.
  expect(t.mails).toHaveLength(0);
  if (verified.state !== 'prepared') expect(await host.prepareDelivery({applyApprovedCohort: true})).toMatchObject({state: 'prepared'});
  expect(await host.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
  await host.startDelivery();
  return host;
}

async function prepared(configure?: (t: Unit) => void) {
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
  vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
  const t = await unit();
  configure?.(t);
  const h = await t.start();
  let id = '';
  const sessions: string[] = [];
  try {
    const o = await oauth(h);
    id = o.id;
    expect((await request(h.port, o.path)).status).toBe(200);
    const op = <T>(use: (api: Organizer) => Promise<T>) => runtimeOf(h).runNative(t.operator, components => use(components.services.organizer));
    expect(await h.read()).toMatchObject({imported: 2, reconciled: 2});
    sessions.push(...(await op(api => api.overview(t.operator))).sessions.filter(row => row.connectionId === id).map(row => row.id));
    await op(api => api.setConnectionReminderPolicy(t.operator, {connectionId: id, expectedRevision: null, policy: {...policyBase, enabled: true}}));
    expect(t.mails).toHaveLength(0);
  } finally { await h.stop(); }
  return {t, id, sessions};
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('READ requires registry evidence for webhook and skips unselected mail and webhook resolution; persistent key returns copies', async () => {
  const t = await unit();
  const first = await loadLiveProfile(t.file);
  expect(first.availableSecretNames.has('WEBHOOK')).toBe(true);
  expect(first.resolvedReferences).not.toContain('WEBHOOK');
  expect(first.resolvedReferences).not.toContain('MAIL');
  const bytes = first.readPersistentKey('unit-kid');
  bytes.fill(12);
  expect(first.readPersistentKey('unit-kid')).toEqual((await loadLiveProfile(t.file)).readPersistentKey('unit-kid'));
  delete t.keys.values.WEBHOOK;
  await t.save();
  await expect(loadLiveProfile(t.file)).rejects.toThrow(/^Live profile refused$/);
});

it('public profile capture does not serialize the persistent key or protected sender and redirect', async () => {
  const t = await unit();
  const c = await loadLiveProfile(t.file);
  const serialized = JSON.stringify(c);
  expect(c.readPersistentKey('unit-kid').length).toBe(32);
  expect({includesStoredBytes: serialized.includes(JSON.stringify(c.readPersistentKey('unit-kid'))), includesSender: serialized.includes(t.p.email.sender.address), includesCallback: serialized.includes(t.p.configuration.zoom.oauthRedirectUrl)}).toEqual({includesStoredBytes: false, includesSender: false, includesCallback: false});
});

it('returned profile properties stay immutable; changing persisted files only affects a future load', async () => {
  const t = await unit();
  const p = await loadLiveProfile(t.file);
  const original = p.connectionKey;
  const didSet = Reflect.set(p, 'connectionKey', 'renamed');
  t.p.connectionKey = 'future';
  await t.save();
  expect((await loadLiveProfile(t.file)).connectionKey).toBe('future');
  expect([didSet, p.connectionKey]).toEqual([false, original]);
});

it('direct intake consistently normalizes malformed SDK fields before any store work', async () => {
  const t = await unit();
  expect((await loadLiveProfile(t.file)).stage).toBe('read');
  delete t.p.configuration.zoom.scopes;
  await t.save();
  await expect(loadLiveProfile(t.file)).rejects.toThrow(/^Live profile refused$/);
  expect(t.factory).not.toHaveBeenCalled();
});

it('direct binding admits declared scopes, requires a genuine capture, and refuses retired or foreign identities', async () => {
  const t = await unit();
  const p = await loadLiveProfile(t.file);
  expect(() => createFusekiMainSessionBinding({...p})).toThrow();
  const b = createFusekiMainSessionBinding(p);
  await b.authorize(t.operator, 'read');
  await b.verifyPrivateAccess(t.operator);
  await expect(b.authorize({...t.operator, actorId: 'different'}, 'read')).rejects.toThrow();
  await expect(b.verifyPrivateAccess({...t.operator, applicationId: 'different'})).rejects.toThrow();
});

it('input completed before startup is already terminal and does no store work', async () => {
  const t = await unit();
  const input = new PassThrough();
  input.resume();
  const seen = once(input, 'end');
  input.end();
  await seen;
  let h: OperatorPilotHost | undefined;
  try { h = await t.start({stdin: input}); } catch (e) {
    expect(e).toBeInstanceOf(Error);
    if (e instanceof Error) expect(e.message).toBe('Live host refused');
  }
  try { expect({running: !!h, stores: t.factory.mock.calls.length}).toEqual({running: false, stores: 0}); } finally { await h?.stop(); }
});

it('current permitted OAuth callback succeeds, wrong method and duplicate do no provider work, successful close permits replacement', async () => {
  const t = await unit();
  const h = await t.start();
  const {id, path, state} = await oauth(h);
  try {
    expect(runtimeOf(h).components.worker.running).toBe(false);
    expect(runtimeOf(h).components.services.tasks.started).toBe(false);
    const before = t.provider.mock.calls.length;
    const rows = structuredClone(t.store.rows);
    expect((await request(h.port, path, 'POST')).status).toBe(403);
    expect((await request(h.port, '/missing')).status).toBe(403);
    expect(t.store.rows).toEqual(rows);
    expect(t.provider.mock.calls.length).toBe(before);
    const ok = await request(h.port, path, 'GET', {Host: 'unit.example.test', 'X-Forwarded-Host': 'unit2.example.test'});
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['referrer-policy']).toBe('no-referrer');
    expect(ok.body).not.toContain(state);
    expect(ok.body).not.toContain('unit-code');
    expect(t.provider.mock.calls.length - before).toBe(2);
    const saved = structuredClone(t.store.rows);
    expect((await request(h.port, path)).status).toBe(403);
    expect(t.store.rows).toEqual(saved);
    expect(t.provider.mock.calls.length - before).toBe(2);
    const q = t.store.queries.length;
    const wrongBranch = {...t.operator};
    Reflect.set(wrongBranch, 'branchId', 'other');
    await expect(runtimeOf(h).runNative(wrongBranch, async components => components.services.organizer.overview(t.operator))).rejects.toThrow();
    expect(t.store.queries.length).toBe(q);
    const p = t.provider.mock.calls.length;
    await expect(runtimeOf(h).runNative(t.operator, async components => components.services.provider.read(t.operator, {connectionId: id, providerSessionId: 'not-selected'}))).rejects.toThrow();
    expect(t.provider.mock.calls.length).toBe(p);
    const selectedMeeting = meetingIds[0];
    if (!selectedMeeting) throw new Error('unit missing meeting');
    await expect(runtimeOf(h).runNative(t.operator, async components => components.services.provider.read(t.operator, {connectionId: id, providerSessionId: selectedMeeting}))).resolves.toBeDefined();
    expect(t.provider.mock.calls.length).toBeGreaterThan(p);
  } finally { await h.stop(); }
  const h2 = await t.start({port: h.port});
  try { expect(h2.port).toBe(h.port); } finally { await h2.stop(); }
});

it('exclusive listener refuses contender before dataset activation; abort while setup is pending releases only after owner finishes', async () => {
  const t = await unit();
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = listenPort(occupied);
  try {
    await expect(t.start({port})).rejects.toThrow('Live host refused');
    expect(t.factory).not.toHaveBeenCalled();
    expect(t.provider).not.toHaveBeenCalled();
  } finally { await new Promise<void>(resolve => { occupied.close(() => resolve()); }); }
  const gate = deferred<void>();
  const ctl = new AbortController();
  const pending = t.start({port, setupBarrier: gate.promise, signal: ctl.signal});
  await new Promise(resolve => { setTimeout(resolve, 20); });
  ctl.abort();
  gate.resolve();
  await expect(pending).rejects.toThrow('Live host refused');
  expect(t.factory).not.toHaveBeenCalled();
  const h = await t.start({port});
  await h.stop();
});

it('abort on a returned host stops admitted work and cleans up; failed drain keeps its listener', async () => {
  const t = await unit();
  const ctl = new AbortController();
  const h = await t.start({signal: ctl.signal});
  ctl.abort();
  await h.stop();
  await expect(h.begin()).rejects.toThrow('Live host refused');
  const failed = await t.start({port: h.port, stopRuntime: async () => { throw new Error('private-unit'); }});
  await expect(failed.stop()).rejects.toThrow(/^Live host refused$/);
  const before = t.factory.mock.calls.length;
  await expect(t.start({port: h.port})).rejects.toThrow('Live host refused');
  expect(t.factory.mock.calls.length).toBe(before);
});

it('default READ remains inert with previously enabled persisted policy; SDK audit reaches both selected meetings on SEND, operator-only reconciliation refuses worker; Reply-To reaches real adapter', async () => {
  const {t, id, sessions} = await prepared();
  const read = await t.start();
  try {
    expect(runtimeOf(read).components.services.tasks.started).toBe(false);
    expect(runtimeOf(read).components.worker.running).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.mails).toHaveLength(0);
  } finally { await read.stop(); }
  t.p.stage = 'send';
  t.keys.values.MAIL = 'unit-mail';
  await t.save();
  const send = await startScheduledSend(t);
  try {
    const before = t.provider.mock.calls.length;
    const firstSession = sessions[0];
    const firstMeeting = meetingIds[0];
    const secondMeeting = meetingIds[1];
    const unselectedMeeting = meetingIds[2];
    if (!firstSession || !firstMeeting || !secondMeeting || !unselectedMeeting) throw new Error('unit missing session');
    await expect(runtimeOf(send).runNative(t.worker, components => components.services.organizer.reconcileProviderRegistrants(t.worker, {sessionId: firstSession}))).rejects.toThrow();
    await expect(runtimeOf(send).runNative(t.worker, components => components.services.provider.read(t.worker, {connectionId: id, providerSessionId: unselectedMeeting}))).rejects.toThrow();
    expect(t.provider.mock.calls.length).toBe(before);
    t.fetchCalls.length = 0;
    await runtimeOf(send).components.services.providerRegistry.audit();
    expect(t.fetchCalls).toContain('/v2/meetings/' + firstMeeting);
    expect(t.fetchCalls).toContain('/v2/meetings/' + secondMeeting + '/registrants');
    const poll = vi.spyOn(runtimeOf(send).components.worker, 'reconcileNow');
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
    const polled = poll.mock.results[0]?.value;
    await polled;
    expect(t.mails).toHaveLength(4);
    expect(t.mails.every(mail => JSON.stringify(mail.reply_to) === JSON.stringify([{address: 'reply@example.test'}]))).toBe(true);
  } finally { await send.stop(); }
});

it('a narrowed selection cannot arm a fixed four-recipient approval', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail';
  t.p.selectedMeetingIds = [meetingIds[0]!]; await t.save(); const host = await t.start();
  try {
    expect((await host.prepareDelivery({applyApprovedCohort: true})).state).not.toBe('prepared');
    await expect(host.startDelivery()).rejects.toThrow('Live host refused'); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('protected purpose values and key bytes stay out of ordinary diagnostics', async () => {
  const t = await unit();
  const c = await loadLiveProfile(t.file);
  const diagnostic = inspect(c);
  const client = t.keys.values.CLIENT;
  const password = t.keys.values.PASS;
  if (!client || !password) throw new Error('unit missing secret');
  expect({containsAuthSecret: diagnostic.includes(client), containsStorePassword: diagnostic.includes(password)}).toEqual({containsAuthSecret: false, containsStorePassword: false});
});

it('SEND email reference is distinct from the unused webhook credential', async () => {
  const t = await unit('send');
  const valid = await loadLiveProfile(t.file);
  expect(valid.resolvedReferences).not.toContain('WEBHOOK');
  t.p.email.authorizationRef = 'WEBHOOK';
  await t.save();
  const outcome = await loadLiveProfile(t.file).then(profile => profile.resolvedReferences.includes('WEBHOOK') ? 'webhook resolved' : 'safe', () => 'safe');
  expect(outcome).toBe('safe');
});

it('a read-capable live profile requires the registry configuration needed for its reconciliation workflow', async () => {
  const t = await unit();
  expect((await loadLiveProfile(t.file)).stage).toBe('read');
  delete t.p.configuration.providerRegistry;
  await t.save();
  const state = await loadLiveProfile(t.file).then(() => 'accepted', () => 'refused');
  expect(state).toBe('refused');
});

it('failed setup releases the listener for another valid attempt with Error and reasonless setup failures', async () => {
  const t = await unit();
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = listenPort(probe);
  await new Promise<void>(resolve => { probe.close(() => resolve()); });
  for (const reason of [new Error('unit'), undefined]) {
    const bad = Promise.reject(reason);
    void bad.catch(() => {});
    await expect(t.start({port, setupBarrier: bad})).rejects.toThrow(/^Live host refused$/);
    const h = await t.start({port});
    await h.stop();
  }
});

it('normal stdin end after returned host stops the lifetime and releases the port', async () => {
  const t = await unit();
  const stdin = new PassThrough();
  stdin.resume();
  const h = await t.start({stdin});
  const seen = once(stdin, 'end');
  stdin.end();
  await seen;
  await expect(h.begin()).rejects.toThrow('Live host refused');
  await h.stop();
  const next = await t.start({port: h.port});
  await next.stop();
});

it('host retains the actual SDK-returned ID when the protected raw connection key already identifies its existing connection', async () => {
  const t = await unit();
  t.p.connectionKey = connectionId;
  await t.save();
  const h = await t.start();
  try {
    const before = t.store.all(ZoomOAuthState).length;
    const outcome = await h.begin().then(result => ({returned: result.connectionId === connectionId}), () => ({returned: false}));
    expect({returnedExisting: outcome.returned, stateWrites: t.store.all(ZoomOAuthState).length - before, providerCalls: t.provider.mock.calls.length}).toEqual({returnedExisting: true, stateWrites: 1, providerCalls: 0});
  } finally { await h.stop(); }
});

it('profile access mode and canonical key encoding fail closed, restored valid owners and inputs get the same key', async () => {
  const t = await unit();
  const stable = t.keys.values.KEY;
  if (!stable) throw new Error('unit missing key');
  await chmod(t.file, 0o644);
  await expect(loadLiveProfile(t.file)).rejects.toThrow(/^Live profile refused$/);
  await chmod(t.file, 0o600);
  t.keys.values.KEY = stable.slice(0, -1);
  await t.save();
  await expect(loadLiveProfile(t.file)).rejects.toThrow(/^Live profile refused$/);
  t.keys.values.KEY = stable;
  await t.save();
  expect((await loadLiveProfile(t.file)).readPersistentKey('unit-kid')).toEqual(Uint8Array.from(Buffer.alloc(32, 11)));
});

it('a mismatched physical data root refuses before bootstrap and correct root begins successfully', async () => {
  const t = await unit();
  const root = t.store.dataRoot;
  t.store.dataRoot = () => t.p.privateStore.dataRoot + '/other';
  await expect(t.start()).rejects.toThrow();
  expect(t.store.graphQuery).not.toHaveBeenCalled();
  expect(t.provider).not.toHaveBeenCalled();
  t.store.dataRoot = root;
  const h = await t.start();
  try { await expect(h.begin()).resolves.toMatchObject({connectionId: expect.any(String)}); } finally { await h.stop(); }
});


it('public surface hides runtime and unprepared raw SDK start is denied before worker effects', async () => {
  const t = await unit('send'), host = await t.start();
  try {
    expect(Object.keys(host).sort()).toEqual(['begin', 'discover', 'port', 'prepareDelivery', 'providerPreflight', 'providerTest', 'read', 'startDelivery', 'status', 'stop']);
    const before = structuredClone(t.store.rows), calls = t.provider.mock.calls.length;
    await expect(host.providerTest()).rejects.toThrow('Live host refused');
    expect(await host.providerPreflight()).toEqual({state: 'refused', phase: 'approval', category: 'invalid-approval'});
    await expect(runtimeOf(host).start()).rejects.toThrow();
    expect(runtimeOf(host).components.worker.running).toBe(false);
    expect(runtimeOf(host).components.services.tasks.started).toBe(false);
    expect(t.store.rows).toEqual(before); expect(t.provider.mock.calls.length).toBe(calls); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('wrong state and concurrent callback cannot replace or clear the one pending SDK authorization', async () => {
  const t = await unit(), host = await t.start(), begun = await oauth(host);
  const before = structuredClone(t.store.rows);
  expect((await request(host.port, '/callback?code=unit-code&state=wrong')).status).toBe(403);
  expect(t.store.rows).toEqual(before); expect(t.provider).not.toHaveBeenCalled();
  await expect(host.begin()).rejects.toThrow('Live host refused'); expect(t.store.rows).toEqual(before);
  const entered = deferred<void>(), release = deferred<void>(), real = t.provider.getMockImplementation();
  if (!real) throw new Error('unit provider missing');
  t.provider.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === '/oauth/token') { entered.resolve(); await release.promise; }
    return real(input, init);
  });
  const first = request(host.port, begun.path);
  await entered.promise;
  try {
    expect((await request(host.port, begun.path)).status).toBe(403);
    await expect(host.begin()).rejects.toThrow('Live host refused');
  } finally { release.resolve(); }
  expect((await first).status).toBe(200); expect(t.provider).toHaveBeenCalledTimes(2);
  expect((await request(host.port, begun.path)).status).toBe(403);
  await host.stop();
});

it('preparation snapshots explicit apply intent; default refuses drift without writes, apply and restart are idempotent', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; t.p.reminderPolicy.offsetsMinutes = [20]; await t.save();
  const host = await t.start(), runtime = runtimeOf(host), before = structuredClone(t.store.rows);
  const entered = deferred<void>(), release = deferred<void>(), read = runtime.components.services.grants.read.bind(runtime.components.services.grants);
  const spy = vi.spyOn(runtime.components.services.grants, 'read').mockImplementationOnce(async (...args) => { entered.resolve(); await release.promise; return read(...args); });
  const intent = {applyApprovedCohort: false}, check = host.prepareDelivery(intent);
  await entered.promise; intent.applyApprovedCohort = true; release.resolve();
  expect(await check).toEqual({state: 'refused', changed: 0}); spy.mockRestore();
  expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0); await expect(host.startDelivery()).rejects.toThrow();
  expect(await host.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'prepared', changed: 2});
  const applied = structuredClone(t.store.rows); expect(await host.prepareDelivery()).toEqual({state: 'prepared', changed: 0}); expect(t.store.rows).toEqual(applied);
  await host.stop(); const restarted = await t.start();
  expect(await restarted.prepareDelivery()).toEqual({state: 'prepared', changed: 0}); expect(t.store.rows).toEqual(applied); expect(t.mails).toHaveLength(0);
  await restarted.stop();
});

it('unrelated enabled connection refuses even explicit apply with no settings mutation', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save(); const host = await t.start();
  try {
    const runtime = runtimeOf(host);
    await runtime.runNative(t.operator, c => c.services.organizer.setConnectionReminderPolicy(t.operator, {connectionId, expectedRevision: null, policy: {...policyBase, enabled: true}}));
    const before = structuredClone(t.store.rows);
    expect(await host.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'refused', changed: 0});
    await expect(host.startDelivery()).rejects.toThrow(); expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0); expect((await host.status()).running).toBe(false);
  } finally { await host.stop(); }
});

it('revision failure after an approved audience write reports partial and never starts; retry uses current revisions', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; t.p.reminderPolicy.offsetsMinutes = [20]; await t.save(); const host = await t.start();
  try {
    await runtimeOf(host).runNative(t.operator, async c => {
      const session = (await c.services.organizer.overview(t.operator)).sessions.find(row => t.p.selectedMeetingIds.includes(row.providerSessionId))!;
      const current = await c.services.organizer.getProviderAudience(t.operator, {sessionId: session.id});
      await c.services.organizer.setProviderAudience(t.operator, {sessionId: session.id, expectedRevision: current.audience!.revision, enabled: false});
    });
    const setter = vi.spyOn(runtimeOf(host).components.services.organizer, 'setSeriesReminderPolicy').mockRejectedValueOnce(new Error('synthetic revision conflict'));
    expect(await host.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'partial', changed: 1});
    expect((await host.status())).toMatchObject({prepared: false, running: false}); await expect(host.startDelivery()).rejects.toThrow(); expect(t.mails).toHaveLength(0);
    setter.mockRestore(); expect(await host.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'prepared', changed: 2});
    expect(await host.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
  } finally { await host.stop(); }
});


it('reads explicit preparation intent once and contains throwing getters without mutation', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; t.p.reminderPolicy.offsetsMinutes = [20]; await t.save();
  const host = await t.start();
  try {
    const before = structuredClone(t.store.rows); let falseReads = 0;
    const verify = Object.defineProperty({}, 'applyApprovedCohort', {enumerable: true, get() { falseReads += 1; if (falseReads > 1) throw new Error('synthetic private getter'); return false; }});
    expect(await host.prepareDelivery(verify)).toEqual({state: 'refused', changed: 0});
    expect(falseReads).toBe(1); expect(t.store.rows).toEqual(before);
    const throwing = Object.defineProperty({}, 'applyApprovedCohort', {enumerable: true, get() { throw new Error('synthetic private getter', {cause: 'synthetic private cause'}); }});
    const failure = await host.prepareDelivery(throwing).then(() => { throw new Error('expected refusal'); }, error => error);
    expect(failure).toBeInstanceOf(Error); expect(failure.message).toBe('Live host refused'); expect(failure.cause).toBeUndefined();
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
    let trueReads = 0;
    const apply = Object.defineProperty({}, 'applyApprovedCohort', {enumerable: true, get() { trueReads += 1; if (trueReads > 1) throw new Error('synthetic second read'); return true; }});
    expect(await host.prepareDelivery(apply)).toEqual({state: 'prepared', changed: 2}); expect(trueReads).toBe(1);
    expect(await host.prepareDelivery({applyApprovedCohort: false})).toEqual({state: 'prepared', changed: 0}); expect((await host.status()).running).toBe(false);
  } finally { await host.stop(); }
});

it.each(['close', 'destroy', 'error'] as const)('terminal stdin %s retires and drains the host and permits replacement', async kind => {
  const t = await unit(), stdin = new PassThrough(); stdin.resume(); const host = await t.start({stdin});
  const listeners = {end: stdin.listenerCount('end'), close: stdin.listenerCount('close'), error: stdin.listenerCount('error')};
  if (kind === 'close') stdin.emit('close');
  else if (kind === 'error') stdin.emit('error', new Error('synthetic private stream error', {cause: 'synthetic secret'}));
  else { const closed = once(stdin, 'close'); stdin.destroy(); await closed; }
  await expect(host.begin()).rejects.toThrow('Live host refused'); await host.stop(); await host.stop();
  expect(stdin.listenerCount('end')).toBeLessThan(listeners.end);
  expect(stdin.listenerCount('close')).toBeLessThan(listeners.close);
  expect(stdin.listenerCount('error')).toBeLessThan(listeners.error);
  const replacement = await t.start({port: host.port}); await expect(replacement.begin()).resolves.toHaveProperty('authorizationUrl'); await replacement.stop();
});

it('already errored or destroyed input refuses before profile and dataset effects', async () => {
  for (const error of [undefined, new Error('synthetic private initial error')]) {
    const t = await unit(), stdin = new PassThrough(); stdin.on('error', () => {});
    const closed = new Promise<void>(resolve => stdin.once('close', resolve)); stdin.destroy(error); await closed;
    await expect(t.start({stdin, profilePath: '/no-synthetic-profile-should-be-read'})).rejects.toThrow(/^Live host refused$/);
    expect(t.factory).not.toHaveBeenCalled(); expect(t.provider).not.toHaveBeenCalled();
  }
});

it('disabled READ imports metadata and explicit disabled audience without fetching participants; enabled READ reconciles', async () => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  for (const enabled of [false, true]) {
    const t = await unit(); t.p.selectedMeetingIds = meetingIds.slice(0, 1); t.p.audience.enabled = enabled; await t.save();
    const host = await t.start();
    try {
      const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
      t.fetchCalls.length = 0;
      expect(await host.read()).toEqual({imported: 1, reconciled: enabled ? 1 : 0, disabled: enabled ? 0 : 1, preview: 0});
      const runtime = runtimeOf(host), rows = await runtime.runNative(t.operator, c => c.services.organizer.overview(t.operator));
      const session = rows.sessions.find(row => row.connectionId === authorized.id); if (!session) throw new Error('unit missing imported session');
      expect(await runtime.runNative(t.operator, c => c.services.organizer.getProviderAudience(t.operator, {sessionId: session.id}))).toMatchObject({audience: {enabled}});
      expect(t.fetchCalls.some(path => path.endsWith('/registrants'))).toBe(enabled);
      expect((await host.status()).running).toBe(false); expect(t.mails).toHaveLength(0);
    } finally { await host.stop(); }
  }
});


it('discovery paginates the native organizer with a persisted grant, projects requested metadata only and never imports', async () => {
  const t = await unit(), first = await t.start(), authorized = await oauth(first);
  expect((await request(first.port, authorized.path)).status).toBe(200);
  await first.stop();
  const host = await t.start();
  const before = structuredClone(t.store.rows), requested = ['Requested with passcode', 'Requested without passcode'];
  const gate = deferred<Response>(), cursors: (string | null)[] = [];
  t.provider.mockClear();
  t.provider.mockImplementation(async input => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/v2/users/fixture-host/meetings');
    cursors.push(url.searchParams.get('next_page_token'));
    if (!url.searchParams.has('next_page_token')) return gate.promise;
    expect(url.searchParams.get('next_page_token')).toBe('page2');
    return Response.json({meetings: [{id: meetingIds[1], topic: requested[1]}, {id: meetingIds[0], topic: 'Requested with passcode'}]});
  });
  try {
    const pending = host.discover({titles: requested});
    await vi.waitFor(() => expect(t.provider).toHaveBeenCalledOnce());
    requested[0] = 'caller mutation';
    gate.resolve(Response.json({meetings: [{id: meetingIds[0], topic: 'Requested with passcode'}, {id: meetingIds[2], topic: 'PRIVATE-UNRELATED', join_url: 'https://private.example', email: 'private@example.test'}], next_page_token: 'page2'}));
    const result = await pending;
    expect(result).toEqual({meetings: [{title: 'Requested with passcode', state: 'matched', meetingId: meetingIds[0]}, {title: requested[1], state: 'matched', meetingId: meetingIds[1]}]});
    expect(cursors).toEqual([null, 'page2']);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|private|token|url/);
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
    expect((await host.status())).toMatchObject({prepared: false, running: false});
    expect(runtimeOf(host).components.services.tasks.started).toBe(false);
  } finally { await host.stop(); }
});

it('discovery returns finite missing and ambiguous outcomes without choosing a duplicate title', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  const before = structuredClone(t.store.rows);
  t.provider.mockImplementation(async () => Response.json({meetings: [{id: meetingIds[0], topic: 'Repeated'}, {id: meetingIds[1], topic: 'Repeated'}, {id: meetingIds[2], topic: 'missing'}]}));
  try {
    expect(await host.discover({titles: ['Repeated', 'Missing']})).toEqual({meetings: [{title: 'Repeated', state: 'ambiguous'}, {title: 'Missing', state: 'missing'}]});
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('discovery rejects repeat pagination and invalid selection without mutation or raw diagnostics', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  const before = structuredClone(t.store.rows);
  t.provider.mockClear(); t.provider.mockImplementation(async () => Response.json({meetings: [], next_page_token: 'PRIVATE-REPEATED'}));
  try {
    for (const titles of [[], ['same', 'same'], [''], ['invalid\n']]) await expect(host.discover({titles})).rejects.toThrow(/^Live host refused$/);
    expect(t.provider).not.toHaveBeenCalled();
    await expect(host.discover({titles: ['Requested']})).rejects.toThrow(/^Live host refused$/);
    expect(t.provider).toHaveBeenCalledTimes(2); expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('discovery requires the existing grant and READ mode, and stopped hosts cannot list', async () => {
  for (const stage of ['read', 'send'] as const) {
    const t = await unit(stage), host = await t.start();
    try {
      await expect(host.discover({titles: ['Requested']})).rejects.toThrow(/^Live host refused$/);
      expect(t.provider).not.toHaveBeenCalled(); expect(t.mails).toHaveLength(0);
    } finally { await host.stop(); }
    await expect(host.discover({titles: ['Requested']})).rejects.toThrow(/^Live host refused$/);
  }
});

it('abort during discovery discards late results and prevents later pages', async () => {
  const t = await unit(), ctl = new AbortController(), host = await t.start({signal: ctl.signal}), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  const gate = deferred<Response>(); t.provider.mockClear(); t.provider.mockImplementation(() => gate.promise);
  const pending = host.discover({titles: ['Requested']});
  const refused = expect(pending).rejects.toThrow(/^Live host refused$/);
  await vi.waitFor(() => expect(t.provider).toHaveBeenCalledOnce()); ctl.abort();
  gate.resolve(Response.json({meetings: [{id: meetingIds[0], topic: 'Requested'}], next_page_token: 'next'}));
  await refused; await host.stop(); expect(t.provider).toHaveBeenCalledOnce(); expect(t.mails).toHaveLength(0);
});


it('discovery permits normal SDK grant refresh without a new begin, and page-two IDs remain readable', async () => {
  vi.useFakeTimers({toFake: ['Date']}); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const t = await unit(), first = await t.start(), authorized = await oauth(first);
  expect((await request(first.port, authorized.path)).status).toBe(200); await first.stop();
  vi.setSystemTime(new Date('2026-12-01T02:00:00Z'));
  t.p.audience.enabled = false; await t.save();
  const host = await t.start(), requests: {path: string; body: string}[] = [];
  t.provider.mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({path: url.pathname, body: String(init?.body ?? '')});
    if (url.pathname.endsWith('/meetings') && url.pathname.includes('/users/')) return Response.json(url.searchParams.has('next_page_token') ? {meetings: t.p.selectedMeetingIds.map((id, index) => ({id, topic: 'Requested ' + index}))} : {meetings: [{id: meetingIds[2], topic: 'Other'}], next_page_token: 'second'});
    return providerResponse(input);
  });
  try {
    expect((await host.discover({titles: ['Requested 0', 'Requested 1']})).meetings).toEqual(t.p.selectedMeetingIds.map((id, index) => ({title: 'Requested ' + index, state: 'matched', meetingId: id})));
    const refreshes = requests.filter(r => r.path === '/oauth/token');
    expect(refreshes).toHaveLength(1); expect(new URLSearchParams(refreshes[0]!.body).get('grant_type')).toBe('refresh_token');
    expect(await host.read()).toEqual({imported: 2, reconciled: 0, disabled: 2, preview: 0});
    expect(requests.filter(r => r.path === '/oauth/token')).toHaveLength(1);
    expect(requests.some(r => r.path.endsWith('/registrants'))).toBe(false);
    expect(requests.some(r => r.path === '/v2/meetings/' + meetingIds[2])).toBe(false);
    expect(t.mails).toHaveLength(0); expect((await host.status()).running).toBe(false);
  } finally { await host.stop(); }
});


it('discovery snapshots own dense title values once before validation or provider work', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  t.provider.mockClear(); t.provider.mockImplementation(async () => Response.json({meetings: [{id: '00123456789012345678901234567890', topic: 'Requested'}]}));
  try {
    await expect(host.discover({titles: Array<string>(1)})).rejects.toThrow(/^Live host refused$/);
    const inherited = Array<string>(1); Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), {0: 'Requested'}));
    await expect(host.discover({titles: inherited})).rejects.toThrow(/^Live host refused$/);
    const invalid = ['Requested']; let invalidReads = 0;
    Object.defineProperty(invalid, 0, {get: () => { invalidReads += 1; return ''; }});
    await expect(host.discover({titles: invalid})).rejects.toThrow(/^Live host refused$/);
    expect(invalidReads).toBe(1); expect(t.provider).not.toHaveBeenCalled();
    const changing = ['Requested']; let reads = 0;
    Object.defineProperty(changing, 0, {get: () => ++reads === 1 ? 'Requested' : ''});
    expect(await host.discover({titles: changing})).toEqual({meetings: [{title: 'Requested', state: 'matched', meetingId: '00123456789012345678901234567890'}]});
    expect(reads).toBe(1); expect(t.provider).toHaveBeenCalledOnce();
  } finally { await host.stop(); }
});

it('public discovery refuses a nondecimal provider ID and preserves decimal strings without coercion', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  try {
    for (const id of ['invalid-id', 'https://PRIVATE.invalid', '0123456789012345678901234567890']) {
      t.provider.mockImplementation(async () => Response.json({meetings: [{id, topic: 'Requested'}]}));
      if (id.startsWith('0')) expect(await host.discover({titles: ['Requested']})).toEqual({meetings: [{title: 'Requested', state: 'matched', meetingId: id}]});
      else await expect(host.discover({titles: ['Requested']})).rejects.toThrow(/^Live host refused$/);
    }
  } finally { await host.stop(); }
});


it('explicit prefix search trims and folds case, paginates, preserves actual titles and distinct IDs without importing', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  const before = structuredClone(t.store.rows), seen: (string | null)[] = [];
  t.provider.mockImplementation(async input => {
    const url = new URL(String(input)); expect(url.pathname).toBe('/v2/users/fixture-host/meetings');
    seen.push(url.searchParams.get('next_page_token'));
    return Response.json(url.searchParams.has('next_page_token') ? {meetings: [{id: '0001', topic: 'REQUESTED Test - One'}, {id: '0002', topic: 'REQUESTED Test - One'}, {id: meetingIds[1], topic: 'requested test - Two'}]} : {meetings: [{id: '0001', topic: 'REQUESTED Test - One', join_url: 'PRIVATE-URL'}, {id: 'BAD-UNRELATED', topic: 'PRIVATE unrelated', email: 'private@example.test'}], next_page_token: 'page2'});
  });
  try {
    expect(await host.discover({titlePrefix: '  ReQuEsTeD TeSt  '})).toEqual({meetings: [{title: 'REQUESTED Test - One', state: 'matched', meetingId: '0001'}, {title: 'REQUESTED Test - One', state: 'matched', meetingId: '0002'}, {title: 'requested test - Two', state: 'matched', meetingId: meetingIds[1]}]});
    expect(seen).toEqual([null, 'page2']);
    expect(await host.discover({titlePrefix: 'No matches'})).toEqual({meetings: []});
    expect(await host.discover({titles: ['requested test - one']})).toEqual({meetings: [{title: 'requested test - one', state: 'missing'}]});
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0); expect((await host.status()).running).toBe(false);
  } finally { await host.stop(); }
});

it('discovery refuses missing/mixed selectors before provider work and captures prefix getters once', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200); t.provider.mockClear();
  t.provider.mockImplementation(async () => Response.json({meetings: [{id: '0001', topic: 'Requested test'}]}));
  try {
    const invalid = [{}, {titles: ['Requested'], titlePrefix: 'Requested'}, {titlePrefix: ''}, {titlePrefix: '   '}, {titlePrefix: 'Requ\nested'}, {titlePrefix: undefined}, {titlePrefix: 42}];
    for (const selection of invalid) {
      // @ts-expect-error Intentional malformed external selection, rejected before provider access.
      await expect(host.discover(selection)).rejects.toThrow(/^Live host refused$/);
    }
    await expect(host.discover({get titlePrefix(): string { throw new Error('PRIVATE-prefix'); }})).rejects.toThrow(/^Live host refused$/);
    expect(t.provider).not.toHaveBeenCalled();
    let reads = 0;
    const selection = {get titlePrefix() { return ++reads === 1 ? '  ReQuEsTeD  ' : 'WRONG'; }};
    expect(await host.discover(selection)).toEqual({meetings: [{title: 'Requested test', state: 'matched', meetingId: '0001'}]});
    expect(reads).toBe(1); expect(t.provider).toHaveBeenCalledOnce();
  } finally { await host.stop(); }
});

it('prefix result IDs retain the same numeric-string validation', async () => {
  const t = await unit(), host = await t.start(), authorized = await oauth(host);
  expect((await request(host.port, authorized.path)).status).toBe(200);
  t.provider.mockImplementation(async () => Response.json({meetings: [{id: 'PRIVATE-ID', topic: 'Requested test'}]}));
  try { await expect(host.discover({titlePrefix: 'Requested'})).rejects.toThrow(/^Live host refused$/); }
  finally { await host.stop(); }
});


it.each([
  ['grant', 'grant'], ['list', 'listImportable'], ['import', 'importSession'],
  ['audience-get', 'getProviderAudience'], ['audience-set', 'setProviderAudience'],
  ['registry', 'reconcileProviderRegistrants'], ['overview', 'overview'], ['preview', 'preview'],
] as const)('READ records only the closed %s stage on failure and clears it after a successful retry', async (stage, method) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const t = await unit(); t.p.selectedMeetingIds = meetingIds.slice(0, 1); await t.save();
  const host = await t.start();
  try {
    expect((await host.status())).toEqual({stage: 'read', prepared: false, running: false, stopped: false, failures: 0});
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    const runtime = runtimeOf(host);
    const fault = new Error('PRIVATE-READ-CAUSE', {cause: 'PRIVATE-TOKEN'});
    if (method === 'grant') vi.spyOn(runtime.components.services.grants, 'read').mockRejectedValueOnce(fault);
    else vi.spyOn(runtime.components.services.organizer, method).mockRejectedValueOnce(fault);
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect((await host.status()).lastReadFailure).toEqual({stage, category: 'unavailable'});
    expect(JSON.stringify((await host.status()))).not.toContain('PRIVATE');
    const observation = (await host.status()).lastReadFailure!; observation.category = 'stale';
    expect((await host.status()).lastReadFailure?.category).toBe('unavailable');
    expect(await host.read()).toMatchObject({imported: 1, reconciled: 1});
    expect(Object.hasOwn((await host.status()), 'lastReadFailure')).toBe(false);
    expect(t.mails).toHaveLength(0); expect((await host.status()).running).toBe(false);
  } finally { await host.stop(); }
  expect((await host.status()).stopped).toBe(true);
});

it.each(['setup-required', 'stale', 'repair-required'] as const)('READ preserves the closed registry result %s without counts or private details', async category => {
  const t = await unit(), host = await t.start();
  try {
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    vi.spyOn(runtimeOf(host).components.services.organizer, 'reconcileProviderRegistrants').mockResolvedValueOnce({state: category, counts: {present: 9, approved: 8, pending: 7, rejected: 6, missing: 5}});
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect((await host.status()).lastReadFailure).toEqual({stage: 'registry', category});
    expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it.each([true, false])('READ maps only the actual typed setup exception (typed=%s), never an arbitrary code/message', async typed => {
  const t = await unit(), host = await t.start();
  try {
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    const error = typed ? new ProviderRegistrySetupRequiredError() : Object.assign(new Error('PRIVATE-SETUP'), {code: 'setup-required', cause: 'PRIVATE-CAUSE'});
    vi.spyOn(runtimeOf(host).components.services.organizer, 'reconcileProviderRegistrants').mockRejectedValueOnce(error);
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect((await host.status()).lastReadFailure).toEqual({stage: 'registry', category: typed ? 'setup-required' : 'unavailable'});
    expect(JSON.stringify((await host.status()))).not.toContain('PRIVATE');
  } finally { await host.stop(); }
});

it('aborted READ retains only its finite stage and never revives the stopped host', async () => {
  const t = await unit(), abort = new AbortController(), host = await t.start({signal: abort.signal});
  const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
  const pending = deferred<never>();
  const list = vi.spyOn(runtimeOf(host).components.services.organizer, 'listImportable').mockImplementationOnce(() => pending.promise);
  const reading = expect(host.read()).rejects.toThrow(/^Live host refused$/);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  abort.abort(); pending.reject(new Error('PRIVATE-ABORT')); await reading; await host.stop();
  expect((await host.status())).toMatchObject({stopped: true, running: false, lastReadFailure: {stage: 'list', category: 'unavailable'}});
  await expect(host.read()).rejects.toThrow(/^Live host refused$/); await host.stop();
  expect(t.mails).toHaveLength(0); expect(JSON.stringify((await host.status()))).not.toContain('PRIVATE');
});


it('READ captures the registry state once before mapping its closed diagnostic', async () => {
  const t = await unit(), host = await t.start(); let reads = 0;
  try {
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    vi.spyOn(runtimeOf(host).components.services.organizer, 'reconcileProviderRegistrants').mockResolvedValueOnce({
      get state(): 'stale' | 'synced' { reads += 1; return reads === 1 ? 'stale' : 'synced'; },
      counts: {present: 0, approved: 0, pending: 0, rejected: 0, missing: 0},
    });
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect(reads).toBe(1); expect((await host.status()).lastReadFailure).toEqual({stage: 'registry', category: 'stale'});
  } finally { await host.stop(); }
});


it('actual registry provider failure reaches only the safe failed-READ observation and clears on retry', async () => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const t = await unit(); t.p.selectedMeetingIds = meetingIds.slice(0, 1); await t.save();
  const host = await t.start();
  try {
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    t.provider.mockImplementation(async input => new URL(String(input)).pathname.endsWith('/registrants') ? new Response('PRIVATE-PROVIDER-BODY', {status: 403}) : providerResponse(input));
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect((await host.status()).lastReadFailure).toEqual({stage: 'registry', category: 'stale', registry: {site: 'provider-list', kind: 'zoom-api', code: 'http-403'}});
    const result = (await host.status()).lastReadFailure!; if (!result.registry) throw new Error('Missing test diagnostic');
    expect(Object.isFrozen(result.registry)).toBe(false); // Status owns a detached copy.
    expect(JSON.stringify((await host.status()))).not.toContain('PRIVATE');
    Object.assign(result.registry, {kind: 'unexpected'}); expect((await host.status()).lastReadFailure?.registry?.kind).toBe('zoom-api');
    t.provider.mockImplementation(async input => providerResponse(input));
    expect(await host.read()).toMatchObject({imported: 1, reconciled: 1});expect((await host.status())).not.toHaveProperty('lastReadFailure');expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('actual post-audience registry query failure identifies its inner source without exposing the query', async () => {
  const t = await unit(), host = await t.start();let registry = false;
  try {
    const authorized = await oauth(host); expect((await request(host.port, authorized.path)).status).toBe(200);
    const organizer = runtimeOf(host).components.services.organizer, setAudience = organizer.setProviderAudience.bind(organizer);
    vi.spyOn(organizer, 'setProviderAudience').mockImplementation(async (...args) => {const result = await setAudience(...args);registry = true;return result;});
    const select = t.f.raw.selectQuery.bind(t.f.raw);
    t.f.raw.selectQuery = async (query: Parameters<typeof select>[0]) => {if (registry) throw new Error('PRIVATE-QUERY-TEXT');return select(query);};
    await expect(host.read()).rejects.toThrow(/^Live host refused$/);
    expect((await host.status()).lastReadFailure).toEqual({stage: 'registry', category: 'unavailable', registry: {site: 'session-read', kind: 'unexpected'}});
    expect(JSON.stringify((await host.status()))).not.toContain('PRIVATE');expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});


it.each(['extra', 'missing', 'changed'] as const)('fixed cohort refuses %s native registry drift before a provider send', async kind => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const host = await t.start();
  try {
    expect(await host.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'prepared', changed: 2});
    expect(await host.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
    expect(t.mails).toHaveLength(0);
    const rows = t.store.all(SessionProviderRegistrant) as {id: string; dataRevision: string}[];
    if (kind === 'extra') rows.push({...rows[0]!, id: rows[0]!.id + '-extra'});
    else if (kind === 'missing') rows.pop();
    else rows[0]!.dataRevision = 'changed';
    await expect(host.startDelivery()).rejects.toThrow('Live host refused');
    expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});

it('encrypted address approval mismatch refuses preparation without exposing plaintext or sending', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const approval = t.p.deliveryApproval!;
  const codec = new ZoomPrivateCodec({activeKeyId: t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  approval.envelope = codec.seal({version: 1, addresses: ['WRONG-PRIVATE@example.test', 'second@example.test'], meetingIds: t.p.selectedMeetingIds, deadline: approval.deadline}, JSON.stringify(['operator-pilot-four-reminder-approval', t.p.runtime.organizationId, t.p.runtime.applicationId, t.p.runtime.environmentId, 'main', t.p.connectionKey, approval.runId]));
  await t.save(); const host = await t.start();
  try {
    expect(await host.prepareDelivery()).toEqual({state: 'refused', changed: 0});
    expect(JSON.stringify(await host.status())).not.toContain('PRIVATE'); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});


it('unchanged cohort runs through the actual worker once; accepted durable history and encrypted pin survive restart', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const host = await startScheduledSend(t);
  const worker = vi.spyOn(runtimeOf(host).components.worker, 'reconcileNow');
  await vi.advanceTimersByTimeAsync(1); expect(worker).toHaveBeenCalledTimes(1); await worker.mock.results[0]!.value;
  expect(t.mails).toHaveLength(4);
  expect((await host.status()).delivery).toMatchObject({expected: 4, accepted: 4, uncertain: 0, blocked: false});
  const encrypted = await readFile(t.p.deliveryApproval!.statePath, 'utf8');
  expect(encrypted).not.toContain('first@example.test'); expect(encrypted).not.toContain('https://zoom.us/'); expect(encrypted).not.toContain('fixture-reg');
  await host.stop();
  const again = await t.start();
  try {
    expect(await again.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
    expect((await again.status()).delivery).toMatchObject({accepted: 4});
    await again.startDelivery(); const poll = vi.spyOn(runtimeOf(again).components.worker, 'reconcileNow');
    await vi.advanceTimersByTimeAsync(1); expect(poll).toHaveBeenCalledOnce(); await poll.mock.results[0]!.value;
    expect(t.mails).toHaveLength(4);
  } finally { await again.stop(); }
});

it('a credential-await cohort change is rejected by actual beforeSend without nested-lock deadlock or mail', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const entered = deferred<void>(), release = deferred<void>();
  t.holdAuthorization(async () => { entered.resolve(); await release.promise; });
  const host = await startScheduledSend(t);
  const work = expect(runtimeOf(host).components.worker.reconcileNow()).rejects.toThrow('Some notification work failed');
  await entered.promise;
  const rows = t.store.all(SessionProviderRegistrant) as {dataRevision: string}[]; rows[0]!.dataRevision = 'foreign-change';
  release.resolve(); await work;
  expect(t.mails).toHaveLength(0); expect((await host.status()).delivery?.blocked).toBe(true);
  await host.stop();
});

it('uncertain mail stops the cohort and restart never resets or resends its durable evidence', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const original = t.provider.getMockImplementation()!;
  t.provider.mockImplementation(async (...args) => {
    const response = await original(...args);
    return String(args[0]).startsWith('https://mail.example.test/') ? Response.json({message: 'private synthetic uncertainty'}, {status: 503}) : response;
  });
  const host = await startScheduledSend(t);
  await expect(runtimeOf(host).components.worker.reconcileNow()).rejects.toThrow('Some notification work failed');
  expect(t.mails).toHaveLength(1); expect((await host.status()).delivery).toMatchObject({uncertain: 1, blocked: true});
  await host.stop(); const again = await t.start();
  try {
    expect((await again.prepareDelivery()).state).toBe('refused');
    await expect(again.startDelivery()).rejects.toThrow('Live host refused'); expect(t.mails).toHaveLength(1);
  } finally { await again.stop(); }
});

it('duplicate personal URLs refuse before schedule observations or delivery', async () => {
  const {t} = await prepared(); t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail'; await t.save();
  const host = await t.start(); const before = structuredClone(t.store.rows);
  const original = MainProviderRegistryStore.prototype.open;
  vi.spyOn(MainProviderRegistryStore.prototype, 'open').mockImplementation(async function (this: MainProviderRegistryStore, ctx, ref) {
    const value = await original.call(this, ctx, ref); return {...value, joinUrl: 'https://zoom.us/j/123?tk=same-private'};
  });
  try {
    expect(await host.prepareDelivery()).toEqual({state: 'refused', changed: 0});
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
  } finally { await host.stop(); }
});


async function nowFixture(mode: 'valid' | 'valid-scheduled' | 'wrong-offset' | 'extra-due') {
  const {t} = await prepared(t => {
    const original = t.provider.getMockImplementation()!;
    t.provider.mockImplementation(async (...args) => {
      const response = await original(...args), url = new URL(String(args[0]));
      if (meetingIds.slice(0, 2).some(id => url.pathname === '/v2/meetings/' + id)) {
        const body = await response.json();
        if (url.pathname === '/v2/meetings/' + meetingIds[1]) body.start_time = mode === 'extra-due' ? '2026-12-01T01:01:00Z' : '2026-12-02T01:00:00Z';
        body.occurrences[0].start_time = body.start_time;
        if (mode === 'valid-scheduled') { body.type = 2; delete body.occurrences; }
        return Response.json(body);
      }
      return response;
    });
  });
  t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail';
  t.p.reminderPolicy = {...t.p.reminderPolicy, offsetsMinutes: mode === 'extra-due' ? [29, 30] : mode === 'wrong-offset' ? [30, 1469] : [29, 1469], lateGraceMinutes: 5, expiryMinutesAfterStart: 10};
  const sendAt = '2026-12-01T00:31:00.000Z', deadline = '2026-12-01T00:36:00.000Z', runId = 'synthetic-now';
  const codec = new ZoomPrivateCodec({activeKeyId: t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  t.p.deliveryApproval = {runId, sendAt, deadline, statePath: join(t.folder, 'now-pin.aead'), envelope: codec.seal({version: 1, addresses: ['first@example.test', 'second@example.test'], meetingIds: t.p.selectedMeetingIds, sendAt, deadline}, JSON.stringify(['operator-pilot-four-reminder-approval', t.p.runtime.organizationId, t.p.runtime.applicationId, t.p.runtime.environmentId, 'main', t.p.connectionKey, runId]))};
  await t.save(); return t;
}

it.each(['valid', 'valid-scheduled', 'wrong-offset', 'extra-due'] as const)('NOW native two-offset projection %s retains real meeting times and never sends cross-offset work', async mode => {
  const t = await nowFixture(mode);
  const host = await t.start();
  try {
    const preparation = await host.prepareDelivery({applyApprovedCohort: true});
    expect(t.mails).toHaveLength(0);
    if (mode !== 'valid' && mode !== 'valid-scheduled') {
      expect(preparation.state).not.toBe('prepared'); await expect(host.startDelivery()).rejects.toThrow('Live host refused'); return;
    }
    expect(preparation.state).toBe('prepared'); expect((await host.status()).delivery?.expected).toBe(4);
    await host.startDelivery(); const poll = vi.spyOn(runtimeOf(host).components.worker, 'reconcileNow');
    await vi.advanceTimersByTimeAsync(61000);
    expect(poll.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(t.mails).toHaveLength(4); expect((await host.status()).delivery?.accepted).toBe(4);
    await vi.advanceTimersByTimeAsync(60000); expect(t.mails).toHaveLength(4);
  } finally { await host.stop(); }
});


it('the final scoped await cannot carry a mail POST across the approved deadline', async () => {
  const deadline = Date.parse('2026-12-01T00:36:00.000Z');
  const edge = async (ordinal: number, offset: number) => {
    const t = await nowFixture('valid-scheduled'); let credentials = 0, reads = 0, firstReadCount = 0, firstAt = 0;
    t.holdAuthorization(async () => { credentials += 1; });
    const prior = t.f.raw.selectQuery.bind(t.f.raw);
    vi.spyOn(t.f.raw, 'selectQuery').mockImplementation(async (...args) => {
      const value = await prior(...args);
      if (credentials === 1 && !firstReadCount) { reads += 1; if (reads === ordinal) vi.setSystemTime(deadline + offset); }
      return value;
    });
    const original = t.provider.getMockImplementation()!;
    t.provider.mockImplementation(async (...args) => {
      if (new URL(String(args[0])).hostname === 'mail.example.test' && !firstReadCount) { firstReadCount = reads; firstAt = Date.now() - deadline; }
      return original(...args);
    });
    const host = await t.start();
    try {
      expect((await host.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
      await host.startDelivery(); vi.setSystemTime(deadline - 1);
      const poll = runtimeOf(host).components.worker.reconcileNow();
      if (ordinal < 0) await poll;
      else {
        // An expired reminder can be skipped before the transport is reached.
        await poll.catch(error => expect(error).toMatchObject({message: 'Some notification work failed'}));
        expect(reads).toBeGreaterThanOrEqual(ordinal);
        expect(Date.now()).toBe(deadline + offset);
      }
      return {firstReadCount, firstAt, posts: t.mails.length};
    } finally { await host.stop(); }
  };
  const before = await edge(-1, 0);
  expect(before.posts).toBe(4); expect(before.firstAt).toBe(-1); expect(before.firstReadCount).toBeGreaterThan(0);
  expect((await edge(before.firstReadCount, 0)).posts).toBe(0);
  expect((await edge(before.firstReadCount, 1)).posts).toBe(0);
});


async function threeAccepted(targetProjecting = true) {
  const t = await nowFixture('valid-scheduled');
  const host = await t.start();
  expect((await host.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
  vi.setSystemTime(new Date('2026-12-01T00:31:00Z'));
  const work = await runtimeOf(host).runNative(t.operator, c => c.source.read(t.operator, new Date().toISOString()));
  const intended = work.filter(item => item.dueAt === t.p.deliveryApproval!.sendAt);
  expect(intended).toHaveLength(4);
  const occurrence = (t.store.all(SessionOccurrence) as {id: string; session: {id: string}}[]).find(row => row.id === intended[3]!.source.id)!;
  const audiences = t.store.all(SessionReminderAudience) as {session: {id: string}; health: string; coverageRevision: string}[];
  const changed = audiences.find(row => (row.session.id === occurrence.session.id) === targetProjecting)!;
  const original = t.provider.getMockImplementation()!;
  t.provider.mockImplementation(async (...args) => {
    const response = await original(...args);
    if (new URL(String(args[0])).hostname === 'mail.example.test' && t.mails.length === 3) changed.health = 'projecting';
    return response;
  });
  await host.startDelivery();
  await runtimeOf(host).components.worker.reconcileNow();
  expect(t.mails).toHaveLength(targetProjecting ? 3 : 4);
  expect((await host.status()).delivery).toMatchObject({accepted: targetProjecting ? 3 : 4, blocked: false});
  await host.stop();
  t.provider.mockImplementation(original);
  changed.health = 'synced';
  return t;
}

it('native target health still refuses while an unrelated projecting audience cannot block the healthy fourth', async () => {
  const blocked = await threeAccepted(true); expect(blocked.mails).toHaveLength(3);
  const healthy = await threeAccepted(false); expect(healthy.mails).toHaveLength(4);
});

async function continuationFixture(uncertain = false) {
  const t = await threeAccepted();
  if (uncertain) {
    const original = t.provider.getMockImplementation()!;
    t.provider.mockImplementation(async (...args) => {
      const response = await original(...args);
      return new URL(String(args[0])).hostname === 'mail.example.test' ? Response.json({message:'synthetic-unknown'}, {status:503}) : response;
    });
    const host = await t.start();
    try {
      expect((await host.prepareDelivery()).state).toBe('prepared');await host.startDelivery();
      await expect(runtimeOf(host).components.worker.reconcileNow()).rejects.toThrow('Some notification work failed');
      expect((await host.status()).delivery).toMatchObject({accepted:3,uncertain:1});
    } finally {await host.stop();}
    t.provider.mockImplementation(original);
  }
  vi.setSystemTime(new Date('2026-12-01T00:37:00Z'));
  const original = t.p.deliveryApproval!, originalBytes = await readFile(original.statePath, 'utf8');
  const codec = new ZoomPrivateCodec({activeKeyId: t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  const purpose = (name: string) => JSON.stringify([name,t.p.runtime.organizationId,t.p.runtime.applicationId,t.p.runtime.environmentId,'main',t.p.connectionKey,original.runId]);
  const pin = codec.open<{keys: string[]}>(originalBytes,purpose('operator-pilot-four-reminder-pin'));
  const deadline = '2026-12-01T00:42:00.000Z';
  const body = {version:1,originalPinSha256:createHash('sha256').update(originalBytes).digest('hex'),sendAt:original.sendAt,originalDeadline:original.deadline,recoveryDeadline:deadline,lateGraceMinutes:11,keys:pin.keys,expectedAccepted:3,expectedUnattempted:1};
  t.p.reminderPolicy.lateGraceMinutes = 11;
  t.p.deliveryContinuation = {envelope:codec.seal(body,purpose('operator-pilot-four-reminder-continuation-approval')),statePath:join(t.folder,'continuation-pin.aead'),deadline};
  const saveApproval = async () => {t.p.deliveryContinuation!.envelope = codec.seal(body,purpose('operator-pilot-four-reminder-continuation-approval'));await t.save();};
  await saveApproval();
  return {t,body,pin,originalBytes,saveApproval};
}

it('encrypted continuation keeps original four keys and three accepted receipts, sends only one and restarts without resend', async () => {
  const {t,pin,originalBytes} = await continuationFixture();
  const originalApproval = JSON.stringify(t.p.deliveryApproval), host = await t.start();
  try {
    expect(await host.prepareDelivery()).toEqual({state:'refused',changed:0});
    expect(await host.prepareDelivery({applyApprovedCohort:true})).toEqual({state:'prepared',changed:2});
    expect((await host.status()).delivery).toMatchObject({expected:4,accepted:3,uncertain:0,failed:0,attempting:0,blocked:false});
    expect(t.mails).toHaveLength(3);
    await host.startDelivery();await runtimeOf(host).components.worker.reconcileNow();
    expect(t.mails).toHaveLength(4);expect((await host.status()).delivery?.accepted).toBe(4);
    for(const key of pin.keys) expect((await runtimeOf(host).runNative(t.operator,c=>c.history.read(t.operator,key))).filter(row=>row.outcome==='accepted')).toHaveLength(1);
    expect(await readFile(t.p.deliveryApproval!.statePath,'utf8')).toBe(originalBytes);
    expect(JSON.stringify(t.p.deliveryApproval)).toBe(originalApproval);
    const ciphertext=await readFile(t.p.deliveryContinuation!.statePath,'utf8');
    expect(ciphertext).not.toContain('first@example.test');expect(ciphertext).not.toContain('https://zoom.us');expect(ciphertext).not.toContain(pin.keys[0]);
  } finally {await host.stop();}
  const again=await t.start();
  try {expect((await again.prepareDelivery()).state).toBe('prepared');await again.startDelivery();await runtimeOf(again).components.worker.reconcileNow();expect(t.mails).toHaveLength(4);} finally {await again.stop();}
});

it.each(['pin','keys','time','grace','scope','history','contact','coverage','approval','not-ready'] as const)('continuation refuses %s mismatch before settings, worker or mail',async kind=>{
  const {t,body,saveApproval}=await continuationFixture();
  if(kind==='pin')body.originalPinSha256='0'.repeat(64);
  if(kind==='keys')body.keys=[...body.keys.slice(0,3),'wrong-key'];
  if(kind==='time'){body.recoveryDeadline='2026-12-01T00:43:00.000Z';t.p.deliveryContinuation!.deadline=body.recoveryDeadline;}
  if(kind==='grace')body.lateGraceMinutes=12;
  if(kind==='scope')t.p.connectionKey='other-scope';
  if(kind==='history')body.expectedAccepted=2;
  if(kind==='contact')(t.store.all(SessionProviderRegistrant) as {dataRevision:string}[])[0]!.dataRevision='changed-private-contact';
  if(kind==='coverage')(t.store.all(SessionReminderAudience) as {coverageRevision:string}[])[0]!.coverageRevision='changed-coverage';
  if(kind==='not-ready')(t.store.all(SessionReminderAudience) as {health:string}[])[0]!.health='projecting';
  if(kind==='approval') {
    const a=t.p.deliveryApproval!,codec=new ZoomPrivateCodec({activeKeyId:t.p.keyId,readKey:()=>Buffer.alloc(32,11)});
    a.envelope=codec.seal({version:1,addresses:['wrong@example.test','second@example.test'],meetingIds:t.p.selectedMeetingIds,deadline:a.deadline,sendAt:a.sendAt},JSON.stringify(['operator-pilot-four-reminder-approval',t.p.runtime.organizationId,t.p.runtime.applicationId,t.p.runtime.environmentId,'main',t.p.connectionKey,a.runId]));
  }
  await saveApproval();const before=structuredClone(t.store.rows),host=await t.start();
  try {expect(await host.prepareDelivery({applyApprovedCohort:true})).toEqual({state:'refused',changed:0});expect(t.store.rows).toEqual(before);await expect(host.startDelivery()).rejects.toThrow('Live host refused');expect(t.mails).toHaveLength(3);expect(JSON.stringify(await host.status())).not.toContain('private-contact');}finally{await host.stop();}
});

it('continuation cannot retry a genuinely uncertain fourth transport after three accepted outcomes',async()=>{
 const {t}=await continuationFixture(true),before=structuredClone(t.store.rows),host=await t.start();
 try {expect(await host.prepareDelivery({applyApprovedCohort:true})).toEqual({state:'refused',changed:0});expect(t.store.rows).toEqual(before);await expect(host.startDelivery()).rejects.toThrow('Live host refused');expect(t.mails).toHaveLength(4);}finally{await host.stop();}
});


async function naturalFixture(five = false, extra = 1, tokenLength = 0) {
  const T = Date.parse('2026-12-01T00:30:00Z'), at = (minutes: number) => new Date(T + minutes * 60000).toISOString();
  let moved = false;
  const {t} = await prepared(t => {
    const original = t.provider.getMockImplementation()!;
    t.provider.mockImplementation(async (...args) => {
      const response = await original(...args), url = new URL(String(args[0]));
      if (url.pathname.endsWith('/registrants') && url.searchParams.get('status') === 'approved') {
        const value = await response.json();
        for (let i = 0; five && url.pathname === '/v2/meetings/' + meetingIds[0] + '/registrants' && i < extra; i++) value.registrants.push({id: 'fixture-added-' + i, email: i === 0 ? 'third@example.test' : 'unapproved@example.test', status: 'approved', join_url: 'https://zoom.us/j/' + meetingIds[0] + '?tk=fixture-added-' + i});
        for (const row of value.registrants) row.join_url += 'x'.repeat(tokenLength);
        return Response.json(value);
      }
      const index = meetingIds.slice(0, 2).findIndex(id => url.pathname === '/v2/meetings/' + id);
      if (index < 0) return response;
      const value = await response.json();
      value.type = 2; delete value.occurrences;
      value.start_time = at(index === 0 ? 30 : moved ? 60 : 45);
      return Response.json(value);
    });
  });
  t.p.stage = 'send'; t.keys.values.MAIL = 'unit-mail';
  t.p.reminderPolicy = {...t.p.reminderPolicy, offsetsMinutes: [10], lateGraceMinutes: 5, expiryMinutesAfterStart: 10};
  const runId = 'synthetic-natural', deadline = at(65);
  const codec = new ZoomPrivateCodec({activeKeyId: t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  const purpose = (name: string) => JSON.stringify([name, t.p.runtime.organizationId, t.p.runtime.applicationId, t.p.runtime.environmentId, 'main', t.p.connectionKey, runId]);
  const body = {version: five ? 2 : 1, addresses: ['first@example.test', 'second@example.test', ...(five ? ['third@example.test'] : [])], ...(five ? {aAddresses: ['first@example.test', 'second@example.test', 'third@example.test'], bAddresses: ['first@example.test', 'second@example.test']} : {}), aMeetingId: meetingIds[0], bMeetingId: meetingIds[1], leadMinutes: 10, aStart: at(30), bInitialStart: at(45), bRescheduledStart: at(60), observeBy: at(30), deadline};
  t.p.deliveryNatural = {runId, deadline, statePath: join(t.folder, 'natural.aead'), envelope: ''};
  const save = async () => { t.p.deliveryNatural!.envelope = codec.seal(body, purpose('operator-pilot-natural-approval')); await t.save(); };
  const ledger = async () => codec.open<{originalSnapshot: string; snapshot: string; aKeys: string[]; bKeys: string[]; obsoleteBKeys: string[]; acceptedAKeys: string[]; phase: string}>(await readFile(t.p.deliveryNatural!.statePath, 'utf8'), purpose('operator-pilot-natural-ledger'));
  await save();
  return {t, at, body, save, ledger, codec, purpose, move: () => { moved = true; }};
}

it.each([false, true])('natural five=%s uses automatic polling, retains A, suppresses old B, and catches up new B after restart', async five => {
  const n = await naturalFixture(five), {t, at} = n, aCount = five ? 3 : 2, total = aCount + 2;
  let h = await t.start();
  try {
    expect(await h.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'prepared', changed: 2});
    expect(t.mails).toHaveLength(0);
    const initial = await n.ledger(); expect(initial.phase).toBe('initial');
    await h.startDelivery(); await vi.advanceTimersByTimeAsync(10);
    // Advancing synthetic wall time does not invoke a provider operation. Only the
    // existing scheduled maintenance and notification timers perform the next work.
    vi.setSystemTime(new Date(at(20))); await vi.advanceTimersByTimeAsync(60010);
    expect((await h.status()).delivery).toMatchObject({accepted: aCount, blocked: false}); expect(t.mails).toHaveLength(aCount);
    vi.setSystemTime(new Date(at(22))); n.move();
    const providerBefore = t.provider.mock.calls.length;
    await vi.advanceTimersByTimeAsync(61000);
    expect(t.provider.mock.calls.length).toBeGreaterThan(providerBefore);
    const bSession = (t.store.all(Session) as {id: string; providerSessionId: string}[]).find(row => row.providerSessionId === meetingIds[1])!;
    expect((t.store.all(SessionOccurrence) as {session: {id: string}; startUtc: Date}[]).find(row => row.session.id === bSession.id)!.startUtc.toISOString()).toBe(at(60));
    const providerAfter = t.provider.mock.calls.length;
    expect((await h.status()).delivery).toMatchObject({expected: total, accepted: aCount, blocked: false});
    expect(t.provider.mock.calls.length).toBe(providerAfter); // Status projection never refreshes Zoom.
    const rotated = await n.ledger();
    expect(rotated.phase).toBe('rescheduled'); expect(rotated.aKeys).toEqual(initial.aKeys); expect(rotated.obsoleteBKeys).toEqual(initial.bKeys);
    expect(rotated.bKeys.every(key => !initial.bKeys.includes(key))).toBe(true);
    vi.setSystemTime(new Date(at(36))); await vi.advanceTimersByTimeAsync(60010);
    for (const key of rotated.obsoleteBKeys) expect(await runtimeOf(h).runNative(t.operator, c => c.history.read(t.operator, key))).toEqual([]);
    expect(t.mails).toHaveLength(aCount);
    vi.setSystemTime(new Date(at(49))); await h.stop();
    // A stopped maintenance pass may leave an unrelated audience projecting.
    (t.store.all(SessionReminderAudience) as {session: {id: string}; health: string}[]).find(row => row.session.id !== bSession.id)!.health = 'projecting';
    vi.setSystemTime(new Date(at(51))); h = await t.start();
    expect(await h.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
    expect((await h.status()).delivery).toMatchObject({accepted: aCount, blocked: false});
    await h.startDelivery(); await vi.advanceTimersByTimeAsync(61000);
    expect((await h.status()).delivery).toMatchObject({expected: total, accepted: total, uncertain: 0, failed: 0, attempting: 0, blocked: false});
    expect(t.mails).toHaveLength(total);
    for (const key of [...rotated.aKeys, ...rotated.bKeys]) expect((await runtimeOf(h).runNative(t.operator, c => c.history.read(t.operator, key))).filter(row => row.outcome === 'accepted')).toHaveLength(1);
    for (const key of rotated.obsoleteBKeys) expect(await runtimeOf(h).runNative(t.operator, c => c.history.read(t.operator, key))).toEqual([]);
    const encrypted = await readFile(t.p.deliveryNatural!.statePath, 'utf8');
    for (const privateText of ['first@example.test', 'https://zoom.us', rotated.aKeys[0]!]) expect(encrypted).not.toContain(privateText);
    expect(JSON.stringify(await h.status())).not.toContain('first@example.test');
  } finally { await h.stop(); }
}, 30000);

it.each(['address', 'lead', 'time', 'scope', 'cipher', 'contact', 'consent'] as const)('natural approval refuses %s before selected settings writes or worker activation', async kind => {
  const n = await naturalFixture(), {t} = n;
  if (kind === 'address') n.body.addresses[0] = 'wrong@example.test';
  if (kind === 'lead') n.body.leadMinutes = 11;
  if (kind === 'time') n.body.bRescheduledStart = n.at(61);
  if (kind === 'scope') t.p.connectionKey = 'other';
  if (kind === 'contact') (t.store.all(SessionProviderRegistrant) as {encryptedRegistrant: string}[])[0]!.encryptedRegistrant = 'changed-private-contact';
  if (kind === 'consent') (t.store.all(SessionProviderRegistrant) as {state: string}[])[0]!.state = 'denied';
  await n.save();
  if (kind === 'cipher') { t.p.deliveryNatural!.envelope = 'private-invalid-envelope'; await t.save(); }
  const before = structuredClone(t.store.rows), h = await t.start();
  try {
    expect(await h.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'refused', changed: 0});
    expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
    await expect(h.startDelivery()).rejects.toThrow('Live host refused');
  } finally { await h.stop(); }
});

it('natural observe-by closes delivery before obsolete B becomes due when no automatic edit was observed', async () => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    await h.startDelivery(); vi.setSystemTime(new Date(n.at(30)));
    expect((await h.status()).delivery).toMatchObject({blocked: true, accepted: 0});
    vi.setSystemTime(new Date(n.at(35))); await vi.advanceTimersByTimeAsync(60010);
    expect(t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it.each(['cipher', 'permissions', 'missing'] as const)('natural ledger %s cannot repin or activate a replacement process', async kind => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  try { expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared'); } finally { await h.stop(); }
  const path = t.p.deliveryNatural!.statePath;
  if (kind === 'cipher') await writeFile(path, 'private-malformed-ledger');
  if (kind === 'permissions') await chmod(path, 0o644);
  // Missing-state after the initial A window cannot create a new ledger/history.
  if (kind === 'missing') { await unlink(path); vi.setSystemTime(new Date(n.at(21))); }
  const again = await t.start();
  try { expect((await again.prepareDelivery()).state).toBe('refused'); await expect(again.startDelivery()).rejects.toThrow('Live host refused'); expect(t.mails).toHaveLength(0); } finally { await again.stop(); }
});


it.each(['contact', 'coverage', 'b-coverage', 'policy', 'schedule', 'ledger'] as const)('natural pinned %s drift prevents the actual native worker effect', async kind => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    if (kind === 'contact') (t.store.all(SessionProviderRegistrant) as {dataRevision: string}[])[0]!.dataRevision = 'changed';
    if (kind === 'coverage') (t.store.all(SessionReminderAudience) as {coverageRevision: string}[])[0]!.coverageRevision = 'changed';
    if (kind === 'b-coverage') { const b = (t.store.all(Session) as {id: string; providerSessionId: string}[]).find(row => row.providerSessionId === meetingIds[1])!; (t.store.all(SessionReminderAudience) as {session: {id: string}; coverageRevision: string}[]).find(row => row.session.id === b.id)!.coverageRevision = 'changed'; }
    if (kind === 'schedule') (t.store.all(SessionOccurrence) as {startUtc: Date}[])[0]!.startUtc = new Date(n.at(31));
    if (kind === 'policy') t.p.reminderPolicy.offsetsMinutes = [11];
    if (kind === 'ledger') await writeFile(t.p.deliveryNatural!.statePath, 'untrusted-private-replacement');
    if (kind === 'policy') { await t.save(); await h.stop(); const reopened = await t.start(); try { expect((await reopened.prepareDelivery()).state).toBe('refused'); } finally { await reopened.stop(); } }
    else await expect(h.startDelivery()).rejects.toThrow('Live host refused');
    expect(t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it('natural uncertain A is durable and cannot rotate, restart or resend', async () => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  const original = t.provider.getMockImplementation()!;
  t.provider.mockImplementation(async (...args) => {
    const response = await original(...args);
    return new URL(String(args[0])).hostname === 'mail.example.test' ? Response.json({message: 'private-uncertain-marker'}, {status: 503}) : response;
  });
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    await h.startDelivery(); vi.setSystemTime(new Date(n.at(20))); await vi.advanceTimersByTimeAsync(10);
    expect((await h.status()).delivery).toMatchObject({uncertain: 1, blocked: true});
    expect(t.mails).toHaveLength(1);
  } finally { await h.stop(); }
  const again = await t.start();
  try { expect((await again.prepareDelivery()).state).toBe('refused'); await expect(again.startDelivery()).rejects.toThrow('Live host refused'); expect(t.mails).toHaveLength(1); } finally { await again.stop(); }
});

it('natural atomic ledger replacement keeps a complete encrypted file and rejects altered ciphertext before restart', async () => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    const before = await readFile(t.p.deliveryNatural!.statePath, 'utf8');
    await h.startDelivery(); vi.setSystemTime(new Date(n.at(20))); await vi.advanceTimersByTimeAsync(10);
    expect((await h.status()).delivery).toMatchObject({accepted: 2, blocked: false});
    expect((await n.ledger()).acceptedAKeys).toHaveLength(2);
    expect(await readFile(t.p.deliveryNatural!.statePath, 'utf8')).not.toBe(before);
    expect((await readdir(t.folder)).filter(name => name.startsWith('natural.aead.'))).toEqual([]);
  } finally { await h.stop(); }
  await writeFile(t.p.deliveryNatural!.statePath, 'private-corrupt-after-atomic-write');
  const again = await t.start();
  try { expect((await again.prepareDelivery()).state).toBe('refused'); expect(t.mails).toHaveLength(2); } finally { await again.stop(); }
});


it('natural fresh preparation refuses already-moved B instead of losing the obsolete-key proof', async () => {
  const n = await naturalFixture(), {t} = n;
  const b = (t.store.all(Session) as {id: string; providerSessionId: string}[]).find(row => row.providerSessionId === meetingIds[1])!;
  const occurrence = (t.store.all(SessionOccurrence) as {session: {id: string}; startUtc: Date; endUtc: Date}[]).find(row => row.session.id === b.id)!;
  const duration = occurrence.endUtc.getTime() - occurrence.startUtc.getTime(); occurrence.startUtc = new Date(n.at(60)); occurrence.endUtc = new Date(occurrence.startUtc.getTime() + duration);
  const before = structuredClone(t.store.rows), h = await t.start();
  try { expect(await h.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'refused', changed: 0}); expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0); } finally { await h.stop(); }
});

it('natural dispatch itself refuses B reversal without waiting for the next status projection', async () => {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    await h.startDelivery(); vi.setSystemTime(new Date(n.at(20))); await vi.advanceTimersByTimeAsync(10);
    expect((await h.status()).delivery?.accepted).toBe(2);
    vi.setSystemTime(new Date(n.at(22))); n.move(); await vi.advanceTimersByTimeAsync(61000);
    expect((await h.status()).delivery?.blocked).toBe(false); expect((await n.ledger()).phase).toBe('rescheduled');
    // Fault injection is only in the synthetic dataset; no host/read/status call follows.
    const b = (t.store.all(Session) as {id: string; providerSessionId: string}[]).find(row => row.providerSessionId === meetingIds[1])!;
    const occurrence = (t.store.all(SessionOccurrence) as {session: {id: string}; startUtc: Date; endUtc: Date}[]).find(row => row.session.id === b.id)!;
    const duration = occurrence.endUtc.getTime() - occurrence.startUtc.getTime(); occurrence.startUtc = new Date(n.at(45)); occurrence.endUtc = new Date(occurrence.startUtc.getTime() + duration);
    vi.setSystemTime(new Date(n.at(35)));
    await expect(runtimeOf(h).components.worker.reconcileNow()).rejects.toThrow();
    expect(t.mails).toHaveLength(2); expect((await h.status()).delivery?.blocked).toBe(true);
  } finally { await h.stop(); }
});


async function naturallyRotated() {
  const n = await naturalFixture(), {t} = n, h = await t.start();
  expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
  const initial = await n.ledger();
  await h.startDelivery(); vi.setSystemTime(new Date(n.at(20))); await vi.advanceTimersByTimeAsync(10);
  expect((await h.status()).delivery?.accepted).toBe(2);
  vi.setSystemTime(new Date(n.at(22))); n.move(); await vi.advanceTimersByTimeAsync(61000);
  expect((await h.status()).delivery?.blocked).toBe(false);
  const settled = await n.ledger();
  expect(settled.phase).toBe('rescheduled'); expect(settled.originalSnapshot).toBe(initial.snapshot);
  expect(settled.snapshot).not.toBe(initial.snapshot); expect(settled.obsoleteBKeys).toEqual(initial.bKeys);
  expect(settled.aKeys).toEqual(initial.aKeys);
  const b = (t.store.all(Session) as {id: string; providerSessionId: string}[]).find(row => row.providerSessionId === meetingIds[1])!;
  return {n, t, h, b, settled};
}

it.each(['unchanged', 'schedule', 'registrant', 'witness', 'coverage'] as const)('natural settled transition pins B %s metadata before further HTTP effects', async kind => {
  const {n, t, h, b, settled} = await naturallyRotated();
  try {
    if (kind === 'schedule') (t.store.all(SessionOccurrence) as {session: {id: string}; scheduleRevision: string}[]).find(row => row.session.id === b.id)!.scheduleRevision = 'changed-after-transition';
    if (kind === 'registrant') (t.store.all(SessionProviderRegistrant) as {session: {id: string}; revision: string}[]).find(row => row.session.id === b.id)!.revision = 'changed-after-transition';
    if (kind === 'witness') (t.store.all(SessionProviderRegistrant) as {session: {id: string}; completedObservationRevision: string}[]).find(row => row.session.id === b.id)!.completedObservationRevision = '0'.repeat(64);
    if (kind === 'coverage') (t.store.all(SessionReminderAudience) as {session: {id: string}; coverageRevision: string}[]).find(row => row.session.id === b.id)!.coverageRevision = '0'.repeat(64);
    vi.setSystemTime(new Date(n.at(50)));
    if (kind === 'unchanged' || kind === 'coverage') await runtimeOf(h).components.worker.reconcileNow();
    else await expect(runtimeOf(h).components.worker.reconcileNow()).rejects.toThrow();
    expect(t.mails).toHaveLength(kind === 'unchanged' ? 4 : 2);
    expect((await h.status()).delivery).toMatchObject({accepted: kind === 'unchanged' ? 4 : 2, blocked: kind !== 'unchanged'});
    for (const key of settled.obsoleteBKeys) expect(await runtimeOf(h).runNative(t.operator, c => c.history.read(t.operator, key))).toEqual([]);
  } finally { await h.stop(); }
}, 30000);

it.each(['baseline', 'phase'] as const)('natural restart refuses altered encrypted settled %s without repinning', async kind => {
  const {n, t, h, settled} = await naturallyRotated(); await h.stop();
  const original = await readFile(t.p.deliveryNatural!.statePath, 'utf8');
  const value = n.codec.open<Record<string, unknown>>(original, n.purpose('operator-pilot-natural-ledger'));
  if (kind === 'baseline') value.snapshot = value.originalSnapshot;
  else value.phase = 'initial';
  await writeFile(t.p.deliveryNatural!.statePath, n.codec.seal(value, n.purpose('operator-pilot-natural-ledger')));
  vi.setSystemTime(new Date(n.at(51))); const again = await t.start();
  try {
    expect((await again.prepareDelivery()).state).toBe('refused');
    await expect(again.startDelivery()).rejects.toThrow('Live host refused'); expect(t.mails).toHaveLength(2);
    for (const key of settled.obsoleteBKeys) expect(await runtimeOf(again).runNative(t.operator, c => c.history.read(t.operator, key))).toEqual([]);
  } finally { await again.stop(); }
}, 30000);


it.each([['2026-12-02T01:00:00.000Z', 8], ['2027-01-01T01:00:00.000Z', 8], ['2028-01-01T01:00:00.000Z', 8], ['2026-12-02T01:00:00.000Z', 2]] as const)('READ monitor ingests full saved date %s, type %s, through native timers without any mail', async (changedStart, kind) => {
  let moved = false;
  const {t} = await prepared(t => t.provider.mockImplementation(async input => {
    const response = providerResponse(input), url = new URL(String(input));
    if (!meetingIds.some(id => url.pathname === '/v2/meetings/' + id)) return response;
    const body = await response.json();
    body.start_time = moved ? changedStart : '2026-12-01T01:00:00.000Z';
    body.occurrences[0].start_time = body.start_time; body.timezone = 'Asia/Makassar';
    if (kind === 2) {body.type = 2; delete body.occurrences;}
    return Response.json(body);
  }));
  const deadline = new Date(Date.now() + 240000).toISOString();
  t.p.monitoring = {deadline, expected: {deadline, starts: t.p.selectedMeetingIds.map(meetingId => ({meetingId, startUtc: '2026-12-01T01:00:00.000Z'}))}};
  await t.save();
  const host = await t.start(), runtime = runtimeOf(host);
  try {
    expect(runtime.components.services.tasks.started).toBe(true); expect(runtime.components.worker.running).toBe(false);
    expect(runtime.configuration.channels?.email).toBeUndefined(); expect((await loadLiveProfile(t.file)).availableSecretNames.has('MAIL')).toBe(false);
    expect((await host.status()).monitoring).toMatchObject({state: 'running', approval: 'matches'});
    await vi.advanceTimersByTimeAsync(10); moved = true;
    const calls = t.provider.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120010);
    expect(t.provider.mock.calls.length).toBeGreaterThan(calls);
    const status = await host.status(); expect(status.monitoring?.approval).toBe('schedule-changed');
    expect(status.monitoring?.sessions).toHaveLength(2);
    for (const row of status.monitoring!.sessions) {expect(row.startUtc).toBe(changedStart); expect(row.endUtc).toBe(new Date(Date.parse(changedStart) + 3600000).toISOString()); expect(row.timeZone).toBe('Asia/Makassar'); expect(Date.parse(row.lastSyncedAt)).toBeGreaterThan(Date.parse('2026-12-01T00:30:00Z'));}
    expect(runtime.components.worker.running).toBe(false); expect(t.mails).toHaveLength(0);
    expect(JSON.stringify(status)).not.toMatch(/fixture-access|first@example|join_url/);
    await expect(host.startDelivery()).rejects.toThrow('Live host refused');
  } finally {await host.stop();}
});

it('READ monitor stops at its deadline and leaves no notification attempt despite enabled policies', async () => {
  const {t} = await prepared(); t.p.monitoring = {deadline: new Date(Date.now() + 90000).toISOString()}; await t.save();
  const host = await t.start();
  await vi.advanceTimersByTimeAsync(90010); await host.stop();
  expect(await host.status()).toMatchObject({running: false, stopped: true, monitoring: {state: 'expired', approval: 'not-supplied'}});
  expect(runtimeOf(host).components.worker.running).toBe(false); expect(t.mails).toHaveLength(0);
  const calls = t.provider.mock.calls.length; await vi.advanceTimersByTimeAsync(120000); expect(t.provider.mock.calls).toHaveLength(calls);
  expect([...t.store.rows].filter(([shape]) => shape.endsWith('DeliveryAttempt')).flatMap(([, rows]) => rows)).toHaveLength(0);
});

it.each(['expired', 'too-long', 'mail-present', 'send', 'unknown', 'unselected-checkpoint'])('READ monitor refuses %s before native polling', async kind => {
  const {t} = await prepared(); t.p.monitoring = {deadline: new Date(Date.now() + 180000).toISOString()};
  if (kind === 'expired') t.p.monitoring.deadline = new Date(Date.now()).toISOString();
  if (kind === 'too-long') t.p.monitoring.deadline = new Date(Date.now() + 86400001).toISOString();
  if (kind === 'mail-present') t.keys.values.MAIL = 'PRIVATE-MAIL';
  if (kind === 'send') t.p.stage = 'send';
  if (kind === 'unknown') Object.assign(t.p.monitoring, {PRIVATE: 'PRIVATE'});
  if (kind === 'unselected-checkpoint') { const rows = t.store.rows.get(SessionSyncCheckpoint.shape.id)!; const row = structuredClone(rows[0]); Object.assign(row as object, {id: 'https://test.example/unselected', providerSessionId: meetingIds[2]}); rows.push(row); }
  await t.save(); const before = structuredClone(t.store.rows), calls = t.provider.mock.calls.length;
  await expect(t.start()).rejects.toThrow(); expect(t.provider.mock.calls).toHaveLength(calls); expect(t.store.rows).toEqual(before); expect(t.mails).toHaveLength(0);
});

it('default READ remains unstarted; monitor EOF drains and expired expected dates never authorize delivery', async () => {
  const {t} = await prepared(); let host = await t.start();
  expect((await host.status()).monitoring).toBeUndefined(); expect(runtimeOf(host).components.services.tasks.started).toBe(false); await host.stop();
  t.p.monitoring = {deadline: new Date(Date.now() + 180000).toISOString(), expected: {deadline: new Date(Date.now() - 1).toISOString(), starts: t.p.selectedMeetingIds.map(meetingId => ({meetingId, startUtc: '2026-12-01T01:00:00.000Z'}))}}; await t.save();
  const input = new PassThrough(); host = await t.start({stdin: input});
  expect((await host.status()).monitoring?.approval).toBe('expired');
  input.destroy(); await new Promise(resolve => setImmediate(resolve)); await host.stop();
  expect(await host.status()).toMatchObject({running: false, stopped: true, monitoring: {state: 'stopped'}}); expect(t.mails).toHaveLength(0);
});


it.each(['explicit', 'EOF', 'clean'])('READ monitor reports shared drain outcome accurately for %s', async mode => {
  const {t} = await prepared(), input = new PassThrough();
  t.p.monitoring = {deadline: new Date(Date.now() + 150000).toISOString()}; await t.save();
  const stopRuntime = vi.fn(async (runtime: ReadySessionRuntime) => { await runtime.stop(); throw new Error('PRIVATE-DRAIN'); });
  const host = await t.start({stdin: input, ...(mode === 'clean' ? {} : {stopRuntime})});
  if (mode === 'EOF') { input.destroy(); await new Promise(resolve => setImmediate(resolve)); }
  if (mode === 'clean') await host.stop();
  else {
    await expect(host.stop()).rejects.toThrow(/^Live host refused$/);
    await expect(host.stop()).rejects.toThrow(/^Live host refused$/); expect(stopRuntime).toHaveBeenCalledOnce();
    const calls = t.factory.mock.calls.length;
    await expect(t.start({port: host.port})).rejects.toThrow('Live host refused'); expect(t.factory.mock.calls).toHaveLength(calls);
  }
  const status = await host.status(); expect(status.monitoring?.state).toBe(mode === 'clean' ? 'stopped' : 'failed');
  expect(status.running).toBe(false); expect(JSON.stringify(status)).not.toContain('PRIVATE'); expect(t.mails).toHaveLength(0);
});


async function providerProofUnit(mode = 'normal', emptyRoomWitness?: unknown) {
  let registered = false, posts = 0, patches = 0, phase = false, shifted = false, tokenCalls = 0;
  const priorRooms = [{name: 'Prior room', participants: ['prior@example.test']}];
  let rooms = structuredClone(priorRooms);
  const newRegistrant = {id: 'new-external', email: 'third@example.test', status: mode === 'new-denied' ? 'denied' : mode === 'new-pending' ? 'pending' : 'approved', join_url: 'https://zoom.us/j/123?tk=PRIVATE-NEW-LINK'};
  const {t, id} = await prepared(t => {
    t.provider.mockImplementation(async (input, init) => {
      const url = new URL(String(input)), method = init?.method ?? 'GET';
      if (url.pathname === '/oauth/token') { tokenCalls++; return Response.json({access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: mode.startsWith('refresh-') ? 60 : 3600, scope: (mode === 'refresh-lost' && tokenCalls > 1) || mode === 'missing-scope' ? 'meeting:read' : 'user:read:user:admin meeting:read:list_meetings:admin meeting:read:meeting:admin meeting:read:list_registrants:admin meeting:read:registrant:admin meeting:write:registrant:admin meeting:update:meeting:admin'}); }
      const target = '/v2/meetings/' + meetingIds[0];
      if (url.pathname === target + '/registrants' && method === 'POST') { posts++; registered = true; if (mode === 'post-unknown') throw new Error('PRIVATE-TRANSPORT'); return Response.json(newRegistrant, {status: 201}); }
      if (url.pathname === target + '/registrants/new-external') { if (mode === 'get-lost') return Response.json({}, {status: 503}); return Response.json(newRegistrant); }
      if (url.pathname === target + '/registrants') {
        const base = await providerResponse(input).json();
        if ((url.searchParams.get('status') === 'approved' && registered) || phase && ((mode === 'existing' && url.searchParams.get('status') === 'approved') || mode === 'existing-denied' && url.searchParams.get('status') === 'denied')) base.registrants.push({...newRegistrant, status: mode === 'existing-denied' ? 'denied' : 'approved'});
        if (phase && mode === 'old-pending') for (const row of base.registrants) row.status = 'pending';
        if (phase && mode === 'old-link-missing') for (const row of base.registrants) delete row.join_url;
        if (phase && mode.startsWith('boundary') && url.searchParams.get('status') === 'denied') vi.setSystemTime(Date.parse(t.p.providerCapabilityTest!.deadline) - (mode === 'boundary-minus-one' ? 1 : 0));
        if (phase && mode.startsWith('refresh-') && !shifted && url.searchParams.get('status') === 'denied') { shifted = true; vi.setSystemTime(Date.now() + 61000); }
        return Response.json(base);
      }
      if (url.pathname === target && method === 'PATCH') { patches++; const body = JSON.parse(String(init?.body)); if (mode !== 'drop-rooms') rooms = body.settings.breakout_room.rooms; return new Response(null, {status: 204}); }
      if (url.pathname === target) {
        const base = await providerResponse(input).json();
        base.type = 2; delete base.occurrences;
        base.password = phase && registered && mode === 'passcode-drift' ? 'PRIVATE-CHANGED' : 'PRIVATE-PASSCODE';
        base.settings.breakout_room = {enable: true, rooms: phase && mode === 'collision' ? [...rooms, {name: 'Group A', participants: ['prior@example.test']}] : rooms};
        if (phase && mode.startsWith('empty-')) {
          base.settings.breakout_room = patches ? {enable: true, rooms} : {enable: false};
          if (mode === 'empty-enabled') base.settings.breakout_room.enable = true;
          if (mode === 'empty-invalid-enable') base.settings.breakout_room.enable = 'false';
          if (mode === 'empty-null') base.settings.breakout_room.rooms = null;
          if (mode === 'empty-extra') base.settings.breakout_room.other = true;
          if (mode === 'empty-populated') base.settings.breakout_room.rooms = priorRooms;
          if (mode === 'empty-drift' && registered && !patches) base.settings.breakout_room.rooms = [];
          if (mode === 'empty-readback-missing' && patches) delete base.settings.breakout_room.rooms;
          if (mode === 'empty-readback-wrong' && patches) base.settings.breakout_room.rooms = [];
        }
        if (phase && mode === 'uninspectable') delete base.settings.breakout_room;
        if (phase && mode === 'missing-rooms') delete base.settings.breakout_room.rooms;
        if (phase && mode === 'invalid-room-shape') base.settings.breakout_room.rooms = 'PRIVATE-INVALID';
        if (phase && mode === 'unknown-room-setting') base.settings.breakout_room.unrepresented = true;
        if (phase && mode === 'new-already-assigned') base.settings.breakout_room.rooms = [{name: 'Other', participants: ['THIRD@example.test']}];
        if (phase && mode === 'old-already-assigned') base.settings.breakout_room.rooms = [{name: 'Other', participants: ['FIRST@example.test']}];
        return Response.json(base);
      }
      return providerResponse(input);
    });
  });
  const runId = 'synthetic-provider-proof', deadline = new Date(Date.now() + 300000).toISOString(), statePath = join(t.folder, 'provider-evidence.aead');
  const codec = new ZoomPrivateCodec({activeKeyId: t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  const aad = JSON.stringify(['operator-pilot-provider-approval', t.p.runtime.organizationId, t.p.runtime.applicationId, t.p.runtime.environmentId, 'main', t.p.connectionKey, runId]);
  t.p.providerCapabilityTest = {runId, deadline, statePath, envelope: codec.seal({version: 1, meetingId: meetingIds[0], email: 'third@example.test', displayName: 'Synthetic Person', rooms: [{name: 'Group A', participants: ['first@example.test']}, {name: 'Group B', participants: ['second@example.test']}], deadline, statePath, ...(emptyRoomWitness === undefined ? {} : {confirmedNoPreassignedRooms: emptyRoomWitness})}, aad)};
  phase = true; await t.save();
  return {t, id, statePath, priorRooms, counts: () => ({posts, patches}), tokenCalls: () => tokenCalls, rooms: () => rooms};
}

it('provider capability preserves prior rooms and links, stores only encrypted external evidence, and never replays writes', async () => {
  const x = await providerProofUnit(), h = await x.t.start();
  try {
    expect(await h.providerTest()).toEqual({state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: false});
    expect(x.counts()).toEqual({posts: 1, patches: 1});
    expect(x.rooms()).toEqual([...x.priorRooms, {name: 'Group A', participants: ['first@example.test']}, {name: 'Group B', participants: ['second@example.test']}]);
    const bytes = await readFile(x.statePath, 'utf8');
    for (const privateText of ['third@example.test', 'PRIVATE-NEW-LINK', 'PRIVATE-PASSCODE', 'Synthetic Person']) expect(bytes).not.toContain(privateText);
    expect(x.t.mails).toHaveLength(0); expect(runtimeOf(h).components.worker.running).toBe(false);
    await h.stop();
    const reopened = await x.t.start();
    try { expect(await reopened.providerTest()).toMatchObject({state: 'recorded', rooms: 0, unchanged: false, readOnly: true}); expect(x.counts()).toEqual({posts: 1, patches: 1}); } finally { await reopened.stop(); }
  } finally { await h.stop(); }
});

it.each(['collision', 'uninspectable', 'existing', 'existing-denied', 'missing-scope', 'new-already-assigned', 'old-already-assigned', 'old-pending', 'old-link-missing', 'unknown-room-setting'])('provider capability refuses %s before mutation', async mode => {
  const x = await providerProofUnit(mode), h = await x.t.start();
  try {
    if (mode.startsWith('existing')) expect(await h.providerTest()).toMatchObject({state: 'refused', readOnly: true});
    else await expect(h.providerTest()).rejects.toThrow('Live host refused');
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect(x.t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it.each(['post-unknown', 'get-lost', 'drop-rooms', 'new-denied', 'new-pending'])('provider capability %s remains uncertain and restart only reconciles', async mode => {
  const x = await providerProofUnit(mode), h = await x.t.start();
  try { expect(await h.providerTest()).toMatchObject({state: 'uncertain', unchanged: false}); } finally { await h.stop(); }
  const before = x.counts(), reopened = await x.t.start();
  try { expect(await reopened.providerTest()).toMatchObject({state: 'uncertain', readOnly: true}); expect(x.counts()).toEqual(before); expect(before.posts).toBe(1); if (mode.startsWith('new-')) expect(before.patches).toBe(0); expect(x.t.mails).toHaveLength(0); } finally { await reopened.stop(); }
});


it.each(['refresh-kept', 'refresh-lost'])('provider capability checks actual refreshed grant scopes before write: %s', async mode => {
  const x = await providerProofUnit(mode), h = await x.t.start();
  try {
    const result = await h.providerTest();
    expect(x.tokenCalls()).toBe(2);
    expect(result.state).toBe(mode === 'refresh-kept' ? 'confirmed' : 'uncertain');
    expect(x.counts()).toEqual(mode === 'refresh-kept' ? {posts: 1, patches: 1} : {posts: 0, patches: 0});
    expect(x.t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it('provider capability catches private passcode drift in the SDK pre-PATCH GET without a settings write', async () => {
  const x = await providerProofUnit('passcode-drift'), h = await x.t.start();
  try {
    const result = await h.providerTest();
    expect(result).toMatchObject({state: 'uncertain', registered: 1, unchanged: false});
    expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(x.counts()).toEqual({posts: 1, patches: 0});
  } finally { await h.stop(); }
});

it('provider capability refuses bad encrypted approval, expired authorization, and any installed mail secret', async () => {
  const x = await providerProofUnit();
  const original = x.t.p.providerCapabilityTest!;
  x.t.p.providerCapabilityTest = {...original, envelope: original.envelope + 'corrupt'}; await x.t.save();
  const h = await x.t.start();
  try { await expect(h.providerTest()).rejects.toThrow('Live host refused'); expect(x.counts()).toEqual({posts: 0, patches: 0}); } finally { await h.stop(); }
  x.t.p.providerCapabilityTest = original; x.t.keys.values.MAIL = 'PRIVATE-MAIL'; await x.t.save();
  await expect(x.t.start()).rejects.toThrow('Live profile refused');
  delete x.t.keys.values.MAIL; vi.setSystemTime(Date.parse(original.deadline)); await x.t.save();
  await expect(x.t.start()).rejects.toThrow('Live profile refused');
  expect(x.counts()).toEqual({posts: 0, patches: 0});
});

it('a seven-scope grant does not widen the mail-free monitor provider allowlist', async () => {
  const x = await providerProofUnit();
  delete x.t.p.providerCapabilityTest;
  x.t.p.monitoring = {deadline: new Date(Date.now() + 300000).toISOString()}; await x.t.save();
  const h = await x.t.start();
  try {
    await vi.advanceTimersByTimeAsync(61000);
    expect(await h.status()).toMatchObject({stage: 'read', monitoring: {state: 'running'}});
    await expect(h.providerTest()).rejects.toThrow('Live host refused');
    await expect(runtimeOf(h).runNative(x.t.operator, c => c.services.provider.register(x.t.operator, {ref: {connectionId: x.id, providerSessionId: meetingIds[0]!}, scope: 'series', personId: 'external-unit', email: 'third@example.test', displayName: 'Synthetic Person', idempotencyKey: 'denied'}))).rejects.toThrow();
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect(x.t.mails).toHaveLength(0);
    expect(runtimeOf(h).components.worker.running).toBe(false);
  } finally { await h.stop(); }
});


it.each([
  ['normal', 'complete', 'ready'],
  ['uninspectable', 'breakout-shape', 'missing-breakout'],
  ['missing-rooms', 'breakout-shape', 'missing-rooms'],
  ['invalid-room-shape', 'breakout-shape', 'invalid-shape'],
  ['unknown-room-setting', 'breakout-shape', 'unrepresented-fields'],
  ['collision', 'breakout-conflict', 'name-conflict'],
  ['new-already-assigned', 'breakout-conflict', 'member-conflict'],
  ['old-already-assigned', 'breakout-conflict', 'member-conflict'],
  ['old-pending', 'registrant-witness', 'nonapproved-original'],
  ['old-link-missing', 'registrant-witness', 'invalid-personal-link'],
  ['existing', 'registrant-witness', 'existing-recipient'],
  ['missing-scope', 'grant', 'invalid-grant'],
])('provider preflight %s reports only finite cause with no evidence or provider mutation', async (mode, phase, category) => {
  const x = await providerProofUnit(mode), h = await x.t.start(), files = (await readdir(x.t.folder)).sort();
  try {
    const result = await h.providerPreflight();
    expect(result).toEqual({state: mode === 'normal' ? 'ready' : 'refused', phase, category});
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect((await readdir(x.t.folder)).sort()).toEqual(files);
    expect(x.t.mails).toHaveLength(0); expect(runtimeOf(h).components.worker.running).toBe(false);
    for (const privateText of ['@', 'PRIVATE', 'https:', meetingIds[0]]) expect(JSON.stringify(result)).not.toContain(privateText);
    const op = {ref: {connectionId: x.id, providerSessionId: meetingIds[0]!}, scope: 'series' as const, personId: 'external-unit', email: 'third@example.test', displayName: 'Synthetic Person', idempotencyKey: 'not-authorized-by-preflight'};
    await expect(runtimeOf(h).runNative(x.t.operator, c => c.services.provider.register(x.t.operator, op))).rejects.toThrow();
    expect(x.counts()).toEqual({posts: 0, patches: 0});
  } finally { await h.stop(); }
});

it('provider preflight refuses existing evidence without decoding, rewriting or retrying it', async () => {
  const x = await providerProofUnit(), bytes = 'PRIVATE-EXISTING-EVIDENCE';
  await writeFile(x.statePath, bytes, {mode: 0o600});
  const h = await x.t.start(), calls = x.t.provider.mock.calls.length;
  try {
    expect(await h.providerPreflight()).toEqual({state: 'refused', phase: 'state-directory', category: 'existing-evidence'});
    expect(await readFile(x.statePath, 'utf8')).toBe(bytes); expect(x.t.provider.mock.calls).toHaveLength(calls);
    expect(x.counts()).toEqual({posts: 0, patches: 0});
  } finally { await h.stop(); }
});

it('provider preflight reports private approval and native read failures without raw material', async () => {
  const x = await providerProofUnit(), original = x.t.p.providerCapabilityTest!;
  x.t.p.providerCapabilityTest = {...original, envelope: 'PRIVATE-BAD-ENVELOPE'}; await x.t.save();
  const invalid = await x.t.start();
  try { expect(await invalid.providerPreflight()).toEqual({state: 'refused', phase: 'approval', category: 'invalid-approval'}); } finally { await invalid.stop(); }
  x.t.p.providerCapabilityTest = original; await x.t.save();
  const get = x.t.provider.getMockImplementation()!;
  x.t.provider.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === '/v2/meetings/' + meetingIds[0]) throw Error('PRIVATE-PROVIDER-ERROR');
    return get(input, init);
  });
  const h = await x.t.start();
  try {
    expect(await h.providerPreflight()).toEqual({state: 'refused', phase: 'meeting-read', category: 'unavailable'});
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect((await readdir(x.t.folder)).includes('provider-evidence.aead')).toBe(false);
  } finally { await h.stop(); }
});


it.each(['boundary', 'boundary-minus-one'])('provider preflight cutoff classification follows the actual revalidation (%s)', async mode => {
  const x = await providerProofUnit(mode), h = await x.t.start(), files = (await readdir(x.t.folder)).sort();
  try {
    expect(await h.providerPreflight()).toEqual(mode === 'boundary' ? {state: 'refused', phase: 'approval', category: 'invalid-approval'} : {state: 'ready', phase: 'complete', category: 'ready'});
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect(x.t.mails).toHaveLength(0);
    expect((await readdir(x.t.folder)).sort()).toEqual(files);
  } finally { await h.stop(); }
});


it.each([
  ['empty-disabled', undefined, 'missing-rooms'],
  ['empty-disabled', false, 'invalid-approval'],
  ['empty-disabled', 'true', 'invalid-approval'],
  ['empty-enabled', true, 'missing-rooms'],
  ['empty-invalid-enable', true, 'invalid-shape'],
  ['empty-null', true, 'invalid-shape'],
  ['empty-extra', true, 'unrepresented-fields'],
  ['empty-populated', true, 'invalid-shape'],
])('empty-room witness refuses %s / %s before effects', async (mode, witness, category) => {
  const x = await providerProofUnit(String(mode), witness), h = await x.t.start(), files = (await readdir(x.t.folder)).sort();
  try {
    expect(await h.providerPreflight()).toEqual({state: 'refused', phase: category === 'invalid-approval' ? 'approval' : 'breakout-shape', category});
    await expect(h.providerTest()).rejects.toThrow(/^Live host refused$/);
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect(x.t.mails).toHaveLength(0);
    expect((await readdir(x.t.folder)).sort()).toEqual(files);
  } finally { await h.stop(); }
});

it('empty-room witness permits only the bound disabled omission and explicit full readback', async () => {
  const x = await providerProofUnit('empty-disabled', true), h = await x.t.start(), files = (await readdir(x.t.folder)).sort();
  try {
    expect(await h.providerPreflight()).toEqual({state: 'ready', phase: 'complete', category: 'ready'});
    expect(x.counts()).toEqual({posts: 0, patches: 0}); expect((await readdir(x.t.folder)).sort()).toEqual(files);
    expect(await h.providerTest()).toEqual({state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: false});
    expect(x.rooms()).toEqual([{name: 'Group A', participants: ['first@example.test']}, {name: 'Group B', participants: ['second@example.test']}]);
    expect(x.counts()).toEqual({posts: 1, patches: 1}); expect(x.t.mails).toHaveLength(0);
    const bytes = await readFile(x.statePath, 'utf8'); expect(bytes).not.toContain('third@example.test'); expect(bytes).not.toContain('PRIVATE');
    expect(await h.providerTest()).toEqual({state: 'recorded', registered: 1, rooms: 0, unchanged: false, readOnly: true});
    expect(x.counts()).toEqual({posts: 1, patches: 1});
  } finally { await h.stop(); }
});

it.each(['empty-drift', 'empty-readback-missing', 'empty-readback-wrong'])('empty-room witness preserves raw preimage and exact readback: %s', async mode => {
  const x = await providerProofUnit(mode, true), h = await x.t.start();
  try {
    expect(await h.providerTest()).toEqual({state: 'uncertain', registered: 1, rooms: 0, unchanged: false, readOnly: false});
    const counts = {posts: 1, patches: mode === 'empty-drift' ? 0 : 1}; expect(x.counts()).toEqual(counts);
    expect(await h.providerTest()).toMatchObject({state: 'uncertain', readOnly: true});
    expect(x.counts()).toEqual(counts); expect(x.t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it('empty-room witness cannot be moved to another meeting or approval scope', async () => {
  const x = await providerProofUnit('empty-disabled', true), approval = x.t.p.providerCapabilityTest!;
  const codec = new ZoomPrivateCodec({activeKeyId: x.t.p.keyId, readKey: () => Buffer.alloc(32, 11)});
  const aad = JSON.stringify(['operator-pilot-provider-approval', x.t.p.runtime.organizationId, x.t.p.runtime.applicationId, x.t.p.runtime.environmentId, 'main', x.t.p.connectionKey, approval.runId]);
  const original = codec.open(approval.envelope, aad) as Record<string, unknown>;
  for (const kind of ['meeting', 'scope']) {
    x.t.p.providerCapabilityTest = {...approval, envelope: codec.seal({...original, ...(kind === 'meeting' ? {meetingId: '99999999999'} : {})}, kind === 'scope' ? aad + 'other' : aad)};
    await x.t.save(); const h = await x.t.start();
    try {
      expect(await h.providerPreflight()).toEqual({state: 'refused', phase: 'approval', category: 'invalid-approval'});
      await expect(h.providerTest()).rejects.toThrow(/^Live host refused$/); expect(x.counts()).toEqual({posts: 0, patches: 0});
      expect((await readdir(x.t.folder)).includes('provider-evidence.aead')).toBe(false);
    } finally { await h.stop(); }
  }
});


it.each(['missing', 'extra', 'wrong-membership', 'duplicate', 'non-approved', 'contact', 'scope'] as const)('five-target natural refuses %s without settings or delivery effects', async kind => {
  const n = await naturalFixture(true, kind === 'missing' ? 0 : kind === 'extra' ? 2 : 1), {t} = n;
  if (kind === 'wrong-membership') n.body.bAddresses = ['first@example.test', 'third@example.test'];
  if (kind === 'duplicate') n.body.aAddresses = ['first@example.test', 'second@example.test', 'second@example.test'];
  if (kind === 'scope') t.p.runtime.applicationId = 'other-application';
  if (kind === 'non-approved') (t.store.all(SessionProviderRegistrant) as {state: string}[])[0]!.state = 'denied';
  if (kind === 'contact') n.body.addresses[2] = 'different@example.test';
  await n.save(); const before = structuredClone(t.store.rows), h = await t.start();
  try {
    expect(await h.prepareDelivery({applyApprovedCohort: true})).toEqual({state: 'refused', changed: 0});
    expect(t.store.rows).toEqual(before); await expect(h.startDelivery()).rejects.toThrow('Live host refused');
    expect(t.mails).toHaveLength(0); expect(JSON.stringify(await h.status())).not.toContain('example.test');
  } finally { await h.stop(); }
});

it('five-target natural keeps genuine uncertain A history and refuses restart without another POST', async () => {
  const n = await naturalFixture(true), {t} = n; let uncertain = false;
  const original = t.provider.getMockImplementation()!;
  t.provider.mockImplementation(async (...args) => {
    const response = await original(...args);
    if (new URL(String(args[0])).hostname === 'mail.example.test' && !uncertain) { uncertain = true; throw new Error('PRIVATE-UNCERTAIN'); }
    return response;
  });
  const h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    await h.startDelivery(); vi.setSystemTime(new Date(n.at(20))); await vi.advanceTimersByTimeAsync(60010);
    expect((await h.status()).delivery).toMatchObject({expected: 5, uncertain: 1, blocked: true});
  } finally { await h.stop(); }
  const before = t.mails.length, restarted = await t.start();
  try { expect((await restarted.prepareDelivery()).state).toBe('refused'); await expect(restarted.startDelivery()).rejects.toThrow(); expect(t.mails).toHaveLength(before); }
  finally { await restarted.stop(); }
});


it('natural ledger larger than profile bound reopens without rewriting keys or ciphertext', async () => {
  const n = await naturalFixture(true, 1, 3000), {t} = n;
  let h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    const encrypted = await readFile(t.p.deliveryNatural!.statePath, 'utf8');
    expect(Buffer.byteLength(encrypted)).toBeGreaterThan(65536);
    expect(Buffer.byteLength(encrypted)).toBeLessThanOrEqual(1048576);
    const original = await n.ledger();
    await h.stop(); h = await t.start();
    expect(await h.prepareDelivery()).toEqual({state: 'prepared', changed: 0});
    expect((await h.status()).delivery).toEqual({expected: 5, accepted: 0, uncertain: 0, failed: 0, attempting: 0, blocked: false});
    expect(await readFile(t.p.deliveryNatural!.statePath, 'utf8')).toBe(encrypted);
    expect(await n.ledger()).toEqual(original);
    expect(t.mails).toHaveLength(0);
    expect(JSON.stringify(await h.status())).not.toContain('https://zoom.us');
  } finally { await h.stop(); }
});

it.each(['first', 'replacement'] as const)('natural ledger oversized encoded %s write preserves prior files', async kind => {
  const n = await naturalFixture(true), {t} = n;
  const h = await t.start();
  try {
    let prior: string | undefined;
    if (kind === 'replacement') {
      expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
      prior = await readFile(t.p.deliveryNatural!.statePath, 'utf8');
      await h.startDelivery();
    }
    const files = (await readdir(t.folder)).sort();
    const seal = ZoomPrivateCodec.prototype.seal;
    vi.spyOn(ZoomPrivateCodec.prototype, 'seal').mockImplementation(function (this: ZoomPrivateCodec, value, aad) {
      const encrypted = seal.call(this, value, aad);
      // Valid authenticated envelope, with legal JSON trailing whitespace. The
      // encoded file, rather than plaintext/string length, owns the bound.
      return aad === n.purpose('operator-pilot-natural-ledger') ? encrypted + ' '.repeat(1048576) : encrypted;
    });
    if (kind === 'first') {
      expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('partial');
      await expect(readFile(t.p.deliveryNatural!.statePath)).rejects.toMatchObject({code: 'ENOENT'});
    } else {
      vi.setSystemTime(new Date(n.at(20)));
      await runtimeOf(h).components.worker.reconcileNow();
      expect(t.mails).toHaveLength(3);
      expect((await h.status()).delivery?.blocked).toBe(true);
      expect(await readFile(t.p.deliveryNatural!.statePath, 'utf8')).toBe(prior);
    }
    expect((await readdir(t.folder)).sort()).toEqual(files);
  } finally { await h.stop(); }
});

it('natural ledger oversized read refuses before activation and preserves encrypted state', async () => {
  const n = await naturalFixture(true), {t} = n;
  let h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    await h.stop();
    const oversized = (await readFile(t.p.deliveryNatural!.statePath, 'utf8')) + ' '.repeat(1048576);
    await writeFile(t.p.deliveryNatural!.statePath, oversized);
    h = await t.start();
    expect(await h.prepareDelivery()).toEqual({state: 'refused', changed: 0});
    await expect(h.startDelivery()).rejects.toThrow('Live host refused');
    expect(await readFile(t.p.deliveryNatural!.statePath, 'utf8')).toBe(oversized);
    expect(t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});


it('natural ledger exact encoded bound remains readable after clean stop', async () => {
  const n = await naturalFixture(true), {t} = n;
  const seal = ZoomPrivateCodec.prototype.seal;
  vi.spyOn(ZoomPrivateCodec.prototype, 'seal').mockImplementation(function (this: ZoomPrivateCodec, value, aad) {
    const encrypted = seal.call(this, value, aad);
    return aad === n.purpose('operator-pilot-natural-ledger') ? encrypted + ' '.repeat(1048576 - Buffer.byteLength(encrypted)) : encrypted;
  });
  let h = await t.start();
  try {
    expect((await h.prepareDelivery({applyApprovedCohort: true})).state).toBe('prepared');
    const bytes = await readFile(t.p.deliveryNatural!.statePath);
    expect(bytes.length).toBe(1048576);
    await h.stop(); h = await t.start();
    expect((await h.prepareDelivery()).state).toBe('prepared');
    expect((await h.status()).delivery).toMatchObject({expected: 5, accepted: 0, blocked: false});
    expect(await readFile(t.p.deliveryNatural!.statePath)).toEqual(bytes);
    expect(t.mails).toHaveLength(0);
  } finally { await h.stop(); }
});

it.each(['profile.json', 'registry.json'])('natural ledger limit does not enlarge %s intake', async name => {
  const t = await unit();
  const path = join(t.folder, name);
  await writeFile(path, (await readFile(path, 'utf8')) + ' '.repeat(65536));
  await expect(loadLiveProfile(join(t.folder, 'profile.json'))).rejects.toThrow();
  expect(t.fetchCalls).toEqual([]);
});
