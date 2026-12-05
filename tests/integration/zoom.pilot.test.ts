import {afterEach, describe, expect, it, vi} from 'vitest';
import type {NotificationTemplateDefinition} from '@linked.cm/notifications/channels';
import {getShapeGraphs} from '@_linked/core/utils/graphRouting';
import {hostFixture, ctx} from '../fixtures/host.js';
import {connectionId} from '../fixtures/main-dsl.js';
import {createOperatorPilot, OAUTH_CALLBACK_REFUSED, type OperatorPilotPorts, type OperatorPilotStage} from '../fixtures/operator-pilot.js';
import {SessionMainAccessError} from '../../src/backend/main/context.js';
import type {SessionOrganizerOperation} from '../../src/contracts/management.js';
import type {AuthorizedMainContext} from '../../src/contracts/runtime.js';
import {ZoomGrantRecord} from '../../src/shapes/models.js';
import type {ReadySessionRuntime} from '../../src/backend/host/composition.js';

const operator: AuthorizedMainContext = {...ctx, actorId: 'operator-pilot'};
const redirectUrl = 'https://app.example/callback';
const meetingIds = ['90071992547409931231', '90071992547409931232', '90071992547409931233'];
const allowedOperations = ['overview', 'beginConnection', 'completeConnection', 'listImportable', 'importSession', 'preview', 'setSeriesReminderPolicy', 'getSeriesReminderPolicy', 'setProviderAudience', 'getProviderAudience', 'reconcileProviderRegistrants'] as const satisfies readonly SessionOrganizerOperation[];
const reminderTemplate = {key: 'fixture-reminder', version: '1'};
const changeTemplate = {key: 'fixture-change', version: '1'};
const title = '{{title}}';
const templates: NotificationTemplateDefinition[] = [
  {key: reminderTemplate.key, version: reminderTemplate.version, locales: {en: {title, text: title, subject: 'Fixture reminder', html: '<p>' + title + '</p>', requiredVariables: ['title']}}},
  {key: changeTemplate.key, version: changeTemplate.version, locales: {en: {title, text: title, subject: 'Fixture change', html: '<p>' + title + '</p>', requiredVariables: ['title']}}},
];
const policyBase = {offsetsMinutes: [30], channels: ['email'], reminderTemplate, changeTemplate, notifyChanges: true, lateGraceMinutes: 2, expiryMinutesAfterStart: 15, staleData: 'suppress' as const};
const SECRET = 'fixture-private-secret-value';
const PROVIDER_SECRET = 'fixture-provider-secret-value';

function providerResponse(input: unknown): Response {
  const url = new URL(String(input));
  if (url.origin === 'https://zoom.us' && url.pathname === '/oauth/token') {
    return Response.json({access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600, scope: 'meeting:read'});
  }
  if (url.origin !== 'https://api.zoom.us') throw new Error('Unexpected synthetic target');
  if (url.pathname === '/v2/users/me') return Response.json({id: 'fixture-host', account_id: 'acct'});
  if (url.pathname === '/v2/users/fixture-host/meetings') {
    return Response.json({meetings: meetingIds.map(id => ({id, topic: 'Synthetic ' + id})), next_page_token: ''});
  }
  const id = url.pathname.split('/')[url.pathname.split('/').indexOf('meetings') + 1];
  if (!id || !meetingIds.includes(id)) throw new Error('Unexpected synthetic target');
  if (url.pathname.endsWith('/registrants')) {
    const approved = url.searchParams.get('status') === 'approved';
    return Response.json({registrants: approved ? [0, 1].map(n => ({id: 'fixture-reg-' + n, email: ['first@example.test', 'second@example.test'][n], status: 'approved', join_url: 'https://zoom.us/j/' + id + '?tk=fixture-' + n})) : [], next_page_token: ''});
  }
  return Response.json({id, type: 8, topic: 'Synthetic ' + id, start_time: '2026-12-01T01:00:00Z', duration: 60, timezone: 'UTC', occurrences: [{occurrence_id: 'o1', start_time: '2026-12-01T01:00:00Z', duration: 60}], settings: {approval_type: 0, registration_type: 2}});
}

