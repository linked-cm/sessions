// Explicit live operator entry. Local target metadata selects either direct Node fields
// or remoteLauncher (optionally selected by --remote-launcher). The latter runs one
// reviewed absolute executable with no arguments; it is never a shell command prefix.
import {spawn as spawnChild} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REFUSED = 'Pilot operation refused';
const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
function refuse() { throw new Error(REFUSED); }
function keys(value, required, optional = []) {
  if (!object(value) || required.some(key => !own(value, key)) || Object.keys(value).some(key => ![...required, ...optional].includes(key))) refuse();
}
function bound(value) { if (!Number.isSafeInteger(value) || value <= 0) refuse(); return value; }
function frame(value) {
  keys(value, ['version', 'id', 'op'], ['applyApprovedCohort', 'titles', 'titlePrefix']);
  if (value.version !== 1 || !integer(value.id) || !['begin', 'discover', 'read', 'provider-test', 'provider-preflight', 'prepare', 'send', 'status', 'stop'].includes(value.op)) refuse();
  if (own(value, 'applyApprovedCohort') && (!['prepare', 'send'].includes(value.op) || typeof value.applyApprovedCohort !== 'boolean')) refuse();
  if (value.op === 'discover') return {...value, ...discoverySelection(value)};
  if (own(value, 'titles') || own(value, 'titlePrefix')) refuse();
  return value;
}
function requestedTitles(value) {
  if (!Array.isArray(value) || !value.length || value.some(title => typeof title !== 'string' || !title.trim() || /[\x00-\x1f\x7f]/.test(title)) || new Set(value).size !== value.length) refuse();
  return [...value];
}
function discoverySelection(value) {
  if (own(value, 'titles') === own(value, 'titlePrefix')) refuse();
  if (own(value, 'titles')) return {titles: requestedTitles(value.titles)};
  const captured = value.titlePrefix;
  if (typeof captured !== 'string') refuse();
  const titlePrefix = captured.trim();
  if (!titlePrefix || /[\x00-\x1f\x7f]/.test(titlePrefix)) refuse();
  return {titlePrefix};
}
function safeDiscovery(value, selection) {
  if (!object(value) || !Array.isArray(value.meetings)) refuse();
  const prefix = own(selection, 'titlePrefix') ? selection.titlePrefix.toLowerCase() : undefined;
  if (prefix === undefined && value.meetings.length !== selection.titles.length) refuse();
  const pairs = new Set();
  return {meetings: value.meetings.map((item, index) => {
    if (!object(item) || typeof item.title !== 'string') refuse();
    const title = item.title;
    if (prefix !== undefined) {
      if (!title.toLowerCase().startsWith(prefix) || item.state !== 'matched') refuse();
    } else if (title !== selection.titles[index] || !['matched', 'missing', 'ambiguous'].includes(item.state)) refuse();
    if (item.state !== 'matched') return {title, state: item.state};
    if (typeof item.meetingId !== 'string' || !/^[0-9]+$/.test(item.meetingId)) refuse();
    if (prefix !== undefined) {
      const pair = JSON.stringify([title, item.meetingId]);
      if (pairs.has(pair)) refuse();
      pairs.add(pair);
    }
    return {title, state: 'matched', meetingId: item.meetingId};
  })};
}
function safeProviderPreflight(value) {
  keys(value, ['state', 'phase', 'category']);
  const {state, phase, category} = value;
  const allowed = {
    approval: ['invalid-approval'], grant: ['unavailable', 'invalid-grant'],
    'state-directory': ['invalid-state-path', 'existing-evidence'], 'meeting-read': ['unavailable'],
    'breakout-shape': ['missing-breakout', 'missing-rooms', 'unrepresented-fields', 'invalid-shape'],
    'breakout-conflict': ['name-conflict', 'member-conflict'], 'registrant-list': ['unavailable', 'invalid-registrants'],
    'registrant-witness': ['existing-recipient', 'ambiguous-original', 'nonapproved-original', 'invalid-personal-link'],
    'session-read': ['unavailable', 'ambiguous-session'], complete: ['ready'],
  };
  if (typeof state !== 'string' || typeof phase !== 'string' || typeof category !== 'string' || !own(allowed, phase) || !allowed[phase].includes(category) || (phase === 'complete' ? state !== 'ready' : state !== 'refused')) refuse();
  return {state, phase, category};
}
function safeProviderTest(value) {
  const fields = ['state', 'registered', 'rooms', 'unchanged', 'readOnly'];
  keys(value, fields);
  const result = Object.fromEntries(fields.map(key => [key, value[key]]));
  if (!['confirmed', 'recorded', 'uncertain', 'refused'].includes(result.state) || ![0, 1].includes(result.registered) || ![0, 2].includes(result.rooms) || typeof result.unchanged !== 'boolean' || typeof result.readOnly !== 'boolean') refuse();
  if (result.state === 'confirmed' && (result.registered !== 1 || result.rooms !== 2 || !result.unchanged || result.readOnly)) refuse();
  if (result.state !== 'confirmed' && result.rooms !== 0) refuse();
  if (result.state === 'uncertain' && result.unchanged) refuse();
  if (result.state === 'refused' && (result.registered !== 0 || !result.unchanged || !result.readOnly)) refuse();
  if (result.state === 'recorded' && (result.registered !== 1 || result.unchanged || !result.readOnly)) refuse();
  return result;
}
function safeRegistryDiagnostic(value) {
  keys(value, ['site', 'kind'], ['code']);
  const {site, kind} = value;
  const hasCode = own(value, 'code'), code = hasCode ? value.code : undefined;
  if (!['domain-admission', 'session-read', 'connection-read', 'policy-read', 'audience-read', 'occurrence-read', 'checkpoint-read', 'snapshot-check', 'health-write', 'provider-read', 'provider-list', 'collector', 'projection', 'result'].includes(site) || !['access-denied', 'setup-required', 'registry-unavailable', 'snapshot-changed', 'collection-incomplete', 'zoom-api', 'unexpected'].includes(kind)) refuse();
  if (hasCode && (kind !== 'zoom-api' || !['network-unavailable', 'grant-disconnected', 'invalid-response', 'provider-backoff', 'http-401', 'http-403', 'http-429', 'http-other-4xx', 'http-5xx', 'other'].includes(code))) refuse();
  return {site, kind, ...(hasCode ? {code} : {})};
}
function safeMonitoring(value) {
  keys(value, ['deadline', 'state', 'approval', 'sessions']);
  const {deadline, state, approval, sessions: rawSessions} = value;
  const instant = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  if (!instant(deadline) || !['running', 'stopped', 'expired', 'failed'].includes(state) || !['not-supplied', 'expired', 'schedule-changed', 'matches'].includes(approval) || !Array.isArray(rawSessions) || rawSessions.length !== 2) refuse();
  const fields = ['meetingId', 'startUtc', 'endUtc', 'timeZone', 'lastSyncedAt', 'nextAuditAt', 'syncState'];
  const sessions = [0, 1].map(index => {
    if (!own(rawSessions, index)) refuse();
    const raw = rawSessions[index];
    keys(raw, fields);
    // Accessor-backed inputs are captured once. Validate and emit this owned DTO.
    const row = Object.fromEntries(fields.map(key => [key, raw[key]]));
    if (typeof row.meetingId !== 'string' || !/^[0-9]+$/.test(row.meetingId) || !['startUtc', 'endUtc', 'lastSyncedAt', 'nextAuditAt'].every(key => instant(row[key])) || typeof row.timeZone !== 'string' || !['synced', 'syncing', 'retry-needed', 'mapping-review'].includes(row.syncState)) refuse();
    try { new Intl.DateTimeFormat('en', {timeZone: row.timeZone}); } catch { refuse(); }
    return row;
  });
  if (new Set(sessions.map(row => row.meetingId)).size !== 2) refuse();
  return {deadline, state, approval, sessions};
}

