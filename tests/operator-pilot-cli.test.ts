import {EventEmitter} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {mkdtemp, mkdir, writeFile, readFile, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {it, expect, vi} from 'vitest';
import type {OperatorPilotHost} from './fixtures/operator-pilot-live.js';
import {deferred} from './fixtures/host.js';

const url = new URL('../scripts/zoom-pilot.mjs', import.meta.url);
const runner = await import('../scripts/zoom-pilot.mjs');
type FakeChild = EventEmitter & {stdin: PassThrough; stdout: PassThrough; stderr: PassThrough};
const privateUrl = 'https://zoom.us/oauth/authorize?' + new URLSearchParams({response_type: 'code', client_id: 'synthetic', redirect_uri: 'https://app.example/callback', state: 'PRIVATE-HANDOFF', code_challenge: 'synthetic-challenge', code_challenge_method: 'S256'});
const target = {version: 1, destination: 'unit@example.test', identityFile: '/synthetic/id', knownHostsFile: '/synthetic/hosts', node: '/synthetic/node', runner: '/synthetic/runner.mjs', hostEntry: '/synthetic/host.js', profile: '/synthetic/profile.json', maxFrameBytes: 8192};
function output() { const stream = new PassThrough(); let text = ''; stream.on('data', bytes => { text += bytes.toString(); }); return {stream, text: () => text, frames: () => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))}; }
function send(input: PassThrough, id: number, op: string, extra = {}) { input.write(JSON.stringify({version: 1, id, op, ...extra}) + '\n'); }
function hostFixture() {
  let running = false, stopped = false;
  const host: OperatorPilotHost = {
    providerPreflight: vi.fn(async () => ({state: 'ready' as const, phase: 'complete' as const, category: 'ready' as const})),
    providerTest: vi.fn(async () => ({state: 'confirmed' as const, registered: 1 as const, rooms: 2 as const, unchanged: true, readOnly: false})),
    port: 0,
    discover: vi.fn<OperatorPilotHost['discover']>(async selection => ({meetings: (selection.titles ?? [selection.titlePrefix]).map((title, index) => ({title, state: 'matched', meetingId: String(90000000000 + index)}))})),
    begin: vi.fn(async () => ({connectionId: 'PRIVATE-CONNECTION', authorizationUrl: privateUrl})),
    read: vi.fn(async () => ({imported: 2, reconciled: 2, disabled: 0, preview: 4})),
    prepareDelivery: vi.fn<OperatorPilotHost['prepareDelivery']>(async input => ({state: input?.applyApprovedCohort ? 'prepared' : 'refused', changed: input?.applyApprovedCohort ? 1 : 0})),
    startDelivery: vi.fn(async () => { running = true; }),
    status: () => ({stage: 'send', prepared: running, running, stopped, failures: 0}),
    stop: vi.fn(async () => { running = false; stopped = true; }),
  };
  return host;
}
function fakeSsh(host: OperatorPilotHost) {
  const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
  const spawn = vi.fn((..._args: unknown[]) => {
    const finish = (code: number) => { child.emit('exit', code); child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', code)); };
    void runner.serveHost(host, {input: child.stdin, output: child.stdout, maxFrameBytes: 8192}).then(() => finish(0), () => finish(1));
    return child;
  });
  return {child, spawn};
}

it('preflight reads no nonexistent target/profile or SSH/browser; entry without live opt-in refuses', () => {
  const env = {PATH: process.env.PATH, TMPDIR: process.env.TMPDIR};
  for (const argv of [[], ['--local', '--target', '/no-synthetic-target'], ['--remote', '--profile', '/no-synthetic-profile', '--host-entry', '/no-entry']]) {
    const checked = spawnSync(process.execPath, [fileURLToPath(url), ...argv, '--check'], {env, encoding: 'utf8'});
    expect(checked.status).toBe(0); expect(checked.stdout).toContain('proof NOT executed'); expect(checked.stderr).toBe('');
  }
  const refused = spawnSync(process.execPath, [fileURLToPath(url), '--remote', '--profile', '/no-synthetic-profile'], {env, encoding: 'utf8'});
  expect(refused.status).toBe(1); expect(refused.stderr).toBe('Pilot operation refused\n');
  const preflight = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/run-proof.mjs', import.meta.url)), 'zoom', '--check'], {env: {...env, LINKED_PROOF_DATASET_URL: 'http://127.0.0.1:1/linked-zoom-test-unit', LINKED_ZOOM_PILOT_CONFIG: '/no-target'}, encoding: 'utf8'});
  expect(preflight.status).toBe(0); expect(preflight.stdout).toContain('proof NOT executed');
});

it('remote uses closed read/prepare/start methods and returns only finite projections', async () => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  expect(host.read).not.toHaveBeenCalled(); expect(host.startDelivery).not.toHaveBeenCalled();
  send(input, 1, 'read'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].result).toEqual({imported: 2, reconciled: 2, disabled: 0, preview: 4});
  send(input, 2, 'send'); await vi.waitFor(() => expect(out.frames()).toHaveLength(2)); expect(host.startDelivery).not.toHaveBeenCalled();
  send(input, 3, 'send', {applyApprovedCohort: true}); await vi.waitFor(() => expect(out.frames()).toHaveLength(3)); expect(host.startDelivery).toHaveBeenCalledTimes(1);
  send(input, 4, 'stop'); await done; expect(host.stop).toHaveBeenCalledTimes(1); expect(out.text()).not.toContain('PRIVATE');
});

it.each(['malformed', 'unknown', 'oversized', 'wrong-version'])('remote %s input stops without private error output', async kind => {
  const host = hostFixture(), input = new PassThrough(), out = output(); const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 256});
  if (kind === 'malformed') input.write('{PRIVATE-BAD\n');
  else if (kind === 'unknown') send(input, 1, 'read', {provider: 'PRIVATE-BAD'});
  else if (kind === 'wrong-version') input.write('{"version":2,"id":1,"op":"read"}\n');
  else input.write('PRIVATE'.repeat(100));
  await done; expect(host.stop).toHaveBeenCalledTimes(1); expect(host.read).not.toHaveBeenCalled(); expect(out.text()).not.toContain('PRIVATE');
});