function setup(stage: OperatorPilotStage, mailStatus = 200) {
  const f = hostFixture();
  const sent: unknown[] = [];
  let authorizeCount = 0, privateCount = 0;
  const provider = vi.fn(async (input?: unknown) => providerResponse(input));
  const authorization = vi.fn(async () => 'fixture-mail-token');
  const http: OperatorPilotPorts['transport']['http'] = async request => {
    sent.push(structuredClone(request));
    return {status: mailStatus, body: mailStatus === 200 ? {message: 'OK', request_id: 'fixture-request-' + sent.length} : {}};
  };
  const binding = f.options.binding;
  if (!binding) throw new Error('synthetic binding missing');
  binding.authorize = async (context, _operation) => {
    authorizeCount += 1;
    if (context.actorId !== operator.actorId && context.actorId !== f.options.runtime.automationActorId) throw new SessionMainAccessError();
    if (context.organizationId !== operator.organizationId || context.applicationId !== operator.applicationId || context.environmentId !== operator.environmentId || context.branchId !== 'main') throw new SessionMainAccessError();
    if (binding.dataset.dataRoot?.() !== binding.dataRoot) throw new SessionMainAccessError();
    if (Object.keys(getShapeGraphs(binding.dataset)).length === 0) throw new SessionMainAccessError();
    if (f.options.isCurrent() !== true) throw new SessionMainAccessError();
  };
  binding.verifyPrivateAccess = async context => {
    privateCount += 1;
    if (context.actorId !== operator.actorId && context.actorId !== f.options.runtime.automationActorId) throw new SessionMainAccessError();
    if (binding.dataset.dataRoot?.() !== binding.dataRoot) throw new SessionMainAccessError();
  };
  f.options.authorizeOrganizer = async (context, operation) => {
    if (context.actorId !== operator.actorId || !allowedOperations.includes(operation as typeof allowedOperations[number])) throw new SessionMainAccessError();
  };
  f.options.authorizeProvider = async context => {
    if (context.actorId !== operator.actorId) throw new SessionMainAccessError();
  };
  f.options.authorizeNotification = async context => {
    if (context.actorId !== f.options.runtime.automationActorId) throw new SessionMainAccessError();
  };
  f.options.configuration = {...f.options.configuration!, providerRegistry: {locale: 'en'}};
  f.options.channels = {repository: f.options.channels.repository, templates, adapters: [{kind: 'zeptomail', options: {providerAccountId: 'fixture-mail', endpoint: 'https://mail.example.test/v1.1/email', sender: {address: 'fixture-sender@example.test'}, authorization, http}}]};
  const ports: OperatorPilotPorts = {options: f.options, binding, operator, provider, transport: {authorization, http}, stage, allowedOperations};
  return {f, sent, provider, authorization, authorizeCount: () => authorizeCount, privateCount: () => privateCount, pilot: createOperatorPilot(ports), binding, ports};
}

afterEach(() => { vi.useRealTimers(); });

const LIVE_ENTRY_REFUSED = 'Live pilot uses the operator runner; synthetic entry refused';
function assertSyntheticEntry(): void {
  if (process.env.LINKED_ZOOM_PILOT_OPT_IN === 'yes' || Boolean(process.env.LINKED_ZOOM_PILOT_CONFIG)) throw new Error(LIVE_ENTRY_REFUSED);
}

assertSyntheticEntry();