function safeStatus(value) {
  if (!object(value) || !['read', 'send'].includes(value.stage) || !['prepared', 'running', 'stopped'].every(key => typeof value[key] === 'boolean') || !integer(value.failures)) refuse();
  let lastReadFailure;
  if (own(value, 'lastReadFailure')) {
    const diagnostic = value.lastReadFailure;
    keys(diagnostic, ['stage', 'category'], ['registry']);
    const {stage, category} = diagnostic;
    if (!['admission', 'grant', 'list', 'import', 'audience-get', 'audience-set', 'registry', 'overview', 'preview'].includes(stage) || !['unavailable', 'setup-required', 'stale', 'repair-required'].includes(category)) refuse();
    lastReadFailure = {stage, category, ...(own(diagnostic, 'registry') ? {registry: safeRegistryDiagnostic(diagnostic.registry)} : {})};
  }
  let delivery;
  if (own(value, 'delivery')) {
    keys(value.delivery, ['expected', 'accepted', 'uncertain', 'failed', 'attempting', 'blocked']);
    if (!['expected', 'accepted', 'uncertain', 'failed', 'attempting'].every(key => integer(value.delivery[key]) && value.delivery[key] <= 5) || typeof value.delivery.blocked !== 'boolean') refuse();
    if (![0, 4, 5].includes(value.delivery.expected)) refuse();
    if (['accepted', 'uncertain', 'failed', 'attempting'].reduce((n, key) => n + value.delivery[key], 0) > value.delivery.expected) refuse();
    delivery = {...value.delivery};
  }
  if (own(value, 'monitoring') && value.stage !== 'read') refuse();
  return {...(own(value, 'monitoring') ? {monitoring: safeMonitoring(value.monitoring)} : {}), ...(delivery ? {delivery} : {}), stage: value.stage, prepared: value.prepared, running: value.running, stopped: value.stopped, failures: value.failures, ...(lastReadFailure ? {lastReadFailure} : {})};
}
function safeRead(value) {
  const names = ['imported', 'reconciled', 'disabled', 'preview'];
  if (!object(value) || names.some(name => !integer(value[name]))) refuse();
  return Object.fromEntries(names.map(name => [name, value[name]]));
}
function safePreparation(value) {
  if (!object(value) || !['prepared', 'refused', 'partial'].includes(value.state) || !integer(value.changed)) refuse();
  return {state: value.state, changed: value.changed};
}
function browserUrl(value) {
  if (typeof value !== 'string') refuse();
  const url = new URL(value);
  if (url.origin !== 'https://zoom.us' || url.pathname !== '/oauth/authorize' || url.username || url.password || url.hash) refuse();
  const names = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method'];
  if ([...url.searchParams.keys()].some(name => !names.includes(name)) || names.some(name => url.searchParams.getAll(name).length !== 1 || !url.searchParams.get(name))) refuse();
  if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256') refuse();
  if (['client_id', 'state', 'code_challenge'].some(name => /[\s\x00-\x1f\x7f]/.test(url.searchParams.get(name)))) refuse();
  const redirect = new URL(url.searchParams.get('redirect_uri'));
  if (redirect.protocol !== 'https:' || redirect.username || redirect.password || redirect.search || redirect.hash) refuse();
  return value;
}
function writeFrame(output, value, limit, complete) {
  const text = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(text) > limit) refuse();
  output.write(text, complete);
}
// A bounded transport decoder, not a task queue. Terminal input always reaches stop.
function lines(input, limit, onLine, onTerminal) {
  let pending = Buffer.alloc(0), terminal = false;
  const finish = (reason = 'end') => { if (!terminal) { terminal = true; onTerminal(reason === 'end' && pending.length ? 'invalid' : reason); } };
  const ended = () => finish();
  const errored = () => finish('error');
  const data = chunk => {
    if (terminal) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let index = 0; index <= bytes.length; index += 1) {
      if (index < bytes.length && bytes[index] !== 10) continue;
      const part = bytes.subarray(start, index);
      if (pending.length + part.length > limit) { finish('invalid'); return; }
      pending = Buffer.concat([pending, part]); start = index + 1;
      if (index < bytes.length) {
        try { onLine(JSON.parse(pending.toString('utf8'))); } catch { finish('invalid'); return; }
        pending = Buffer.alloc(0);
        if (terminal) return;
      }
    }
  };
  input.on('data', data); input.on('end', ended); input.on('close', ended); input.on('error', errored);
  if (input.readableEnded || input.closed || input.destroyed || input.errored) finish();
  return () => { input.off('data', data); input.off('end', ended); input.off('close', ended); input.off('error', errored); input.pause(); };
}