it('stop remains available while begin/setup is pending and suppresses late browser handoff', async () => {
  const host = hostFixture(), gate = deferred<{connectionId: string; authorizationUrl: string}>(); host.begin = vi.fn(() => gate.promise);
  const input = new PassThrough(), out = output(); const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'begin'); await vi.waitFor(() => expect(host.begin).toHaveBeenCalledOnce()); send(input, 2, 'stop'); await done;
  gate.resolve({connectionId: 'PRIVATE-CONNECTION', authorizationUrl: privateUrl}); await Promise.resolve(); await Promise.resolve();
  expect(out.text()).not.toContain('PRIVATE'); expect(host.stop).toHaveBeenCalledOnce();
  const starting = deferred<OperatorPilotHost>(), input2 = new PassThrough(), abort = vi.fn(); const stopped = runner.serveHost(starting.promise, {input: input2, output: out.stream, maxFrameBytes: 8192, abort});
  input2.end(); await vi.waitFor(() => expect(abort).toHaveBeenCalled()); starting.resolve(host); await stopped;
});

it('duplicate begin/refused state never repeats exchange intent; EOF and failed drain are finite', async () => {
  const host = hostFixture(), input = new PassThrough(), out = output(); const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'begin'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1)); send(input, 2, 'begin');
  expect(out.frames().at(-1).error).toBe('refused'); expect(host.begin).toHaveBeenCalledOnce(); input.end(); await done;
  const bad = hostFixture(); bad.stop = vi.fn(async () => { throw new Error('PRIVATE-DRAIN'); }); const input2 = new PassThrough();
  const failure = runner.serveHost(bad, {input: input2, output: out.stream, maxFrameBytes: 8192}); input2.end(); await expect(failure).rejects.toThrow(/^Pilot operation refused$/);
  expect(out.text()).not.toContain('PRIVATE-DRAIN');
});

it('local no-browser refuses begin before SSH frame, while read and stop work', async () => {
  const host = hostFixture(), ssh = fakeSsh(host), input = new PassThrough(), out = output(), opener = vi.fn(async () => {});
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn, opener});
  send(input, 1, 'begin'); expect(host.begin).not.toHaveBeenCalled(); expect(out.frames()[0].error).toBe('refused');
  send(input, 2, 'read'); await vi.waitFor(() => expect(host.read).toHaveBeenCalledOnce()); await vi.waitFor(() => expect(out.frames()).toHaveLength(2));
  send(input, 3, 'stop'); await done; expect(opener).not.toHaveBeenCalled(); expect(out.text()).not.toContain('PRIVATE');
  expect(ssh.spawn.mock.calls[0]?.[0]).toBe('ssh'); expect(ssh.spawn.mock.calls[0]?.[2]).toEqual({shell: false, stdio: ['pipe', 'pipe', 'pipe']});
});

it('private handoff reaches only selected opener, and opener failure is sanitized with no retry', async () => {
  for (const fail of [false, true]) {
    const host = hostFixture(), ssh = fakeSsh(host), input = new PassThrough(), out = output();
    const opener = vi.fn(async (_value: string) => { if (fail) throw new Error(privateUrl); });
    const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn, opener, openBrowser: true}).then(() => 'ok', error => String(error));
    send(input, 1, 'begin'); await vi.waitFor(() => expect(opener).toHaveBeenCalledExactlyOnceWith(privateUrl));
    await vi.waitFor(() => expect(out.frames().filter(frame => frame.id === 1)).toHaveLength(1)); if (!fail) input.end(); expect(await done).toBe(fail ? 'Error: Pilot operation refused' : 'ok');
    expect(out.text()).not.toContain('PRIVATE'); expect(out.text()).not.toContain('https:'); expect(host.begin).toHaveBeenCalledOnce();
  }
});

it('SSH target arguments remain pinned and quoted; credential values are not inputs', () => {
  const args = runner.sshArguments({...target, profile: "/synthetic/quote'and;space.json"});
  expect(args).toContain('-oStrictHostKeyChecking=yes'); expect(args).toContain('-oForwardAgent=no'); expect(args).toContain('-oIdentitiesOnly=yes');
  expect(args.at(-1)).toContain("'/synthetic/quote'\"'\"'and;space.json'");
  expect(() => runner.sshArguments({...target, destination: '-oProxyCommand=bad'})).toThrow('Pilot operation refused');
  expect(() => runner.sshArguments({...target, maxFrameBytes: 0})).toThrow();
});


it('one prepared send attempt cannot be repeated, including an uncertain start failure', async () => {
  for (const failed of [false, true]) {
    const host = hostFixture(), input = new PassThrough(), out = output();
    if (failed) host.startDelivery = vi.fn(async () => { throw new Error('PRIVATE-UNCERTAIN'); });
    const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
    send(input, 1, 'send', {applyApprovedCohort: true}); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
    send(input, 2, 'send', {applyApprovedCohort: true}); await vi.waitFor(() => expect(out.frames()).toHaveLength(2));
    expect(out.frames()[1].error).toBe('refused'); expect(host.startDelivery).toHaveBeenCalledOnce(); expect(host.prepareDelivery).toHaveBeenCalledOnce();
    send(input, 3, 'stop'); await done; expect(out.text()).not.toContain('PRIVATE');
  }
});

it('broken output or too-small transport limit still drains without an unhandled private error', async () => {
  for (const broken of [false, true]) {
    const host = hostFixture(), input = new PassThrough(), out = output();
    const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: broken ? 8192 : 1});
    if (broken) out.stream.emit('error', new Error('PRIVATE-OUTPUT'));
    else input.write('xx');
    await done; expect(host.stop).toHaveBeenCalledOnce(); expect(out.text()).not.toContain('PRIVATE');
  }
});


it('accounts for every result through stdio close and preserves malformed/missing responses as failure', async () => {
  for (const mode of ['missing', 'malformed', 'late-valid']) {
    const input = new PassThrough(), out = output();
    const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
    child.stdin.resume();
    const result = runner.runLocal(target, {input, output: out.stream, spawn: () => child}).then(() => 'ok', () => 'failed');
    send(input, 1, 'read');
    if (mode === 'malformed') child.stdout.write('[]\n');
    child.emit('exit', 0);
    if (mode === 'late-valid') child.stdout.write(JSON.stringify({version: 1, id: 1, kind: 'result', result: {imported: 1, reconciled: 0, disabled: 1, preview: 0}}) + '\n');
    child.stdout.end(); child.emit('close', 0);
    expect(await result).toBe(mode === 'late-valid' ? 'ok' : 'failed');
    if (mode === 'late-valid') expect(out.frames()[0].result.imported).toBe(1);
  }
});

