// Fixed test runner: owns remote CLI stdin inside the fixture container, independent
// of SSH. It never imports SDK internals, opens a browser, or retries uncertain mail.
import {spawn} from 'node:child_process';
import {open, lstat} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REFUSED = 'Pilot supervisor refused';
const runner = fileURLToPath(new URL('./zoom-pilot.mjs', import.meta.url));
const hostEntry = fileURLToPath(new URL('../tests/fixtures/operator-pilot-live.js', import.meta.url));
const fail = () => { throw new Error(REFUSED); };
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k));
function argumentsOf(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--profile', '--deadline', '--receipt', '--arm', '--apply-approved-cohort'].includes(key) || Object.hasOwn(result, key)) fail();
    if (key === '--arm' || key === '--apply-approved-cohort') result[key] = true;
    else { const value = argv[++i]; if (typeof value !== 'string' || value.startsWith('--')) fail(); result[key] = value; }
  }
  for (const key of ['--profile', '--receipt']) if (typeof result[key] !== 'string' || !result[key].startsWith('/') || /[\r\n\0]/.test(result[key])) fail();
  const deadline = Date.parse(result['--deadline']);
  if (!Number.isFinite(deadline) || new Date(deadline).toISOString() !== result['--deadline'] || deadline <= Date.now()) fail();
  return {...result, deadline};
}
async function supervise(options) {
  const parent = await lstat(dirname(options['--receipt']));
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) fail();
  const receipt = await open(options['--receipt'], 'wx', 0o600);
  const child = spawn(process.execPath, ['--max-old-space-size=256', runner, '--remote', '--live', '--profile', options['--profile'], '--host-entry', hostEntry, '--max-frame-bytes', '65536'], {shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: {PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8'}});
  let nextId = 0, pending, cancelledId, buffered = '', stopping = false, stopped = false, closed = false, failure = false, timer, deadlineTimer;
  let counts = {expected: 0, accepted: 0, uncertain: 0, failed: 0, attempting: 0, blocked: false};
  let resolveClosed; const terminal = new Promise(resolve => { resolveClosed = resolve; });
  const request = (op, extra = {}) => {
    if (pending || closed) return Promise.reject(new Error(REFUSED));
    const id = ++nextId;
    return new Promise((resolve, reject) => { pending = {id, op, resolve, reject}; child.stdin.write(JSON.stringify({version: 1, id, op, ...extra}) + '\n', error => { if (error) broken(); }); });
  };
  const stop = () => {
    if (stopping) return; stopping = true; clearTimeout(timer); clearTimeout(deadlineTimer);
    if (pending) { cancelledId = pending.id; pending.reject(new Error(REFUSED)); pending = undefined; }
    void request('stop').then(value => { if (!exact(value, ['stopped']) || value.stopped !== true) failure = true; else stopped = true; child.stdin.end(); }, () => { failure = true; child.stdin.end(); });
  };
  const broken = () => { failure = true; stop(); };
  const signal = () => { failure = true; stop(); };
  process.on('SIGTERM', signal); process.on('SIGINT', signal);
  child.stdin.on('error', broken); child.stderr.on('error', broken); child.stderr.resume();
  child.once('error', broken);
  child.once('close', code => { closed = true; if (code !== 0 || !stopped || buffered.length !== 0) failure = true; pending?.reject(new Error(REFUSED)); pending = undefined; resolveClosed(); });
  child.stdout.on('error', broken);
  child.stdout.on('data', chunk => {
    if (closed) return;
    buffered += chunk.toString('utf8');
    if (Buffer.byteLength(buffered) > 65536) { buffered = ''; broken(); return; }
    let at;
    while ((at = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, at); buffered = buffered.slice(at + 1);
      try {
        const frame = JSON.parse(line);
        // A request canceled by stop may finish late. Never accept its metadata.
        if (stopping && frame.id === cancelledId && frame.version === 1 && ['result', 'error'].includes(frame.kind)) { cancelledId = undefined; continue; }
        if (!exact(frame, ['version', 'id', 'kind', frame.kind === 'error' ? 'error' : 'result']) || frame.version !== 1 || frame.id !== pending?.id || !['result', 'error'].includes(frame.kind)) fail();
        const active = pending; pending = undefined;
        if (frame.kind === 'error') active.reject(new Error(REFUSED)); else active.resolve(frame.result);
      } catch { broken(); }
    }
  });
  const readCounts = status => {
    if (!status || status.stage !== 'send' || status.stopped || !Number.isSafeInteger(status.failures) || status.failures < 0) fail();
    const d = status.delivery;
    if (!exact(d, ['expected', 'accepted', 'uncertain', 'failed', 'attempting', 'blocked']) || typeof d.blocked !== 'boolean' || !['expected', 'accepted', 'uncertain', 'failed', 'attempting'].every(k => Number.isSafeInteger(d[k]) && d[k] >= 0 && d[k] <= 5) || ![4, 5].includes(d.expected)) fail();
    if (counts.expected !== 0 && d.expected !== counts.expected) fail();
    if (d.accepted + d.uncertain + d.failed + d.attempting > d.expected) fail();
    counts = {...d};
    if (status.failures || d.blocked || d.uncertain || d.failed) { failure = true; return false; }
    return d.accepted !== d.expected;
  };
  const poll = async () => {
    try {
      if (!readCounts(await request('status'))) { stop(); return; }
      timer = setTimeout(poll, 30000);
    } catch { broken(); }
  };
  const deadline = () => {
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) { failure = true; stop(); }
    else deadlineTimer = setTimeout(deadline, Math.min(remaining, 2147483647));
  };
  deadline();
  try {
    const prepared = await request('prepare', {applyApprovedCohort: options['--apply-approved-cohort'] === true});
    if (!prepared || prepared.state !== 'prepared' || prepared.running !== false) fail();
    const waiting = readCounts(await request('status'));
    if (!waiting || !options['--arm']) stop();
    else {
      if (counts.attempting) fail();
      const started = await request('send');
      if (!started || started.state !== 'prepared' || started.running !== true) fail();
      await poll();
    }
  } catch { broken(); }
  await terminal;
  clearTimeout(timer); clearTimeout(deadlineTimer);
  process.off('SIGTERM', signal); process.off('SIGINT', signal);
  try { await receipt.writeFile(JSON.stringify({version: 1, stopped, success: !failure, delivery: counts}) + '\n'); await receipt.sync(); } finally { await receipt.close(); }
  if (failure) fail();
}
export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--check') || argv.length === 0) { process.stdout.write('Pilot supervisor ready; proof NOT executed\n'); return; }
  const options = argumentsOf(argv);
  await supervise(options);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { process.stderr.write(REFUSED + '\n'); process.exitCode = 1; });
}