/** Remote protocol uses only the concrete host's closed surface. No runtime or actor crosses it. */
export function serveHost(hostPromise, {input, output, maxFrameBytes, abort = () => {}}) {
  const limit = bound(maxFrameBytes), ready = Promise.resolve(hostPromise);
  let closing = false, active = false, begun = false, sendAttempted = false, outputFailed = false, lastId = -1, stopping, detach = () => {};
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const emit = (id, kind, result) => {
    if (outputFailed) return;
    try { writeFrame(output, {version: 1, id, kind, ...result}, limit); }
    catch { outputFailed = true; if (!closing) stop(); }
  };
  const stop = id => {
    closing = true; abort();
    if (!stopping) stopping = ready.then(host => host.stop());
    void stopping.then(() => { if (id !== undefined) emit(id, 'result', {result: {stopped: true}}); detach(); resolveDone(); }, () => {
      if (id !== undefined) emit(id, 'error', {error: 'unavailable'});
      // The host retains its referenced listener on failed drain; do not force process exit.
      detach(); rejectDone(new Error(REFUSED));
    });
  };
  output.on('error', () => { outputFailed = true; stop(); });
  detach = lines(input, limit, value => {
    let request;
    try { request = frame(value); } catch { stop(); return; }
    if (request.op === 'stop') { stop(request.id); return; }
    if (closing || request.id <= lastId || (active && request.op !== 'status') || (request.op === 'begin' && begun) || (request.op === 'send' && sendAttempted)) { emit(request.id, 'error', {error: 'refused'}); return; }
    lastId = request.id;
    if (request.op === 'begin') begun = true;
    if (request.op !== 'status') active = true;
    void ready.then(async host => {
      if (closing) return;
      if (request.op === 'status') { emit(request.id, 'result', {result: safeStatus(await host.status())}); return; }
      if (request.op === 'begin') {
        const result = await host.begin();
        if (!closing) emit(request.id, 'browser', {authorizationUrl: browserUrl(result.authorizationUrl)});
      } else if (request.op === 'discover') {
        const result = safeDiscovery(await host.discover(discoverySelection(request)), request); if (!closing) emit(request.id, 'result', {result});
      } else if (request.op === 'provider-preflight') {
        const result = safeProviderPreflight(await host.providerPreflight()); if (!closing) emit(request.id, 'result', {result});
      } else if (request.op === 'provider-test') {
        const result = safeProviderTest(await host.providerTest()); if (!closing) emit(request.id, 'result', {result});
      } else if (request.op === 'read') {
        const result = safeRead(await host.read()); if (!closing) emit(request.id, 'result', {result});
      } else {
        const prepared = safePreparation(await host.prepareDelivery({applyApprovedCohort: request.applyApprovedCohort === true}));
        if (closing) return;
        if (request.op === 'send' && prepared.state === 'prepared') { sendAttempted = true; await host.startDelivery(); }
        if (!closing) emit(request.id, 'result', {result: {...prepared, running: safeStatus(await host.status()).running}});
      }
    }).catch(() => { if (!closing) emit(request.id, 'error', {error: 'unavailable'}); }).finally(() => { if (request.op !== 'status') active = false; });
  }, () => stop());
  void ready.catch(() => stop());
  return done;
}

function textPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || /[\r\n\0]/.test(value)) refuse(); return value; }
function targetOf(value) {
  const base = ['version', 'destination', 'identityFile', 'knownHostsFile', 'maxFrameBytes'];
  const launch = own(value, 'remoteLauncher') ? ['remoteLauncher'] : ['node', 'runner', 'hostEntry', 'profile'];
  keys(value, [...base, ...launch]);
  if (value.version !== 1 || typeof value.destination !== 'string' || value.destination.startsWith('-') || !/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.:-]+$/.test(value.destination)) refuse();
  for (const key of ['identityFile', 'knownHostsFile', ...launch]) textPath(value[key]);
  bound(value.maxFrameBytes); return Object.freeze({...value});
}

const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
export function sshArguments(target) {
  const value = targetOf(target);
  const command = value.remoteLauncher ? 'exec ' + quote(value.remoteLauncher) : ['exec', quote(value.node), quote(value.runner), '--remote', '--live', '--profile', quote(value.profile), '--host-entry', quote(value.hostEntry), '--max-frame-bytes', String(value.maxFrameBytes)].join(' ');
  return ['-T', '-oBatchMode=yes', '-oIdentitiesOnly=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no', '-oConnectTimeout=10', '-i', value.identityFile, '-oUserKnownHostsFile=' + value.knownHostsFile, '--', value.destination, command];
}
function openStandard(url, spawn) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return Promise.reject(new Error(REFUSED));
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url], {shell: false, stdio: 'ignore'});
    child.once('error', () => reject(new Error(REFUSED))); child.once('exit', code => code === 0 ? resolve() : reject(new Error(REFUSED)));
  });
}