it('rejects secret-bearing, duplicate and malformed authorization parameters on both sides; canonical SDK shape opens', async () => {
  for (const suffix of ['&code=PRIVATE', '&code_verifier=PRIVATE', '&access_token=PRIVATE', '&client_secret=PRIVATE', '&state=duplicate', '&unknown=PRIVATE']) {
    const host = hostFixture(), input = new PassThrough(), out = output();
    host.begin = vi.fn(async () => ({connectionId: 'PRIVATE', authorizationUrl: privateUrl + suffix}));
    const remote = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
    send(input, 1, 'begin'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
    expect(out.frames()[0].kind).toBe('error'); expect(out.text()).not.toContain('PRIVATE'); input.end(); await remote;
    const localInput = new PassThrough(), localOut = output(), opener = vi.fn(async () => {});
    const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()}); child.stdin.resume();
    const result = runner.runLocal(target, {input: localInput, output: localOut.stream, spawn: () => child, opener, openBrowser: true}).then(() => 'ok', () => 'failed');
    send(localInput, 1, 'begin'); child.stdout.write(JSON.stringify({version: 1, id: 1, kind: 'browser', authorizationUrl: privateUrl + suffix}) + '\n');
    child.emit('exit', 0); child.stdout.end(); child.emit('close', 0);
    expect(await result).toBe('failed'); expect(opener).not.toHaveBeenCalled(); expect(localOut.text()).not.toContain('PRIVATE');
  }
});

it('contains an asynchronous local Writable failure and still requests remote stop', async () => {
  const host = hostFixture(), ssh = fakeSsh(host), input = new PassThrough();
  const sink = new Writable({write(_chunk, _encoding, callback) { callback(new Error('PRIVATE-SINK')); }});
  const result = runner.runLocal(target, {input, output: sink, spawn: ssh.spawn}).then(() => 'ok', error => String(error));
  send(input, 1, 'read');
  expect(await result).toBe('Error: Pilot operation refused'); expect(host.stop).toHaveBeenCalledOnce();
});

it('supports only the fixed launcher variant and separates the SSH destination from options', () => {
  const {node, runner: remoteRunner, hostEntry, profile, ...base} = target;
  void node; void remoteRunner; void hostEntry; void profile;
  const args = runner.sshArguments({...base, destination: 'unit-user@-local.test', remoteLauncher: '/synthetic/fixed launcher'});
  expect(args.at(-1)).toBe("exec '/synthetic/fixed launcher'"); expect(args[args.indexOf('unit-user@-local.test') - 1]).toBe('--');
  expect(() => runner.sshArguments({...target, remoteLauncher: '/synthetic/fixed'})).toThrow();
  expect(() => runner.sshArguments({...base, remoteLauncher: 'relative'})).toThrow();
  expect(() => runner.sshArguments({...target, destination: '-unit@local.test'})).toThrow();
});

it('normal launcher contains invalid Zoom URLs and supports source paths with spaces', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot cli ')); await mkdir(join(root, 'scripts')); await mkdir(join(root, 'tests/integration'), {recursive: true}); await mkdir(join(root, 'bin'));
  for (const file of ['zoom-pilot.mjs', 'run-proof.mjs']) await copyFile(fileURLToPath(new URL('../scripts/' + file, import.meta.url)), join(root, 'scripts', file));
  await writeFile(join(root, 'tests/integration/zoom.pilot.test.ts'), '');
  await writeFile(join(root, 'target.json'), JSON.stringify(target));
  await writeFile(join(root, 'bin/ssh'), '#!' + process.execPath + '\n' + `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);process.stdout.write(JSON.stringify({version:1,id:r.id,kind:'result',result:r.op==='read'?{imported:1,reconciled:0,disabled:1,preview:0}:r.op==='discover'?{meetings:r.titles.map(title=>({title,state:'matched',meetingId:'90000000001'}))}:{stopped:true}})+'\\n');if(r.op==='stop')process.exitCode=0;});`, {mode: 0o700});
  const env = {PATH: join(root, 'bin') + ':' + process.env.PATH, TMPDIR: process.env.TMPDIR, LINKED_PROOF_DATASET_URL: 'http://127.0.0.1:1/linked-zoom-test-cli', LINKED_ZOOM_PILOT_CONFIG: join(root, 'target.json'), LINKED_ZOOM_PILOT_OPT_IN: 'yes'};
  for (const key of ['LINKED_PROOF_DATASET_URL', 'LINKED_PROOF_APP_URL']) {
    const result = spawnSync(process.execPath, [join(root, 'scripts/run-proof.mjs'), 'zoom'], {cwd: root, env: {...env, [key]: 'PRIVATE-INVALID-URL'}, input: '', encoding: 'utf8', timeout: 5000});
    expect(result.status).toBe(1); expect(result.stderr).toContain('Invalid Zoom proof configuration'); expect(result.stderr).not.toContain('PRIVATE-INVALID');
  }
  const result = spawnSync(process.execPath, [join(root, 'scripts/run-proof.mjs'), 'zoom'], {cwd: root, env, input: '{"version":1,"id":1,"op":"read"}\n', encoding: 'utf8', timeout: 5000});
  expect(result.status).toBe(0); expect(result.stderr).toBe('');
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line)); expect(frames[0].result.imported).toBe(1); expect(frames.at(-1).result.stopped).toBe(true);
  const discovery = await new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'scripts/run-proof.mjs'), 'zoom'], {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '', stderr = '', stopped = false;
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Synthetic package entry timed out')); }, 4000);
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.stdout.on('data', bytes => {
      stdout += bytes.toString();
      if (!stopped && stdout.includes('\n')) { stopped = true; child.stdin.end(JSON.stringify({version: 1, id: 2, op: 'stop'}) + '\n'); }
    });
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    child.on('close', status => { clearTimeout(timeout); resolve({status, stdout, stderr}); });
    // A discovery result requires a live operator input stream; EOF cancels it.
    child.stdin.write(JSON.stringify({version: 1, id: 1, op: 'discover', titles: ['Requested']}) + '\n');
  });
  expect(discovery.status).toBe(0); expect(discovery.stderr).toBe('');
  expect(JSON.parse(discovery.stdout.split('\n')[0]!).result).toEqual({meetings: [{title: 'Requested', state: 'matched', meetingId: '90000000001'}]});
  const {node, runner: remoteRunner, hostEntry, profile, ...base} = target;
  void node; void remoteRunner; void hostEntry; void profile;
  await writeFile(join(root, 'target.json'), JSON.stringify(base));
  const fixed = spawnSync(process.execPath, [join(root, 'scripts/zoom-pilot.mjs'), '--local', '--live', '--target', join(root, 'target.json'), '--remote-launcher', '/synthetic/fixed launcher'], {cwd: root, env, input: '{"version":1,"id":1,"op":"read"}\n', encoding: 'utf8', timeout: 5000});
  expect(fixed.status).toBe(0); expect(fixed.stderr).toBe(''); expect(JSON.parse(fixed.stdout.split('\n')[0]!).result.imported).toBe(1);
  await writeFile(join(root, 'target.json'), JSON.stringify(target));
  const mixed = spawnSync(process.execPath, [join(root, 'scripts/zoom-pilot.mjs'), '--local', '--live', '--target', join(root, 'target.json'), '--remote-launcher', '/synthetic/fixed'], {cwd: root, env, input: '', encoding: 'utf8', timeout: 5000});
  expect(mixed.status).toBe(1); expect(mixed.stderr).toBe('Pilot operation refused\n');

});