describe('synthetic operator pilot', () => {
  it('stays inert until an explicit pilot call and refuses a live launcher selection', () => {
    const previousOpt = process.env.LINKED_ZOOM_PILOT_OPT_IN;
    const previousConfig = process.env.LINKED_ZOOM_PILOT_CONFIG;
    process.env.LINKED_ZOOM_PILOT_OPT_IN = 'yes';
    process.env.LINKED_ZOOM_PILOT_CONFIG = 'fixture-live-config-not-read';
    try {
      expect(() => assertSyntheticEntry()).toThrow(LIVE_ENTRY_REFUSED);
    } finally {
      if (previousOpt === undefined) delete process.env.LINKED_ZOOM_PILOT_OPT_IN; else process.env.LINKED_ZOOM_PILOT_OPT_IN = previousOpt;
      if (previousConfig === undefined) delete process.env.LINKED_ZOOM_PILOT_CONFIG; else process.env.LINKED_ZOOM_PILOT_CONFIG = previousConfig;
    }
    assertSyntheticEntry();
    const {f, provider, pilot} = setup('read');
    expect(provider).not.toHaveBeenCalled();
    expect(f.secret).not.toHaveBeenCalled();
    expect(f.readKey).not.toHaveBeenCalled();
    const runtime = pilot.open();
    expect(runtime.components.worker.running).toBe(false);
    expect(provider).not.toHaveBeenCalled();
    expect(f.readKey).not.toHaveBeenCalled();
    return pilot.stop(runtime);
  });

  it('completes organizer OAuth through the SDK and rejects a bad callback with no token exchange', async () => {
    const {f, provider, pilot, authorizeCount, privateCount} = setup('read');
    const runtime = pilot.open();
    const opened = runtime.configuration.zoom.oauthRedirectUrl;
    f.options.configuration!.zoom.oauthRedirectUrl = 'https://changed.example/callback';
    try {
      const began = await pilot.begin(runtime, connectionId);
      const authorization = new URL(began.authorizationUrl);
      const state = authorization.searchParams.get('state');
      expect(state).toBeTruthy();
      expect(authorization.searchParams.get('redirect_uri')).toBe(opened);
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorization.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]+$/);
      const before = provider.mock.calls.length;
      const success = redirectUrl + '?code=fixture-auth-code&state=' + state;
      await expect(pilot.complete(runtime, redirectUrl, success + '&error=access_denied')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, success + '&error=')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, success + '&error_description=')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, success + '&error_uri=')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, redirectUrl + '?code=one&code=two&state=' + state)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state + '&state=again')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, 'https://changed.example/callback', success)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, 'https://app.example/other?code=fixture-auth-code&state=' + state)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, 'https://evil.example/callback?code=fixture-auth-code&state=' + state)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(runtime.runNative(operator, components => components.services.organizer.completeConnection({...operator, actorId: 'intruder'}, {state: state ?? '', code: 'fixture-auth-code'}))).rejects.toThrow();
      expect(provider.mock.calls.length).toBe(before);
      expect(String(await pilot.complete(runtime, redirectUrl, success + '&error=access_denied').catch(error => error))).not.toContain('access_denied');
      const done = await pilot.complete(runtime, redirectUrl, success);
      expect(done.connectionId).toBe(connectionId);
      await expect(pilot.complete(runtime, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.complete(runtime, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=fixture-wrong-state')).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      const stored = JSON.stringify(f.ds.all(ZoomGrantRecord));
      expect(f.ds.all(ZoomGrantRecord).length).toBeGreaterThan(0);
      expect(stored).not.toContain('fixture-access-token');
      expect(stored).not.toContain('fixture-auth-code');
      expect(authorizeCount()).toBeGreaterThan(0);
      expect(privateCount()).toBeGreaterThan(0);
    } finally { await pilot.stop(runtime); }
  });

  it('denies the wrong actor, scope, foreign connection, retired binding, and stopped runtime', async () => {
    const {f, provider, pilot} = setup('read');
    const runtime = pilot.open();
    try {
      const queries = f.ds.queries.length;
      const providerCalls = provider.mock.calls.length;
      await expect(runtime.runNative({...operator, actorId: 'intruder'}, components => components.services.organizer.overview({...operator, actorId: 'intruder'}))).rejects.toThrow();
      await expect(runtime.runNative({...operator, organizationId: 'foreign-organization'}, components => components.services.organizer.overview({...operator, organizationId: 'foreign-organization'}))).rejects.toThrow();
      await expect(runtime.runNative(operator, components => components.services.organizer.createSession(operator, {connectionId, operationId: 'fixture-create', common: {title: 'Fixture', kind: 'meeting', startUtc: '2026-12-01T01:00:00Z', endUtc: '2026-12-01T02:00:00Z', timezone: 'UTC'}, providerSettings: {version: 1}}))).rejects.toThrow(SessionMainAccessError);
      expect(f.ds.queries.length).toBe(queries);
      await expect(runtime.runNative(operator, components => components.services.organizer.listImportable(operator, {connectionId: 'https://test.example/foreign'}))).rejects.toThrow();
      expect(provider.mock.calls.length).toBe(providerCalls);
      f.current.mockReturnValue(false);
      await expect(runtime.runNative(operator, components => components.services.organizer.overview(operator))).rejects.toThrow();
      f.current.mockReturnValue(true);
      expect((await runtime.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
      expect(provider.mock.calls.length).toBe(providerCalls);
    } finally { await pilot.stop(runtime); }
    await expect(runtime.runNative(operator, components => components.services.organizer.overview(operator))).rejects.toThrow();
    const replacement = pilot.open();
    try {
      expect((await replacement.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
    } finally { await pilot.stop(replacement); }
  });

  it('keeps an enabled reminder and change policy on the read stage from starting mail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const {sent, provider, authorization, pilot} = setup('read');
    const runtime = pilot.open();
    try {
      await connectAndImport(pilot, runtime);
      const saved = await setTestSeriesPolicies(runtime, true);
      expect(saved).toHaveLength(2);
      expect(saved.every(item => Boolean(item.revision))).toBe(true);
      const worker = {...operator, actorId: runtime.runtime.automationActorId};
      const work = await runtime.runNative(worker, components => components.source.read(worker, '2026-12-01T00:30:00.000Z'));
      expect(work).toHaveLength(4);
      await runtime.start();
      expect(runtime.components.worker.running).toBe(false);
      await runtime.runNative(worker, components => components.worker.reconcileNow());
      expect(sent).toHaveLength(0);
      expect(authorization).not.toHaveBeenCalled();
      expect(provider.mock.calls.some(call => String(call[0]).includes('mail.example.test'))).toBe(false);
    } finally {
      await pilot.stop(runtime);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('sends exactly four selected reminder jobs through the worker and does not repeat them', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const prepared = setup('read');
    const reading = prepared.pilot.open();
    let selected: string[] = [];
    try { selected = await connectAndImport(prepared.pilot, reading); }
    finally { await prepared.pilot.stop(reading); }
    const sending = setup('send');
    sending.f.ds.rows = prepared.f.ds.rows;
    const runtime = sending.pilot.open();
    const worker = {...operator, actorId: runtime.runtime.automationActorId};
    try {
      await setTestSeriesPolicies(runtime, false);
      expect(await runtime.runNative(worker, components => components.source.read(worker, '2026-12-01T00:30:00.000Z'))).toHaveLength(0);
      await setTestSeriesPolicies(runtime, true);
      const overview = await runtime.runNative(operator, components => components.services.organizer.overview(operator));
      const chosen = new Set(overview.sessions.filter(session => session.providerSessionId !== meetingIds[2]).flatMap(session => session.occurrences.map(occurrence => occurrence.id)));
      const held = overview.sessions.filter(session => session.providerSessionId === meetingIds[2]).flatMap(session => session.occurrences.map(occurrence => occurrence.id));
      const work = await runtime.runNative(worker, components => components.source.read(worker, '2026-12-01T00:30:00.000Z'));
      expect(work).toHaveLength(4);
      expect(work.every(item => chosen.has(item.source.id))).toBe(true);
      expect(work.some(item => held.includes(item.source.id))).toBe(false);
      expect(selected).toHaveLength(3);
      const poll = vi.spyOn(runtime.components.worker, 'reconcileNow');
      try {
        await runtime.start();
        expect(runtime.components.worker.running).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(poll).toHaveBeenCalledTimes(1);
        const result = poll.mock.results[0];
        if (!result || result.type !== 'return') throw new Error('scheduled poll missing');
        await result.value;
        expect(deliveryPairs(sending.sent)).toEqual(expectedDeliveries());
        expect(JSON.stringify(sending.sent)).not.toContain(meetingIds[2]);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(60000);
        expect(poll).toHaveBeenCalledTimes(2);
        const again = poll.mock.results[1];
        if (!again || again.type !== 'return') throw new Error('scheduled poll missing');
        await again.value;
        expect(sending.sent).toHaveLength(4);
      } finally { poll.mockRestore(); }
    } finally {
      await sending.pilot.stop(runtime);
      expect(vi.getTimerCount()).toBe(0);
    }
    const replacement = sending.pilot.open();
    const restart = vi.spyOn(replacement.components.worker, 'reconcileNow');
    try {
      await replacement.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(restart).toHaveBeenCalledTimes(1);
      const restarted = restart.mock.results[0];
      if (!restarted || restarted.type !== 'return') throw new Error('scheduled poll missing');
      await restarted.value;
      expect(sending.sent).toHaveLength(4);
    } finally {
      restart.mockRestore();
      await sending.pilot.stop(replacement);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('does not overlap two runtimes and allows a later replacement after drain', async () => {
    const {pilot} = setup('read');
    const first = pilot.open();
    expect((await first.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
    const second = pilot.open();
    await expect(second.runNative(operator, components => components.services.organizer.overview(operator))).rejects.toThrow();
    await pilot.stop(first);
    const third = pilot.open();
    try {
      expect((await third.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
    } finally { await pilot.stop(third); }
  });

  it('hides thrown private and provider secrets and does not resend an unknown delivery', async () => {
    const {f, pilot} = setup('read');
    f.readKey.mockImplementation(() => { throw new Error(SECRET); });
    const runtime = pilot.open();
    try {
      await expect(pilot.begin(runtime, connectionId)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(pilot.begin(runtime, connectionId)).rejects.toThrow(expect.not.stringContaining(SECRET));
    } finally { await pilot.stop(runtime); }
    const providerSecret = setup('read');
    providerSecret.provider.mockImplementation(async () => { throw new Error(PROVIDER_SECRET); });
    const oauth = providerSecret.pilot.open();
    try {
      const began = await providerSecret.pilot.begin(oauth, connectionId);
      const state = new URL(began.authorizationUrl).searchParams.get('state');
      await expect(providerSecret.pilot.complete(oauth, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state)).rejects.toThrow(OAUTH_CALLBACK_REFUSED);
      await expect(providerSecret.pilot.complete(oauth, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state)).rejects.toThrow(expect.not.stringContaining(PROVIDER_SECRET));
    } finally { await providerSecret.pilot.stop(oauth); }

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const prepared = setup('read');
    const reading = prepared.pilot.open();
    try { await connectAndImport(prepared.pilot, reading); }
    finally { await prepared.pilot.stop(reading); }
    const uncertain = setup('send', 503);
    uncertain.f.ds.rows = prepared.f.ds.rows;
    const remembered = prepared.f.ds.rows.size;
    const sending = uncertain.pilot.open();
    const poll = vi.spyOn(sending.components.worker, 'reconcileNow');
    try {
      await setTestSeriesPolicies(sending, true);
      await sending.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(poll).toHaveBeenCalledTimes(1);
      const result = poll.mock.results[0];
      if (!result || result.type !== 'return') throw new Error('scheduled poll missing');
      await result.value;
      expect(deliveryPairs(uncertain.sent)).toEqual(expectedDeliveries());
      const attempted = uncertain.sent.length;
      expect(attempted).toBe(4);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(60000);
      expect(poll).toHaveBeenCalledTimes(2);
      const later = poll.mock.results[1];
      if (!later || later.type !== 'return') throw new Error('scheduled poll missing');
      await later.value;
      expect(uncertain.sent).toHaveLength(attempted);
      expect(JSON.stringify(uncertain.sent)).not.toContain('fixture-access-token');
      expect(uncertain.f.ds.rows.size).toBeGreaterThanOrEqual(remembered);
    } finally {
      poll.mockRestore();
      await uncertain.pilot.stop(sending);
      expect(vi.getTimerCount()).toBe(0);
    }
    const attempted = uncertain.sent.length;
    expect(uncertain.f.ds.rows.size).toBeGreaterThanOrEqual(remembered);
    const replacement = uncertain.pilot.open();
    const restart = vi.spyOn(replacement.components.worker, 'reconcileNow');
    try {
      await replacement.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(restart).toHaveBeenCalledTimes(1);
      const result = restart.mock.results[0];
      if (!result || result.type !== 'return') throw new Error('scheduled poll missing');
      await result.value;
      expect(uncertain.sent).toHaveLength(attempted);
    } finally {
      restart.mockRestore();
      await uncertain.pilot.stop(replacement);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('refuses a mutated redirect and still accepts the opened runtime redirect', async () => {
    const {f, pilot} = setup('read');
    const runtime = pilot.open();
    try {
      f.options.configuration!.zoom.oauthRedirectUrl = 'https://changed.example/callback';
      const began = await pilot.begin(runtime, connectionId);
      expect(new URL(began.authorizationUrl).searchParams.get('redirect_uri')).toBe(redirectUrl);
      expect(runtime.configuration.zoom.oauthRedirectUrl).toBe(redirectUrl);
    } finally { await pilot.stop(runtime); }
  });

  it('hides private option reads and refuses a closed stage before runtime construction', () => {
    const marker = 'private-test-marker';
    const leaked = setup('read');
    leaked.binding.dataset.dataRoot = () => { throw new Error(marker); };
    expect(() => leaked.pilot.open()).toThrow('Session request unavailable');
    expect(() => leaked.pilot.open()).toThrow(expect.not.stringContaining(marker));
    expect(leaked.provider).not.toHaveBeenCalled();
    expect(leaked.f.readKey).not.toHaveBeenCalled();
    expect(leaked.f.secret).not.toHaveBeenCalled();
    const physical = setup('read');
    const opened = physical.pilot.open();
    expect(opened.status).toBe('ready');
    return physical.pilot.stop(opened);
  });

  it('refuses runtime stage values before configuration access', () => {
    const marker = 'private-test-marker';
    for (const value of [null, 'send-now', 1, false]) {
      const built = setup('read');
      let reads = 0;
      const configuration = built.ports.options.configuration;
      Object.defineProperty(built.ports.options, 'configuration', {configurable: true, get() { reads += 1; return configuration; }});
      Object.defineProperty(built.ports, 'stage', {configurable: true, get() { return value; }});
      expect(() => built.pilot.open()).toThrow('Session request unavailable');
      expect(reads).toBe(0);
      expect(built.f.readKey).not.toHaveBeenCalled();
      expect(built.provider).not.toHaveBeenCalled();
    }
    const throwing = setup('read');
    const stageCause = new Error('synthetic-stage-cause');
    Object.defineProperty(throwing.ports, 'stage', {configurable: true, get() { throw new Error(marker, {cause: stageCause}); }});
    const stageFailure = unavailableError(() => { void throwing.pilot.stage; });
    const openFailure = unavailableError(() => { throwing.pilot.open(); });
    expect(stageFailure.message).toBe('Session request unavailable');
    expect(openFailure.message).toBe('Session request unavailable');
    expect(stageFailure.cause).toBeUndefined();
    expect(openFailure.cause).toBeUndefined();
    expect(stageFailure.message).not.toContain(marker);
    expect(openFailure.message).not.toContain(marker);
    expect(throwing.privateCount()).toBe(0);
    expect(throwing.f.secret).not.toHaveBeenCalled();
    const readable = setup('read');
    const sendable = setup('send');
    expect(readable.pilot.stage).toBe('read');
    expect(sendable.pilot.stage).toBe('send');
    expect(readable.privateCount()).toBe(0);
    expect(sendable.privateCount()).toBe(0);
    const omitted = setup('read');
    Reflect.deleteProperty(omitted.ports, 'stage');
    const quiet = omitted.pilot.open();
    expect(quiet.components.worker.running).toBe(false);
    return omitted.pilot.stop(quiet);
  });

  it('keeps method and bound receivers through OAuth and scheduled delivery', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const prepared = setup('read');
    const fetchOwner = prepared.ports;
    const innerFetch = fetchOwner.provider;
    function provider(this: OperatorPilotPorts, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
      if (this !== fetchOwner) throw new Error('detached provider');
      return innerFetch(input, init);
    }
    Object.defineProperty(fetchOwner, 'provider', {configurable: true, writable: true, value: provider});
    const options = prepared.ports.options;
    function authorizeOrganizer(this: typeof options, context: AuthorizedMainContext, operation: SessionOrganizerOperation) {
      if (this !== options) throw new Error('detached organizer');
      if (context.actorId !== operator.actorId || !allowedOperations.some(item => item === operation)) throw new SessionMainAccessError();
      return Promise.resolve();
    }
    Object.defineProperty(options, 'authorizeOrganizer', {configurable: true, writable: true, value: authorizeOrganizer});
    let providerAuthorizations = 0;
    const authorizeProvider = (context: AuthorizedMainContext) => {
      providerAuthorizations += 1;
      if (context.actorId !== operator.actorId) throw new SessionMainAccessError();
      return Promise.resolve();
    };
    Object.defineProperty(options, 'authorizeProvider', {configurable: true, writable: true, value: authorizeProvider});
    const reading = prepared.pilot.open();
    try { await connectAndImport(prepared.pilot, reading); }
    finally { await prepared.pilot.stop(reading); }
    expect(providerAuthorizations).toBeGreaterThan(0);
    const sending = setup('send');
    sending.f.ds.rows = prepared.f.ds.rows;
    let arrowDeliveries = 0;
    const countDelivery = () => { arrowDeliveries += 1; };
    const mail = {
      token: 'fixture-mail-token',
      authorization(this: {token: string}): Promise<string> {
        if (this !== mail) throw new Error('detached authorization');
        return Promise.resolve(this.token);
      },
      http(this: {token: string}, request: ChannelHttpRequest): Promise<{status: number; body: unknown}> {
        if (this !== mail) throw new Error('detached http');
        countDelivery();
        sending.sent.push(structuredClone(request));
        return Promise.resolve({status: 200, body: {message: 'OK', request_id: 'fixture-request-' + sending.sent.length}});
      },
    };
    Object.defineProperty(sending.ports, 'transport', {configurable: true, writable: true, value: mail});
    const runtime = sending.pilot.open();
    const poll = vi.spyOn(runtime.components.worker, 'reconcileNow');
    try {
      await setTestSeriesPolicies(runtime, true);
      await runtime.start();
      expect(runtime.components.worker.running).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(poll).toHaveBeenCalledTimes(1);
      const result = poll.mock.results[0];
      if (!result || result.type !== 'return') throw new Error('scheduled poll missing');
      await result.value;
      expect(deliveryPairs(sending.sent)).toEqual(expectedDeliveries());
      expect(arrowDeliveries).toBe(4);
    } finally {
      poll.mockRestore();
      await sending.pilot.stop(runtime);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('keeps the open-time organizer and provider while a later open selects replacements', async () => {
    const built = setup('read');
    const fetchOwner = built.ports;
    const innerFetch = fetchOwner.provider;
    const options = built.ports.options;
    let permitOrganizer = true;
    let originalProviderCalls = 0;
    let originalOrganizerCalls = 0;
    function provider(this: OperatorPilotPorts, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
      if (this !== fetchOwner) throw new Error('detached provider');
      originalProviderCalls += 1;
      return innerFetch(input, init);
    }
    function authorizeOrganizer(this: typeof options, context: AuthorizedMainContext, operation: SessionOrganizerOperation) {
      if (this !== options) throw new Error('detached organizer');
      originalOrganizerCalls += 1;
      if (!permitOrganizer) throw new SessionMainAccessError();
      if (context.actorId !== operator.actorId || !allowedOperations.some(item => item === operation)) throw new SessionMainAccessError();
      return Promise.resolve();
    }
    Object.defineProperty(fetchOwner, 'provider', {configurable: true, writable: true, value: provider});
    Object.defineProperty(options, 'authorizeOrganizer', {configurable: true, writable: true, value: authorizeOrganizer});
    const runtime = built.pilot.open();
    let replacementOrganizerCalls = 0;
    let replacementProviderCalls = 0;
    let organizerCallsAtComplete = 0;
    try {
      const began = await built.pilot.begin(runtime, connectionId);
      const state = new URL(began.authorizationUrl).searchParams.get('state');
      Object.defineProperty(options, 'authorizeOrganizer', {configurable: true, writable: true, value(this: typeof options) {
        if (this !== options) throw new Error('detached organizer');
        replacementOrganizerCalls += 1;
        return Promise.resolve();
      }});
      Object.defineProperty(fetchOwner, 'provider', {configurable: true, writable: true, value(this: OperatorPilotPorts, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
        if (this !== fetchOwner) throw new Error('detached provider');
        replacementProviderCalls += 1;
        return innerFetch(input, init);
      }});
      permitOrganizer = false;
      await expect(runtime.runNative(operator, components => components.services.organizer.overview(operator))).rejects.toThrow(SessionMainAccessError);
      expect(replacementOrganizerCalls).toBe(0);
      permitOrganizer = true;
      expect((await runtime.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
      expect(replacementOrganizerCalls).toBe(0);
      const providerCallsBeforeComplete = originalProviderCalls;
      const done = await built.pilot.complete(runtime, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state);
      expect(done.connectionId).toBe(connectionId);
      expect(originalProviderCalls - providerCallsBeforeComplete).toBe(2);
      expect(replacementOrganizerCalls).toBe(0);
      expect(replacementProviderCalls).toBe(0);
      organizerCallsAtComplete = originalOrganizerCalls;
    } finally { await built.pilot.stop(runtime); }
    const later = built.pilot.open();
    try {
      expect((await later.runNative(operator, components => components.services.organizer.overview(operator))).connections).toHaveLength(1);
      expect(replacementOrganizerCalls).toBeGreaterThan(0);
      expect(replacementProviderCalls).toBe(0);
      expect(originalOrganizerCalls).toBe(organizerCallsAtComplete);
    } finally { await built.pilot.stop(later); }
  });

  it('sends through transport methods captured at open and selects replacements on the next open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:30:00Z'));
    const prepared = setup('read');
    const reading = prepared.pilot.open();
    try { await connectAndImport(prepared.pilot, reading); }
    finally { await prepared.pilot.stop(reading); }
    const sending = setup('send');
    sending.f.ds.rows = prepared.f.ds.rows;
    const pendingRows = structuredClone(sending.f.ds.rows);
    const transport = sending.ports.transport;
    let originalAuthorizationCalls = 0;
    let originalHttpCalls = 0;
    let replacementAuthorizationCalls = 0;
    let replacementHttpCalls = 0;
    function authorization(this: typeof transport): Promise<string> {
      if (this !== transport) throw new Error('detached authorization');
      originalAuthorizationCalls += 1;
      return Promise.resolve('fixture-mail-token');
    }
    function http(this: typeof transport, request: Parameters<OperatorPilotPorts['transport']['http']>[0]): ReturnType<OperatorPilotPorts['transport']['http']> {
      if (this !== transport) throw new Error('detached http');
      originalHttpCalls += 1;
      sending.sent.push(structuredClone(request));
      return Promise.resolve({status: 200, body: {message: 'OK', request_id: 'fixture-request-' + sending.sent.length}});
    }
    function replacementAuthorization(this: typeof transport): Promise<string> {
      if (this !== transport) throw new Error('detached authorization');
      replacementAuthorizationCalls += 1;
      return Promise.resolve('fixture-mail-token');
    }
    function replacementHttp(this: typeof transport, request: Parameters<OperatorPilotPorts['transport']['http']>[0]): ReturnType<OperatorPilotPorts['transport']['http']> {
      if (this !== transport) throw new Error('detached http');
      replacementHttpCalls += 1;
      sending.sent.push(structuredClone(request));
      return Promise.resolve({status: 200, body: {message: 'OK', request_id: 'fixture-request-' + sending.sent.length}});
    }
    transport.authorization = authorization;
    transport.http = http;
    const runtime = sending.pilot.open();
    transport.authorization = replacementAuthorization;
    transport.http = replacementHttp;
    const poll = vi.spyOn(runtime.components.worker, 'reconcileNow');
    try {
      await setTestSeriesPolicies(runtime, true);
      await runtime.start();
      expect(runtime.components.worker.running).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(poll).toHaveBeenCalledTimes(1);
      const result = poll.mock.results[0];
      if (!result || result.type !== 'return') throw new Error('scheduled poll missing');
      await result.value;
      expect(deliveryPairs(sending.sent)).toEqual(expectedDeliveries());
      expect(originalHttpCalls).toBe(4);
      expect(originalAuthorizationCalls).toBeGreaterThan(0);
      expect(replacementAuthorizationCalls).toBe(0);
      expect(replacementHttpCalls).toBe(0);
    } finally {
      poll.mockRestore();
      await sending.pilot.stop(runtime);
      expect(vi.getTimerCount()).toBe(0);
    }
    sending.f.ds.rows = pendingRows;
    const later = sending.pilot.open();
    const restart = vi.spyOn(later.components.worker, 'reconcileNow');
    try {
      await setTestSeriesPolicies(later, true);
      await later.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(restart).toHaveBeenCalledTimes(1);
      const restarted = restart.mock.results[0];
      if (!restarted || restarted.type !== 'return') throw new Error('scheduled poll missing');
      await restarted.value;
      expect(replacementHttpCalls).toBe(4);
      expect(originalHttpCalls).toBe(4);
      expect(replacementAuthorizationCalls).toBeGreaterThan(0);
      expect(deliveryPairs(sending.sent.slice(4))).toEqual(expectedDeliveries());
    } finally {
      restart.mockRestore();
      await sending.pilot.stop(later);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('SDK send activates delivery and maintenance; default read activates neither', async () => {
    vi.useFakeTimers();
    const armed = setup('send');
    armed.f.options.configuration!.maintenanceActivation = {runtime: {...armed.f.options.runtime}, enabled: true};
    const sending = armed.pilot.open();
    try {
      await sending.start();
      expect(sending.components.services.tasks.started).toBe(true);
      expect(sending.components.worker.running).toBe(true);
    } finally {
      await armed.pilot.stop(sending);
      expect(vi.getTimerCount()).toBe(0);
    }
    const plain = setup('send');
    const idleMaintenance = plain.pilot.open();
    try {
      await idleMaintenance.start();
      expect(idleMaintenance.components.services.tasks.started).toBe(true);
      expect(idleMaintenance.components.worker.running).toBe(true);
    } finally {
      await plain.pilot.stop(idleMaintenance);
      expect(vi.getTimerCount()).toBe(0);
    }
    const omitted = setup('read');
    const reading = omitted.pilot.open();
    try {
      await reading.start();
      expect(reading.components.services.tasks.started).toBe(false);
      expect(reading.components.worker.running).toBe(false);
    } finally {
      await omitted.pilot.stop(reading);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

type ChannelHttpRequest = {url: string; method: 'POST'; headers: Readonly<Record<string, string>>; body: Readonly<Record<string, unknown>>; signal?: AbortSignal};

function unavailableError(read: () => void): Error {
  try {
    read();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('Session request unavailable');
}

function comparePairs(left: readonly [string, string], right: readonly [string, string]): number {
  if (left[0] < right[0]) return -1;
  if (left[0] > right[0]) return 1;
  if (left[1] < right[1]) return -1;
  if (left[1] > right[1]) return 1;
  return 0;
}

function expectedDeliveries(): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const email of ['first@example.test', 'second@example.test']) {
    for (const id of meetingIds.slice(0, 2)) pairs.push([email, '<p>Synthetic ' + id + '</p>']);
  }
  return pairs.sort(comparePairs);
}

function unknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deliveryPairs(sent: readonly unknown[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const item of sent) {
    if (!unknownRecord(item)) throw new Error('delivery pair');
    if (typeof item.url !== 'string' || item.method !== 'POST') throw new Error('delivery pair');
    if (!unknownRecord(item.body)) throw new Error('delivery pair');
    const body = item.body;
    const to = body.to;
    if (!Array.isArray(to) || to.length !== 1) throw new Error('delivery pair');
    const rawRecipient = to[0];
    if (!unknownRecord(rawRecipient)) throw new Error('delivery pair');
    const recipient = rawRecipient;
    if (!unknownRecord(recipient.email_address)) throw new Error('delivery pair');
    const emailAddress = recipient.email_address;
    const address = emailAddress.address;
    const htmlbody = body.htmlbody;
    if (typeof address !== 'string' || typeof htmlbody !== 'string') throw new Error('delivery pair');
    pairs.push([address, htmlbody]);
  }
  return pairs.sort(comparePairs);
}

async function setTestSeriesPolicies(runtime: ReadySessionRuntime, enabled: boolean) {
  return runtime.runNative(operator, async ({services: {organizer}}) => {
    const overview = await organizer.overview(operator);
    const selected = overview.sessions.filter(session =>
      session.providerSessionId === meetingIds[0] || session.providerSessionId === meetingIds[1]);
    expect(selected).toHaveLength(2);
    return Promise.all(selected.map(async ({id: sessionId}) => {
      const current = await organizer.getSeriesReminderPolicy(operator, {sessionId});
      return organizer.setSeriesReminderPolicy(operator, {
        sessionId, expectedRevision: current.policy?.revision ?? null, policy: {...policyBase, enabled},
      });
    }));
  });
}

async function connectAndImport(pilot: ReturnType<typeof createOperatorPilot>, runtime: ReadySessionRuntime): Promise<string[]> {
  const began = await pilot.begin(runtime, connectionId);
  const state = new URL(began.authorizationUrl).searchParams.get('state');
  await pilot.complete(runtime, redirectUrl, redirectUrl + '?code=fixture-auth-code&state=' + state);
  const listed = await runtime.runNative(operator, components => components.services.organizer.listImportable(operator, {connectionId}));
  expect(listed.items.map(item => item.ref.providerSessionId)).toEqual(meetingIds);
  const selected: string[] = [];
  for (const [index, item] of listed.items.entries()) {
    const imported = await runtime.runNative(operator, components => components.services.organizer.importSession(operator, {connectionId, providerSessionId: item.ref.providerSessionId, operationId: 'fixture-import-' + index}));
    expect(imported.state).toBe('confirmed');
    if (imported.state === 'confirmed') selected.push(imported.sessionId);
  }
  for (const sessionId of selected.slice(0, 2)) {
    const audience = await runtime.runNative(operator, components => components.services.organizer.setProviderAudience(operator, {sessionId, expectedRevision: null, enabled: true}));
    expect(audience.revision).toBeTruthy();
    expect(await runtime.runNative(operator, components => components.services.organizer.reconcileProviderRegistrants(operator, {sessionId}))).toMatchObject({state: 'synced', counts: {approved: 2}});
  }
  const grants = runtime.components.binding.dataset;
  expect(JSON.stringify(grants)).not.toContain('fixture-access-token');
  expect(ZoomGrantRecord.shape.id.length).toBeGreaterThan(0);
  return selected;
}
