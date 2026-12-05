/** Run only inside the newly owned consumer; no providers, browser, server or workers. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { auditTree } from "./execution-closure.mjs";
const root = fs.realpathSync(process.argv[2]),
  require = createRequire(root + "/package.json"),
  esbuild = require("esbuild"),
  started = performance.now();
assert.equal(fs.lstatSync(root + "/node_modules").isSymbolicLink(), false);
function run(args) {
  const child = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return child.stdout.trim();
}
const installed = root + "/node_modules/@linked.cm/sessions",
  manifest = JSON.parse(fs.readFileSync(installed + "/package.json", "utf8"));
const entries = Object.entries(manifest.exports),
  built = [],
  own = [],
  development = [];
for (const [name, conditions] of entries) {
  for (const kind of ["types", "import", "development"]) {
    const relative = conditions[kind];
    assert.equal(typeof relative, "string");
    assert.ok(relative.startsWith("./") && !relative.split("/").includes(".."));
    assert.ok(fs.statSync(path.resolve(installed, relative)).isFile());
  }
  built.push(name === "." ? manifest.name : manifest.name + name.slice(1));
  own.push(
    pathToFileURL(path.resolve(root + "/build", conditions.import)).href,
  );
  const outfile =
    root +
    "/evidence/development-" +
    (name === "." ? "root" : name.replaceAll("/", "_").replaceAll(".", "")) +
    ".mjs";
  await esbuild.build({
    entryPoints: [path.resolve(installed, conditions.development)],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  development.push(pathToFileURL(outfile).href);
}
run([
  require.resolve("typescript/bin/tsc"),
  "--noEmit",
  "--module",
  "ESNext",
  "--moduleResolution",
  "Bundler",
  "--target",
  "ES2022",
  "--strict",
  "--skipLibCheck",
  root + "/consumer.ts",
]);
const guard = `import assert from 'node:assert/strict';import {syncBuiltinESMExports} from 'node:module';import http from 'node:http';import https from 'node:https';import net from 'node:net';
const effects=[],environment=[];const denied=name=>()=>{effects.push(name);throw Error('unexpected '+name);};
const saved=process.env;process.env=new Proxy({}, {get(_target,key){environment.push(String(key));return undefined;}});
globalThis.fetch=denied('fetch');globalThis.setTimeout=denied('timer');globalThis.setInterval=denied('interval');http.request=denied('http');https.request=denied('https');net.connect=denied('socket');net.createConnection=denied('socket');syncBuiltinESMExports();
const modules={};for(const entry of JSON.parse(process.argv[2]))modules[entry]=await import(entry);
assert.deepEqual(effects,[]);assert.equal(environment.some(key=>/SECRET|TOKEN|CREDENTIAL|PASSWORD|ZOOM|FUSEKI/.test(key)),false);
const main=process.argv[3]?modules[process.argv[3]]:undefined;if(main){
 const context={organizationId:'unit-org',applicationId:'unit-app',environmentId:'unit-env',branchId:'main',actorId:'unit-actor'},runtime={...context,datasetConnectionId:'unit-dataset',automationActorId:'unit-actor'};
 const options={runtime,runtimeInstanceId:'unit-instance',isCurrent:denied('authority'),binding:{dataset:{dataRoot:()=> 'https://unit.example/data',readQuery:denied('read'),updateQuery:denied('write'),createQuery:denied('create'),deleteQuery:denied('delete'),graphQuery:denied('graph')},scope:context,dataRoot:'https://unit.example/data',graphRouting:'host',mainBranchId:'physical-main',executionBranchId:'physical-main',automationActorId:'unit-actor',authorize:denied('auth'),verifyPrivateAccess:denied('private')},
 configuration:{publicBaseUrl:'https://unit.example',registeredCallbacks:{oauthRedirect:['https://unit.example/callback'],webhook:['https://unit.example/sessions/zoom/webhook'],deauthorization:['https://unit.example/sessions/zoom/deauthorization']},zoom:{clientId:'synthetic',scopes:['read'],oauthRedirectUrl:'https://unit.example/callback',webhookUrl:'https://unit.example/sessions/zoom/webhook',deauthorizationUrl:'https://unit.example/sessions/zoom/deauthorization',credentialRefs:{clientSecret:'CLIENT',webhookSecret:'HOOK',credentialEncryptionKey:'KEY'}}},availableSecretNames:new Set(['CLIENT','HOOK','KEY']),
 verifier:{authenticate:denied('verify'),webhook:denied('webhook')},clock:{now:Date.now,setTimer:denied('clock'),clearTimer:()=>{}},limits:{requestMs:1000,streamMs:2000,authorizationIntervalMs:100,maxBodyBytes:1000},keyring:{activeKeyId:'unit',readKey:denied('key')},oauth:{stateLifetimeMs:1000,resolveClientSecret:denied('secret'),fetcher:denied('provider')},authorizeOrganizer:denied('organizer'),authorizeProvider:denied('provider-auth'),registration:{accounts:{current:denied('account')},generatedAddresses:{ensure:denied('mapping')},audience:{authorize:denied('audience')},previewMs:1000},authorizeNotification:denied('notification-auth'),channels:{repository:{authorizePerson:denied('person'),privateValue:denied('destination')},templates:[],adapters:[]},automation:{auditLoopMs:1000,pollMs:1000,onError:()=>{}}};
 const a=main.createSessionRuntime(options),b=main.createSessionRuntime(options);assert.equal(a.status,'ready');assert.equal(b.status,'ready');assert.equal(a.components.worker.running,false);assert.equal(a.components.services.tasks.started,false);assert.deepEqual(effects,[]);
}
assert.throws(()=>globalThis.fetch(),/unexpected fetch/);assert.deepEqual(effects,['fetch']);process.env=saved;
console.log(JSON.stringify({entries:Object.keys(modules).length,environment:[...new Set(environment)],effectsBeforePositiveControl:0,constructed:!!main}));`;
fs.writeFileSync(root + "/evidence/import-guard.mjs", guard);
const imports = {};
for (const [label, targets] of Object.entries({
  packed: built,
  own,
  development,
}))
  imports[label] = JSON.parse(
    run([
      "--unhandled-rejections=strict",
      root + "/evidence/import-guard.mjs",
      JSON.stringify(targets),
      targets[entries.findIndex(([name]) => name === "./backend/main")],
    ]),
  );
const browser = [];
for (const suffix of ["", "/client"]) {
  const result = await esbuild.build({
    stdin: {
      contents: `export * from '@linked.cm/sessions${suffix}';`,
      resolveDir: root,
    },
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    format: "esm",
    logLevel: "silent",
  });
  assert.ok(
    !Object.keys(result.metafile.inputs).some((file) =>
      /\/sessions\/(src|lib\/esm)\/backend\//.test(file),
    ),
  );
  browser.push({
    entry: suffix || ".",
    bytes: result.outputFiles[0].contents.length,
    inputs: Object.keys(result.metafile.inputs).length,
  });
}
// The existing Calendar archive contains CSS imports: bundle its actual root with the
// normal CSS loader, retaining shared Core/React externals, then execute its real API.
const calendarBundle = root + "/evidence/calendar-root.mjs";
const calendarBuild = await esbuild.build({
  entryPoints: [root + "/node_modules/@linked.cm/calendar/lib/esm/index.js"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: calendarBundle,
  metafile: true,
  loader: { ".css": "local-css" },
  external: [
    "@_linked/core",
    "@_linked/core/*",
    "@_linked/react",
    "@_linked/react/*",
    "react",
    "react/*",
    "react-dom",
    "react-dom/*",
  ],
  banner: {
    js: "import {createRequire as calendarRequire} from 'node:module';const require=calendarRequire(import.meta.url);",
  },
  logLevel: "silent",
});
const calendarImports = JSON.parse(
  run([
    "--unhandled-rejections=strict",
    root + "/evidence/import-guard.mjs",
    JSON.stringify([pathToFileURL(calendarBundle).href]),
  ]),
);
const calendarProbe = `import assert from 'node:assert/strict';import {expandRule,expandEvents,rangeForCalendarView,Calendar} from './calendar-root.mjs';
assert.equal(typeof Calendar,'function');const base={id:'unit',title:'Unit recurrence',start:new Date('2026-11-06T09:00:00Z'),end:new Date('2026-11-06T10:00:00Z')},window={start:new Date('2026-11-06T00:00:00Z'),end:new Date('2026-11-10T00:00:00Z')};
const before=JSON.stringify(base),rows=expandRule(base,'FREQ=DAILY;COUNT=3',window);assert.equal(rows.length,3);assert.deepEqual(rows.map(row=>row.start.toISOString()),['2026-11-06T09:00:00.000Z','2026-11-07T09:00:00.000Z','2026-11-08T09:00:00.000Z']);assert.ok(rows.every(row=>row.recurringInstance));assert.deepEqual(expandRule(base,undefined,window),[base]);assert.deepEqual(expandEvents([{event:base,rule:'FREQ=DAILY;COUNT=3'}],window),rows);
assert.throws(()=>expandRule({...base,end:new Date('2026-11-06T08:00:00Z')},'FREQ=DAILY;COUNT=3',window),RangeError);assert.throws(()=>expandRule(base,'FREQ=DAILY;COUNT=3',{start:window.end,end:window.start}),RangeError);assert.equal(JSON.stringify(base),before);const range=rangeForCalendarView('day',base.start);assert.ok(range.start<=base.start&&range.end>base.start);console.log(JSON.stringify({recurrences:rows.length,invalidIntervalsRejected:2,inputUnchanged:true}));`;
fs.writeFileSync(root + "/evidence/calendar-probe.mjs", calendarProbe);
const calendar = {
  imports: calendarImports,
  behavior: JSON.parse(
    run([
      "--unhandled-rejections=strict",
      root + "/evidence/calendar-probe.mjs",
    ]),
  ),
  bundleInputs: Object.keys(calendarBuild.metafile.inputs).length,
  provenance:
    "existing archive; source/build equality not proved; CSS-aware unit bundle, not browser qualification",
};

const sourceAudit = auditTree(installed + "/src"),
  emittedAudit = auditTree(installed + "/lib/esm");
assert.deepEqual(sourceAudit.errors, []);
assert.deepEqual(emittedAudit.errors, []);
const resolved = {};
for (const name of [
  "sessions",
  "notifications",
  "sessions-ont",
  "notifications-ont",
  "calendar",
]) {
  const parent = pathToFileURL(
    root + "/node_modules/@linked.cm/" + name + "/package.json",
  ).href;
  resolved[name] = {};
  for (const dependency of [
    "@_linked/core",
    "@_linked/react",
    "react",
    "react-dom",
  ]) {
    const url = run([
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "-e",
      `process.stdout.write(import.meta.resolve(${JSON.stringify(dependency)},${JSON.stringify(parent)}))`,
    ]);
    resolved[name][dependency] = url;
    assert.ok(url.startsWith(pathToFileURL(root + "/node_modules/").href));
  }
}
for (const dependency of [
  "@_linked/core",
  "@_linked/react",
  "react",
  "react-dom",
])
  assert.equal(
    new Set(Object.values(resolved).map((value) => value[dependency])).size,
    1,
  );
const physical = {},
  installedInventory = {};
function inventory(modules) {
  if (!fs.existsSync(modules)) return;
  for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const location = path.join(modules, entry.name);
    assert.equal(entry.isSymbolicLink(), false, location);
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("@")) {
      for (const child of fs.readdirSync(location))
        check(path.join(location, child));
    } else check(location);
  }
}
function check(directory) {
  assert.equal(fs.lstatSync(directory).isSymbolicLink(), false, directory);
  if (!fs.existsSync(directory + "/package.json")) return;
  const metadata = JSON.parse(
    fs.readFileSync(directory + "/package.json", "utf8"),
  );
  installedInventory[path.relative(root, directory)] = {
    name: metadata.name,
    version: metadata.version,
    realPath: fs.realpathSync(directory),
  };
  if (
    ["@_linked/core", "@_linked/react", "react", "react-dom"].includes(
      metadata.name,
    )
  )
    (physical[metadata.name] ??= []).push(fs.realpathSync(directory));
  inventory(directory + "/node_modules");
}
inventory(root + "/node_modules");
for (const name of ["@_linked/core", "@_linked/react", "react", "react-dom"])
  assert.equal(physical[name]?.length, 1);
// Observe transitional exports without calling deprecated execution APIs.
const notificationExports = JSON.parse(
  run([
    "--input-type=module",
    "-e",
    `import * as runtime from '@linked.cm/notifications/runtime';process.stdout.write(JSON.stringify(Object.keys(runtime)));`,
  ]),
);
const transitional = notificationExports.filter((name) =>
  [
    "LinkedGraphJobStore",
    "NotificationWorker",
    "LinkedNotificationRuntime",
  ].includes(name),
);
const result = {
  seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
  exports: entries.map(([name, conditions]) => ({ name, ...conditions })),
  imports,
  browser,
  calendar,
  sourceAudit,
  emittedAudit,
  resolved,
  physical,
  installedInventory,
  transitionalNotificationLegacy: transitional,
  qualification:
    "owned current archive/source unit surface only; no live authentication, graph, provider, process or browser proof",
};
fs.writeFileSync(
  root + "/evidence/verification.json",
  JSON.stringify(result, null, 2) + "\n",
);
console.log(
  JSON.stringify(
    {
      seconds: result.seconds,
      entries: entries.length,
      imports,
      browser,
      calendar,
      transitionalNotificationLegacy: transitional,
    },
    null,
    2,
  ),
);