it.each(['direct-conflict', 'launcher-conflict', 'canonical-and-sibling-options'])('package entry preserves transport arguments: %s', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-forward-')); await mkdir(join(root, 'scripts')); await mkdir(join(root, 'tests/integration'), {recursive: true}); await mkdir(join(root, 'bin'));
  for (const file of ['zoom-pilot.mjs', 'run-proof.mjs']) await copyFile(fileURLToPath(new URL('../scripts/' + file, import.meta.url)), join(root, 'scripts', file));
  await writeFile(join(root, 'tests/integration/zoom.pilot.test.ts'), '');
  const observed = join(root, 'ssh-observed.txt'); await writeFile(observed, '');
  await writeFile(join(root, 'bin/ssh'), '#!' + process.execPath + '\n' + `import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
appendFileSync(process.env.FAKE_OBSERVED,JSON.stringify(process.argv.slice(2))+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);process.stdout.write(JSON.stringify({version:1,id:r.id,kind:'result',result:r.op==='read'?{imported:1,reconciled:0,disabled:1,preview:0}:{stopped:true}})+'\\n');});`, {mode: 0o700});
  const {node, runner: remoteRunner, hostEntry, profile, ...base} = target;
  void node; void remoteRunner; void hostEntry; void profile;
  const chosen = mode === 'direct-conflict' ? target : {...base, remoteLauncher: '/synthetic/launcher-a'};
  await writeFile(join(root, 'target.json'), JSON.stringify(chosen));
  const env = {PATH: join(root, 'bin') + ':' + process.env.PATH, TMPDIR: process.env.TMPDIR, FAKE_OBSERVED: observed, LINKED_PROOF_DATASET_URL: 'http://127.0.0.1:1/linked-zoom-test-cli', LINKED_ZOOM_PILOT_CONFIG: join(root, 'target.json'), LINKED_ZOOM_PILOT_OPT_IN: 'yes'};
  const invoke = (args: string[]) => spawnSync(process.execPath, [join(root, 'scripts/run-proof.mjs'), 'zoom', ...args], {cwd: root, env, input: '{"version":1,"id":1,"op":"read"}\n', encoding: 'utf8', timeout: 5000});
  if (mode !== 'canonical-and-sibling-options') {
    const denied = invoke(['--remote-launcher', '/synthetic/launcher-b']);
    expect(denied.status).toBe(1); expect(denied.stderr).toBe('Pilot operation refused\n'); expect(await readFile(observed, 'utf8')).toBe('');
    const positive = invoke([]); expect(positive.status).toBe(0); expect(positive.stderr).toBe(''); expect(JSON.parse(positive.stdout.split('\n')[0]!).result.imported).toBe(1);
  } else {
    const positive = invoke(['--remote-launcher', '/synthetic/launcher-a', '--open-browser']);
    expect(positive.status).toBe(0); expect(positive.stderr).toBe('');
    const first = await readFile(observed, 'utf8'); expect(JSON.parse(first.trim()).at(-1)).toBe("exec '/synthetic/launcher-a'");
    for (const args of [['--remote-launcher'], ['--remote-launcher', '/synthetic/launcher-a', '--remote-launcher', '/synthetic/launcher-a'], ['--open-browser', '--open-browser'], ['--unknown-transport'], ['--profile', '/synthetic/other']]) {
      const denied = invoke(args); expect(denied.status).toBe(1); expect(denied.stderr).toBe('Pilot operation refused\n'); expect(await readFile(observed, 'utf8')).toBe(first);
    }
  }
});


it('remote host-entry is only an exact concrete-path assertion and never executes a substituted module', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-entry-assertion-'));
  const alternate = join(root, 'alternate.mjs'), marker = join(root, 'executed.txt');
  await writeFile(alternate, 'import {writeFileSync} from "node:fs";writeFileSync(' + JSON.stringify(marker) + ',"EXECUTED");export function startOperatorPilotHost(){throw Error("PRIVATE-MODULE");}');
  const result = spawnSync(process.execPath, [fileURLToPath(url), '--remote', '--live', '--profile', '/nonexistent-synthetic-profile', '--host-entry', alternate, '--max-frame-bytes', '8192'], {env: {PATH: process.env.PATH, TMPDIR: process.env.TMPDIR}, encoding: 'utf8', timeout: 5000});
  expect(result.status).toBe(1); expect(result.stdout).toBe(''); expect(result.stderr).toBe('Pilot operation refused\n');
  await expect(readFile(marker, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
});


it('local and remote discovery forward only the explicit title selection and redact other data', async () => {
  const host = hostFixture(), titles = ['Requested with passcode', 'Requested without passcode'];
  host.discover = vi.fn(async () => ({meetings: [{title: titles[0]!, state: 'matched' as const, meetingId: '90000000001', url: 'PRIVATE-URL'}, {title: titles[1]!, state: 'missing' as const, meetingId: 'PRIVATE-ID'}], privateToken: 'PRIVATE-TOKEN'}));
  const ssh = fakeSsh(host), input = new PassThrough(), out = output(), opener = vi.fn(async () => {});
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn, opener});
  send(input, 1, 'discover', {titles});
  await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(host.discover).toHaveBeenCalledExactlyOnceWith({titles});
  expect(out.frames()[0].result).toEqual({meetings: [{title: titles[0], state: 'matched', meetingId: '90000000001'}, {title: titles[1], state: 'missing'}]});
  expect(out.text()).not.toContain('PRIVATE'); expect(host.read).not.toHaveBeenCalled(); expect(host.begin).not.toHaveBeenCalled(); expect(host.startDelivery).not.toHaveBeenCalled(); expect(opener).not.toHaveBeenCalled();
  send(input, 2, 'stop'); await done;
});