/** Browser handoff stays in this process's memory and the explicitly selected opener. */
export function runLocal(target, {input, output, openBrowser = false, spawn = spawnChild, opener = url => openStandard(url, spawnChild)}) {
  const selected = targetOf(target), limit = selected.maxFrameBytes;
  const child = spawn('ssh', sshArguments(selected), {shell: false, stdio: ['pipe', 'pipe', 'pipe']});
  let stopping = false, failed = false, outputFailed = false, exited = false, closed = false, closeCode, settled = false;
  let lastId = -1, writes = 0, opening = 0, detachInput = () => {}, detachOutput = () => {};
  const pending = new Map(), cancelledDiscovery = new Set();
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Child exit precedes closed stdio. Keep decoding final frames and await output callbacks.
  const finish = () => {
    if (!closed || writes || opening || settled) return;
    settled = true; detachInput(); detachOutput();
    const success = closeCode === 0 && !failed && pending.size === 0;
    pending.clear(); cancelledDiscovery.clear(); success ? resolveDone() : rejectDone(new Error(REFUSED));
  };
  const stop = requestedId => {
    if (stopping) return; stopping = true;
    // Remote stop may suppress the reply, or a previously emitted reply may still be in transit.
    // In either case the canceled lookup has no successful result to disclose.
    for (const [id, request] of pending) if (request.op === 'discover') { pending.delete(id); cancelledDiscovery.add(id); }
    let id = requestedId ?? (lastId < Number.MAX_SAFE_INTEGER ? lastId + 1 : 0);
    while (pending.has(id) || cancelledDiscovery.has(id)) id = id < Number.MAX_SAFE_INTEGER ? id + 1 : 0;
    pending.set(id, {version: 1, id, op: 'stop'});
    try { writeFrame(child.stdin, {version: 1, id, op: 'stop'}, limit); } catch { failed = true; }
    try { child.stdin.end(); } catch { failed = true; }
  };
  const fail = () => { failed = true; stop(); finish(); };
  const outputFrame = value => {
    if (outputFailed) return;
    writes += 1;
    try {
      writeFrame(output, value, limit, error => {
        writes -= 1;
        if (error) { outputFailed = true; fail(); }
        finish();
      });
    } catch { writes -= 1; outputFailed = true; fail(); }
  };
  output.on('error', () => { outputFailed = true; fail(); });
  child.once('error', fail);
  child.once('exit', () => { exited = true; });
  child.once('close', code => { closed = true; closeCode = code; finish(); });
  child.stderr?.resume(); // Discard raw SSH/provider diagnostics, not into operator transcripts.
  child.stdin.on('error', fail);
  detachOutput = lines(child.stdout, limit, value => {
    try {
      keys(value, ['version', 'id', 'kind'], ['result', 'authorizationUrl', 'error']);
      if (value.version !== 1 || !integer(value.id)) refuse();
      if (cancelledDiscovery.delete(value.id)) {
        if (!['result', 'error'].includes(value.kind)) refuse();
        return;
      }
      const request = pending.get(value.id);
      if (!request) refuse();
      if (value.kind === 'browser') {
        if (stopping || request.op !== 'begin' || !openBrowser || own(value, 'result') || own(value, 'error')) refuse();
        const url = browserUrl(value.authorizationUrl);
        pending.delete(value.id); opening += 1;
        void Promise.resolve().then(() => opener(url)).then(
          () => outputFrame({version: 1, id: value.id, kind: 'result', result: {browserOpened: true}}),
          () => { outputFrame({version: 1, id: value.id, kind: 'error', error: 'unavailable'}); fail(); },
        ).finally(() => { opening -= 1; finish(); });
      } else if (value.kind === 'error') {
        if (!['refused', 'unavailable'].includes(value.error) || own(value, 'authorizationUrl') || own(value, 'result')) refuse();
        pending.delete(value.id);
        outputFrame({version: 1, id: value.id, kind: 'error', error: value.error});
      } else if (value.kind === 'result') {
        if (own(value, 'authorizationUrl') || own(value, 'error')) refuse();
        let result;
        if (request.op === 'status') result = safeStatus(value.result);
        else if (request.op === 'read') result = safeRead(value.result);
        else if (request.op === 'provider-test') result = safeProviderTest(value.result);
        else if (request.op === 'provider-preflight') result = safeProviderPreflight(value.result);
        else if (request.op === 'discover') result = safeDiscovery(value.result, request);
        else if (request.op === 'send' || request.op === 'prepare') { result = safePreparation(value.result); if (typeof value.result.running !== 'boolean') refuse(); result.running = value.result.running; }
        else if (request.op === 'stop' && value.result?.stopped === true) result = {stopped: true};
        else refuse();
        pending.delete(value.id); outputFrame({version: 1, id: value.id, kind: 'result', result});
      } else refuse();
    } catch { fail(); }
  }, reason => {
    if (reason !== 'end' || pending.size) failed = true;
    if (!exited && !stopping) stop();
    finish();
  });
  detachInput = lines(input, limit, value => {
    const request = frame(value);
    if (request.op === 'stop') { stop(request.id); return; }
    if (stopping || request.id <= lastId || pending.size || opening || (request.op === 'begin' && !openBrowser)) { outputFrame({version: 1, id: request.id, kind: 'error', error: 'refused'}); return; }
    lastId = request.id; pending.set(request.id, request); writeFrame(child.stdin, request, limit);
  }, reason => { if (reason !== 'end') failed = true; stop(); });
  return done;
}