it.each([{}, {titles: []}, {titles: ['same', 'same']}, {titles: ['bad\n']}, {titles: ['Requested'], applyApprovedCohort: true}])('malformed discovery selection %j stops before SDK listing', async extra => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'discover', extra); await done;
  expect(host.discover).not.toHaveBeenCalled(); expect(host.stop).toHaveBeenCalledOnce();
});

it('discovery cannot disclose an unrelated title or secret-shaped meeting ID from a malformed host reply', async () => {
  for (const meeting of [{title: 'UNRELATED', state: 'matched' as const, meetingId: '90000000000'}, {title: 'Requested', state: 'matched' as const, meetingId: 'https://PRIVATE/token'}]) {
    const host = hostFixture(); host.discover = vi.fn(async () => ({meetings: [meeting]}));
    const ssh = fakeSsh(host), input = new PassThrough(), out = output();
    const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
    send(input, 1, 'discover', {titles: ['Requested']}); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
    expect(out.frames()[0]).toEqual({version: 1, id: 1, kind: 'error', error: 'unavailable'});
    expect(out.text()).not.toMatch(/UNRELATED|PRIVATE/); send(input, 2, 'stop'); await done;
  }
});

it('stop while discovery is pending suppresses late requested metadata', async () => {
  const host = hostFixture(), gate = deferred<Awaited<ReturnType<OperatorPilotHost['discover']>>>(); host.discover = vi.fn(() => gate.promise);
  const input = new PassThrough(), out = output(), done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'discover', {titles: ['Requested']}); await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce());
  send(input, 2, 'stop'); await done; gate.resolve({meetings: [{title: 'Requested', state: 'matched', meetingId: '90000000000'}]});
  await Promise.resolve(); await Promise.resolve(); expect(out.text()).not.toContain('90000000000');
});


it.each(['stop', 'eof'])('local discovery cancellation by %s suppresses in-transit metadata and accepts a suppressed remote reply only with stop ACK', async mode => {
  for (const lateReply of [true, false]) {
    const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
    const requests: {id: number; op: string}[] = [];
    child.stdin.on('data', bytes => requests.push(...bytes.toString().trim().split('\n').map((line: string) => JSON.parse(line))));
    const input = new PassThrough(), out = output();
    const done = runner.runLocal(target, {input, output: out.stream, spawn: () => child});
    send(input, 1, 'discover', {titles: ['Requested']});
    if (mode === 'stop') send(input, 1, 'stop'); else input.end();
    await vi.waitFor(() => expect(requests.some(row => row.op === 'stop')).toBe(true));
    const stop = requests.find(row => row.op === 'stop')!; expect(stop.id).not.toBe(1);
    if (lateReply) child.stdout.write(JSON.stringify({version: 1, id: 1, kind: 'result', result: {meetings: [{title: 'Requested', state: 'matched', meetingId: '90000000001'}]}}) + '\n');
    child.stdout.write(JSON.stringify({version: 1, id: stop.id, kind: 'result', result: {stopped: true}}) + '\n');
    child.emit('exit', 0); child.stdout.end(); child.stderr.end(); child.emit('close', 0); await done;
    expect(out.frames()).toEqual([{version: 1, id: stop.id, kind: 'result', result: {stopped: true}}]);
  }
});

it('canceling discovery cannot turn a missing stop acknowledgement into success', async () => {
  const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
  const input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: () => child});
  send(input, 1, 'discover', {titles: ['Requested']}); send(input, 2, 'stop');
  child.emit('exit', 0); child.stdout.end(); child.stderr.end(); child.emit('close', 0);
  await expect(done).rejects.toThrow(/^Pilot operation refused$/); expect(out.frames()).toEqual([]);
});


it.each(['stop', 'eof'])('connected remote suppression on %s completes local drain without a discovery result', async mode => {
  const host = hostFixture(), gate = deferred<Awaited<ReturnType<OperatorPilotHost['discover']>>>(); host.discover = vi.fn(() => gate.promise);
  const ssh = fakeSsh(host), input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'discover', {titles: ['Requested']}); await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce());
  if (mode === 'stop') send(input, 2, 'stop'); else input.end();
  await done; expect(host.stop).toHaveBeenCalledOnce();
  expect(out.frames()).toEqual([{version: 1, id: 2, kind: 'result', result: {stopped: true}}]);
  gate.resolve({meetings: [{title: 'Requested', state: 'matched', meetingId: '90000000001'}]});
  await Promise.resolve(); await Promise.resolve(); expect(out.text()).not.toContain('90000000001');
});


it('prefix frames bind only matching actual-title/ID rows and project away raw metadata on both sides', async () => {
  const host = hostFixture(); host.discover = vi.fn(async () => ({meetings: [{title: 'REQUESTED Test - One', state: 'matched' as const, meetingId: '000123', secret: 'PRIVATE-TOKEN'}], email: 'PRIVATE-EMAIL'}));
  const ssh = fakeSsh(host), input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'discover', {titlePrefix: '  ReQuEsTeD TeSt  '}); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(host.discover).toHaveBeenCalledExactlyOnceWith({titlePrefix: 'ReQuEsTeD TeSt'});
  expect(out.frames()[0].result).toEqual({meetings: [{title: 'REQUESTED Test - One', state: 'matched', meetingId: '000123'}]});
  expect(out.text()).not.toContain('PRIVATE'); expect(host.read).not.toHaveBeenCalled(); expect(host.startDelivery).not.toHaveBeenCalled();
  send(input, 2, 'stop'); await done;
});

it.each([{titlePrefix: ''}, {titlePrefix: '   '}, {titlePrefix: 4}, {titles: ['Requested'], titlePrefix: 'Requested'}])('invalid prefix union %j refuses before host listing', async selection => {
  const host = hostFixture(), input = new PassThrough(), out = output(), done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'discover', selection); await done; expect(host.discover).not.toHaveBeenCalled(); expect(host.stop).toHaveBeenCalledOnce();
});

it('prefix response cannot broaden the explicit selection or smuggle a missing-state identifier', async () => {
  for (const meeting of [{title: 'PRIVATE-unrequested', state: 'matched' as const, meetingId: '0001'}, {title: 'Requested test', state: 'missing' as const, meetingId: 'PRIVATE-ID'}]) {
    const host = hostFixture(); host.discover = vi.fn(async () => ({meetings: [meeting]}));
    const ssh = fakeSsh(host), input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
    send(input, 1, 'discover', {titlePrefix: 'Requested'}); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
    expect(out.frames()[0]).toEqual({version: 1, id: 1, kind: 'error', error: 'unavailable'}); expect(out.text()).not.toContain('PRIVATE');
    send(input, 2, 'stop'); await done;
  }
});

it.each(['stop', 'eof'])('prefix discovery shares cancellation and required stop acknowledgement on %s', async mode => {
  const host = hostFixture(), gate = deferred<Awaited<ReturnType<OperatorPilotHost['discover']>>>(); host.discover = vi.fn(() => gate.promise);
  const ssh = fakeSsh(host), input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'discover', {titlePrefix: 'Requested'}); await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce());
  if (mode === 'stop') send(input, 2, 'stop'); else input.end(); await done;
  gate.resolve({meetings: [{title: 'Requested test', state: 'matched', meetingId: '0001'}]}); await Promise.resolve(); await Promise.resolve();
  expect(out.frames()).toEqual([{version: 1, id: 2, kind: 'result', result: {stopped: true}}]);
});


it('prefix reply requires distinct actual-title/ID pairs while preserving neighboring valid pairs', async () => {
  for (const duplicate of [true, false]) {
    const host = hostFixture(), first = {title: 'Requested Test', state: 'matched' as const, meetingId: '0001'};
    const meetings = duplicate ? [first, {...first}] : [first, {...first, meetingId: '0002'}, {...first, title: 'requested test'}];
    host.discover = vi.fn(async () => ({meetings}));
    const ssh = fakeSsh(host), input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
    send(input, 1, 'discover', {titlePrefix: 'Requested'}); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
    if (duplicate) expect(out.frames()[0]).toEqual({version: 1, id: 1, kind: 'error', error: 'unavailable'});
    else expect(out.frames()[0].result).toEqual({meetings});
    send(input, 2, 'stop'); await done;
  }
});

it('local prefix guard refuses duplicate pairs received directly over SSH before any metadata output', async () => {
  const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
  const requests: {id: number; op: string}[] = [];
  child.stdin.on('data', bytes => requests.push(...bytes.toString().trim().split('\n').map((line: string) => JSON.parse(line))));
  const input = new PassThrough(), out = output(), done = runner.runLocal(target, {input, output: out.stream, spawn: () => child});
  const rejected = expect(done).rejects.toThrow(/^Pilot operation refused$/);
  send(input, 1, 'discover', {titlePrefix: 'Requested'});
  const row = {title: 'Requested Test', state: 'matched', meetingId: '0001'};
  child.stdout.write(JSON.stringify({version: 1, id: 1, kind: 'result', result: {meetings: [row, row]}}) + '\n');
  const stop = requests.find(request => request.op === 'stop'); expect(stop).toBeDefined();
  child.stdout.write(JSON.stringify({version: 1, id: stop!.id, kind: 'result', result: {stopped: true}}) + '\n');
  child.emit('exit', 0); child.stdout.end(); child.stderr.end(); child.emit('close', 0); await rejected;
  expect(out.text()).not.toContain('Requested'); expect(out.text()).not.toContain('0001');
});


it.each(['unavailable', 'setup-required', 'stale', 'repair-required'] as const)('local READ error then status projects only %s and still acknowledges stop', async category => {
  const host = hostFixture(), status = host.status;
  let failed = false;
  host.read = vi.fn(async () => { failed = true; throw new Error('PRIVATE-READ', {cause: 'PRIVATE-TOKEN'}); });
  host.status = async () => ({...await status(), ...(failed ? {lastReadFailure: {stage: 'registry' as const, category}} : {})});
  const ssh = fakeSsh(host), input = new PassThrough(), out = output();
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(Object.hasOwn(out.frames()[0].result, 'lastReadFailure')).toBe(false);
  send(input, 2, 'read'); await vi.waitFor(() => expect(out.frames()).toHaveLength(2));
  expect(out.frames()[1].error).toBe('unavailable');
  send(input, 3, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(3));
  expect(out.frames()[2].result.lastReadFailure).toEqual({stage: 'registry', category});
  send(input, 4, 'stop'); await done;
  expect(out.frames()[3].result).toEqual({stopped: true}); expect(host.stop).toHaveBeenCalledOnce();
  expect(out.text()).not.toContain('PRIVATE'); expect(host.startDelivery).not.toHaveBeenCalled();
});

it.each([
  {stage: 'PRIVATE-STAGE', category: 'unavailable'},
  {stage: 'registry', category: 'PRIVATE-CATEGORY'},
  {stage: 'registry', category: 'unavailable', cause: 'PRIVATE-CAUSE'},
  {stage: 'registry'}, null, [],
])('remote refuses malformed READ diagnostic without exposing it: %j', async diagnostic => {
  const host = hostFixture(), status = host.status;
  // Deliberately malformed runtime input at the status projection boundary.
  // @ts-expect-error the untrusted diagnostic intentionally violates the closed DTO.
  host.status = async () => ({...await status(), lastReadFailure: diagnostic});
  const input = new PassThrough(), out = output();
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].error).toBe('unavailable'); expect(out.text()).not.toContain('PRIVATE');
  send(input, 2, 'stop'); await done; expect(host.stop).toHaveBeenCalledOnce();
});