function argumentsOf(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]; if (!['--check', '--local', '--remote', '--live', '--open-browser', '--target', '--profile', '--host-entry', '--max-frame-bytes', '--remote-launcher'].includes(key) || own(result, key)) refuse();
    if (['--target', '--profile', '--host-entry', '--max-frame-bytes', '--remote-launcher'].includes(key)) { const value = argv[++index]; if (!value || value.startsWith('--')) refuse(); result[key] = value; }
    else result[key] = true;
  }
  return result;
}
export async function main(argv = process.argv.slice(2)) {
  const args = argumentsOf(argv);
  if (args['--check']) { process.stdout.write('Runner preflight only; proof NOT executed.\n'); return; }
  if (!args['--live'] || Boolean(args['--local']) === Boolean(args['--remote'])) refuse();
  if (args['--local']) {
    if (!args['--target'] || args['--profile'] || args['--host-entry'] || args['--max-frame-bytes']) refuse();
    const raw = JSON.parse(await readFile(textPath(args['--target']), 'utf8'));
    if (args['--remote-launcher']) {
      if (!object(raw) || ['node', 'runner', 'hostEntry', 'profile'].some(key => own(raw, key)) || (own(raw, 'remoteLauncher') && raw.remoteLauncher !== args['--remote-launcher'])) refuse();
      raw.remoteLauncher = textPath(args['--remote-launcher']);
    }
    const target = targetOf(raw);
    await runLocal(target, {input: process.stdin, output: process.stdout, openBrowser: args['--open-browser'] === true});
  } else {
    if (args['--target'] || args['--open-browser'] || args['--remote-launcher'] || process.stdout.isTTY) refuse();
    const profilePath = textPath(args['--profile']), entry = textPath(args['--host-entry']), maxFrameBytes = bound(Number(args['--max-frame-bytes']));
    // Only this concrete emitted host may run; the input is an assertion, not a module selector.
    if (entry !== fileURLToPath(new URL('../tests/fixtures/operator-pilot-live.js', import.meta.url))) refuse();
    // The remote process owns stdout as a private protocol channel. Package diagnostics
    // must not interleave with frames or disclose provider/profile material to SSH logs.
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace']) console[method] = () => {};
    const abort = new AbortController();
    const ready = import('../tests/fixtures/operator-pilot-live.js').then(module => module.startOperatorPilotHost({profilePath, stdin: process.stdin, signal: abort.signal}));
    await serveHost(ready, {input: process.stdin, output: process.stdout, maxFrameBytes, abort: () => abort.abort()});
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { process.stderr.write(REFUSED + '\n'); process.exitCode = 1; });
}