it('local READ failure then status carries only the closed inner registry event and stop remains available', async () => {
  const host = hostFixture(), status = host.status;let failed = false;
  host.read = vi.fn(async () => {failed = true;throw new Error('PRIVATE-READ');});
  host.status = async () => ({...await status(), ...(failed ? {lastReadFailure: {stage: 'registry' as const, category: 'unavailable' as const, registry: {site: 'audience-read' as const, kind: 'registry-unavailable' as const}}} : {})});
  const ssh = fakeSsh(host), input = new PassThrough(), out = output();
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));expect(out.frames()[0].result).not.toHaveProperty('lastReadFailure');
  send(input, 2, 'read');await vi.waitFor(() => expect(out.frames()).toHaveLength(2));expect(out.frames()[1].error).toBe('unavailable');
  send(input, 3, 'status');await vi.waitFor(() => expect(out.frames()).toHaveLength(3));expect(out.frames()[2].result.lastReadFailure.registry).toEqual({site: 'audience-read', kind: 'registry-unavailable'});
  send(input, 4, 'stop');await done;expect(out.frames()[3].result).toEqual({stopped: true});expect(out.text()).not.toContain('PRIVATE');
});

it.each([
  {site: 'PRIVATE-SITE', kind: 'unexpected'}, {site: 'provider-list', kind: 'PRIVATE-KIND'},
  {site: 'provider-list', kind: 'zoom-api', code: 'PRIVATE-CODE'},
  {site: 'provider-list', kind: 'unexpected', code: 'http-403'},
  {site: 'provider-list', kind: 'zoom-api', code: 'http-403', message: 'PRIVATE-MESSAGE'},
  null,
])('CLI rejects malformed nested registry diagnostic %j without private output', async registry => {
  const host = hostFixture(), status = host.status;
  // @ts-expect-error intentionally malformed runtime boundary input.
  host.status = async () => ({...await status(), lastReadFailure: {stage: 'registry', category: 'unavailable', registry}});
  const input = new PassThrough(), out = output(), done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status');await vi.waitFor(() => expect(out.frames()).toHaveLength(1));expect(out.frames()[0].error).toBe('unavailable');expect(out.text()).not.toContain('PRIVATE');
  send(input, 2, 'stop');await done;expect(host.stop).toHaveBeenCalledOnce();
});


it('prepare-only frame never starts delivery and finite history status follows before send', async () => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'prepare', {applyApprovedCohort: true});
  await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].result).toEqual({state: 'prepared', changed: 1, running: false});
  expect(host.startDelivery).not.toHaveBeenCalled();
  host.status = () => ({stage: 'send', prepared: true, running: false, stopped: false, failures: 0, delivery: {expected: 4, accepted: 0, uncertain: 0, failed: 0, attempting: 0, blocked: false}});
  send(input, 2, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(2));
  expect(out.frames()[1].result.delivery.expected).toBe(4);
  send(input, 3, 'stop'); await done;
});


it.each([0, 1])('CLI permits four accepted but rejects an overlapping attempting count=%s', async attempting => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  host.status = () => ({stage: 'send', prepared: true, running: false, stopped: false, failures: 0, delivery: {expected: 4, accepted: 4, uncertain: 0, failed: 0, attempting, blocked: false}});
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].kind).toBe(attempting ? 'error' : 'result');
  if (attempting) expect(out.frames()[0].error).toBe('unavailable');
  send(input, 2, 'stop'); await done;
});


it.each(['valid', 'extra', 'date', 'zone', 'state', 'duplicate'])('closed READ monitor status %s survives only validated public metadata', async kind => {
  const host = hostFixture();
  const monitoring = {deadline: '2026-12-02T00:00:00.000Z', state: 'running' as const, approval: 'schedule-changed' as const, sessions: ['1', '2'].map(meetingId => ({meetingId, startUtc: '2026-12-02T01:00:00.000Z', endUtc: '2026-12-02T02:00:00.000Z', timeZone: 'Asia/Makassar', lastSyncedAt: '2026-12-01T00:00:00.000Z', nextAuditAt: '2026-12-01T00:01:00.000Z', syncState: 'synced'}))};
  if (kind === 'extra') Object.assign(monitoring.sessions[0]!, {token: 'PRIVATE'});
  if (kind === 'date') monitoring.sessions[0]!.startUtc = 'PRIVATE';
  if (kind === 'zone') monitoring.sessions[0]!.timeZone = 'PRIVATE';
  if (kind === 'state') Object.assign(monitoring, {state: 'PRIVATE'});
  if (kind === 'duplicate') monitoring.sessions[1]!.meetingId = '1';
  host.status = () => ({stage: 'read', prepared: false, running: true, stopped: false, failures: 0, monitoring});
  const input = new PassThrough(), out = output(), done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  if (kind === 'valid') expect(out.frames()[0].result.monitoring).toEqual(monitoring);
  else expect(out.frames()[0].error).toBe('unavailable');
  expect(out.text()).not.toContain('PRIVATE'); send(input, 2, 'stop'); await done; expect(host.stop).toHaveBeenCalledOnce();
});


it.each(['nextAuditAt', 'meetingId', 'timeZone', 'deadline', 'state', 'approval', 'sessions'])('READ monitor captures temporal %s getter exactly once', async field => {
  const host = hostFixture(), time = '2026-12-01T01:00:00.000Z';
  const row = {meetingId: '1', startUtc: time, endUtc: time, timeZone: 'UTC', lastSyncedAt: time, nextAuditAt: time, syncState: 'synced'};
  const monitoring = {deadline: time, state: 'running' as const, approval: 'matches' as const, sessions: [row, {...row, meetingId: '2'}]};
  const expected = structuredClone(monitoring);
  const target = ['deadline', 'state', 'approval', 'sessions'].includes(field) ? monitoring : row;
  const original: unknown = Reflect.get(target, field); let reads = 0;
  Object.defineProperty(target, field, {enumerable: true, get: () => ++reads === 1 ? original : 'PRIVATE-UNVALIDATED'});
  host.status = () => ({stage: 'read', prepared: false, running: true, stopped: false, failures: 0, monitoring});
  const input = new PassThrough(), out = output(), done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].result.monitoring).toEqual(expected); expect(reads).toBe(1); expect(out.text()).not.toContain('PRIVATE');
  send(input, 2, 'stop'); await done; expect(host.stop).toHaveBeenCalledOnce();
});


it('provider capability command traverses local/remote framing with only its finite result', async () => {
  const host = hostFixture(), ssh = fakeSsh(host), input = new PassThrough(), out = output();
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'provider-test'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].result).toEqual({state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: false});
  expect(host.providerTest).toHaveBeenCalledOnce(); expect(host.startDelivery).not.toHaveBeenCalled();
  send(input, 2, 'stop'); await done;
});

it('provider capability output rejects raw fields rather than exposing private evidence', async () => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  host.providerTest = vi.fn<OperatorPilotHost['providerTest']>(async () => ({state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: false, secret: 'PRIVATE-RAW'}));
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'provider-test'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].error).toBe('unavailable'); expect(out.text()).not.toContain('PRIVATE-RAW');
  send(input, 2, 'stop'); await done;
});


it.each([
  {state: 'confirmed', registered: 1, rooms: 2, unchanged: true, readOnly: true},
  {state: 'uncertain', registered: 0, rooms: 0, unchanged: true, readOnly: false},
  {state: 'refused', registered: 1, rooms: 0, unchanged: true, readOnly: false},
] as const)('provider capability rejects contradictory result $state', async result => {
  const host = hostFixture(), input = new PassThrough(), out = output(); host.providerTest = vi.fn(async () => result);
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'provider-test'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].error).toBe('unavailable'); send(input, 2, 'stop'); await done;
});


it('provider preflight traverses emitted-compatible closed local/remote framing without the write command', async () => {
  const host = hostFixture(), ssh = fakeSsh(host), input = new PassThrough(), out = output();
  host.providerPreflight = vi.fn<OperatorPilotHost['providerPreflight']>(async () => ({state: 'refused', phase: 'breakout-shape', category: 'missing-rooms'}));
  const done = runner.runLocal(target, {input, output: out.stream, spawn: ssh.spawn});
  send(input, 1, 'provider-preflight'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].result).toEqual({state: 'refused', phase: 'breakout-shape', category: 'missing-rooms'});
  expect(host.providerTest).not.toHaveBeenCalled(); expect(host.startDelivery).not.toHaveBeenCalled();
  send(input, 2, 'stop'); await done;
});

it.each(['ready', 'refused', 'extra', 'inconsistent'] as const)('provider preflight projects only the owned closed %s DTO', async mode => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  let reads = 0;
  host.providerPreflight = vi.fn<OperatorPilotHost['providerPreflight']>(async () => {
    if (mode === 'extra') return {state: 'ready', phase: 'complete', category: 'ready', privateValue: 'PRIVATE-RAW'};
    if (mode === 'inconsistent') return {state: 'ready', phase: 'breakout-shape', category: 'missing-rooms'};
    return {state: mode, phase: mode === 'ready' ? 'complete' : 'breakout-shape', get category() { reads++; return reads === 1 ? mode === 'ready' ? 'ready' : 'missing-rooms' : 'invalid-grant'; }};
  });
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'provider-preflight'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.text()).not.toContain('PRIVATE');
  if (mode === 'extra' || mode === 'inconsistent') expect(out.frames()[0].error).toBe('unavailable');
  else { expect(out.frames()[0].kind).toBe('result'); expect(reads).toBe(1); }
  expect(host.providerTest).not.toHaveBeenCalled(); send(input, 2, 'stop'); await done;
});

it('provider preflight rejects a payload before invoking any host operation', async () => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'provider-preflight', {titles: ['PRIVATE-INPUT']}); await done;
  expect(host.providerPreflight).not.toHaveBeenCalled(); expect(host.providerTest).not.toHaveBeenCalled(); expect(out.text()).not.toContain('PRIVATE');
});


it.each([{phase: 'grant', valid: true}, {phase: ['grant'], valid: false}])('provider preflight requires a scalar phase at the local wire boundary ($valid)', async ({phase, valid}) => {
  const input = new PassThrough(), out = output();
  const child: FakeChild = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
  child.stdin.on('data', bytes => {
    const request = JSON.parse(bytes.toString());
    if (request.op === 'provider-preflight') child.stdout.write(JSON.stringify({version: 1, id: request.id, kind: 'result', result: {state: 'refused', phase, category: 'invalid-grant'}}) + '\n');
    else if (request.op === 'stop') {
      child.stdout.write(JSON.stringify({version: 1, id: request.id, kind: 'result', result: {stopped: true}}) + '\n');
      child.emit('exit', 0); child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', 0));
    }
  });
  const done = runner.runLocal(target, {input, output: out.stream, spawn: () => child}).then(() => true, () => false);
  send(input, 1, 'provider-preflight');
  if (valid) { await vi.waitFor(() => expect(out.frames()).toHaveLength(1)); expect(out.frames()[0].result.phase).toBe('grant'); send(input, 2, 'stop'); }
  expect(await done).toBe(valid);
  expect(out.frames().some(frame => Array.isArray(frame.result?.phase))).toBe(false);
});


it.each([{expected: 5, accepted: 5, attempting: 0, valid: true}, {expected: 5, accepted: 5, attempting: 1, valid: false}, {expected: 6, accepted: 0, attempting: 0, valid: false}, {expected: 3, accepted: 0, attempting: 0, valid: false}])('CLI validates closed five-target partition %j', async value => {
  const host = hostFixture(), input = new PassThrough(), out = output();
  host.status = () => ({stage: 'send', prepared: true, running: false, stopped: false, failures: 0, delivery: {expected: value.expected, accepted: value.accepted, uncertain: 0, failed: 0, attempting: value.attempting, blocked: false}});
  const done = runner.serveHost(host, {input, output: out.stream, maxFrameBytes: 8192});
  send(input, 1, 'status'); await vi.waitFor(() => expect(out.frames()).toHaveLength(1));
  expect(out.frames()[0].kind).toBe(value.valid ? 'result' : 'error');
  send(input, 2, 'stop'); await done;
});
