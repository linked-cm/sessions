import {expect,expectTypeOf,it} from 'vitest';
import {readFileSync,existsSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve,relative} from 'node:path';
import {auditTree,auditText,ownClosure,moduleEdges} from '../scripts/execution-closure.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base=resolve(root,'src');
it('S-owned source has no retired execution modules or imports; root/client remain private-free',()=>{
 expect(auditTree(base).errors).toEqual([]);
 for(const directory of ['tests','scripts'])for(const file of readdirSync(resolve(root,directory),{recursive:true}).map(String).filter(file=>/\.(?:ts|mjs)$/.test(file))){
  const path=resolve(root,directory,file);expect(auditText(readFileSync(path,'utf8'),path,base),path).toEqual([]);
 }
 for(const entry of ['index.ts','client/index.ts'])expect(ownClosure(resolve(base,entry)).filter((p:string)=>relative(base,p).startsWith('backend/'))).toEqual([]);
 for(const file of ['scripts/zoom-graph-proof.mjs','tests/registration.graph-proof.mjs','tests/reminders.graph-proof.mjs','tests/management.graph-proof.mjs','tests/host-branch.graph-proof.mjs','scripts/refresh-proof.mjs','tests/fixtures/refresh-browser.mjs','tests/fixtures/refresh-shape.mjs','tests/fixtures/refresh-writer.mjs'])expect(existsSync(resolve(root,file))).toBe(false);
});
it('AST provenance rejects aliased and star legacy imports but preserves nearby Main aliases and literal model history',()=>{
 const source=resolve(base,'probe.ts');
 for(const text of [
  "import {LinkedGraphJobStore as Innocent} from '@linked.cm/notifications/runtime'; new Innocent();",
  "export {NotificationWorker as Worker} from '@linked.cm/notifications/runtime';",
  "export * from '@linked.cm/notifications/runtime';",
  "import * as runtime from '@linked.cm/notifications/runtime';",
  "type T=import('@linked.cm/notifications/runtime').GraphJobStore;",
  "const run=import('@linked.cm/notifications/runtime');",
  "export {ZoomOAuth as Main} from './backend/providers/zoom/ZoomOAuth.js';",
 ]){const before=text;expect(auditText(text,source,base).length).toBeGreaterThan(0);expect(text).toBe(before);}
 for(const text of [
  "import {MainRegistrationService as RegistrationService} from './backend/main/registration.js';",
  "import {SimpleNotificationWorker as NotificationWorker} from '@linked.cm/notifications/runtime';",
  "export {RegistrationGuard,SessionInitializationMarker} from './shapes/models.js';",
  "const history='LinkedGraphJobStore'; const obj={NotificationWorker:1};",
 ])expect(auditText(text,source,base)).toEqual([]);
 const dynamic="import(target)";expect(()=>moduleEdges(dynamic)).toThrow('Unprovable');expect(dynamic).toBe('import(target)');
});
it('public barrels export actual S4/S5 leaves and omit obsolete constructors',async()=>{
 const main=await import('../src/mainBackend.js'),client=await import('../src/client/index.js'),reminders=await import('../src/reminders.js'),registration=await import('../src/registration.js'),management=await import('../src/management.js');
 expect(main.SessionEvents).toBe((await import('../src/backend/live/SessionEvents.js')).SessionEvents);
 expect(client.createSessionEventClient).toBe((await import('../src/client/sessionEvents.js')).createSessionEventClient);
 expect(reminders.SessionReminderWorkSource).toBe((await import('../src/backend/reminders/SessionReminderWorkSource.js')).SessionReminderWorkSource);
 expect(reminders.GraphSessionReminderReader).toBe((await import('../src/backend/reminders/GraphSessionReminderReader.js')).GraphSessionReminderReader);
 for(const name of ['createSessionRefreshAdapter','DEFAULT_SESSION_REFRESH_INTERVAL_MS'])expect(client).not.toHaveProperty(name);
 expect(reminders).not.toHaveProperty('SessionReminderTasks');expect(reminders).not.toHaveProperty('SessionReminderRules');
 expect(registration.MainRegistrationService).toBe(main.MainRegistrationService);expect(registration).not.toHaveProperty('RegistrationService');
 expect(management.MainSessionOrganizerService).toBe(main.MainSessionOrganizerService);expect(management).not.toHaveProperty('createCopyOnWriteSessionBinding');
 const manifest=JSON.parse(readFileSync(resolve(root,'package.json'),'utf8'));
 expect(Object.keys(manifest.exports)).not.toContain('./legacy');expect(manifest.scripts).not.toHaveProperty('test:refresh-proof');
 for(const name of ['test:main-host-proof','test:session-events-proof','test:reminder-restart-proof'])expect(manifest.scripts[name]).toContain('is-proof.mjs');
});


it('Main registration business record retains every pre-migration field with no lease guard',()=>{
 type Record=import('../src/backend/main/registrationTypes.js').WorkflowRegistrationRecord;
 expectTypeOf<Record>().toEqualTypeOf<{
  id:string;sessionId:string;occurrenceId:string;accountId:string;personId:string;
  identityRoute:string;privateIdentityReference:string;providerRegistrantId:string;privateJoinReference:string;
  state:string;revision:string;coverageScope:import('../src/contracts/provider.js').EditScope;coveredOccurrenceIds:string[];
  operationId:string;operationState:string;encryptedOperation:string;replacedRegistrationId:string;
 }>();
 expectTypeOf<Record>().toEqualTypeOf<import('../src/backend/registration/types.js').RegistrationRecord>();
});

it('closure rejects the retired polling API in source or declarations with lifecycle helpers preserved',()=>{
 for(const extension of ['ts','js','d.ts']){
  const file=resolve(base,'client/sessionRefresh.'+extension);
  expect(auditText('export declare function createSessionRefreshAdapter(): unknown;',file,base).length).toBeGreaterThan(0);
  expect(auditText('export declare const DEFAULT_SESSION_REFRESH_INTERVAL_MS: number;',file,base).length).toBeGreaterThan(0);
  expect(auditText('export interface SessionRefreshOptions {intervalMs:number}',file,base).length).toBeGreaterThan(0);
  expect(auditText('export declare function browserSessionRefreshEnvironment(): unknown;',file,base)).toEqual([]);
 }
 expect(auditText("export {createSessionRefreshAdapter as refresh} from './sessionRefresh.js';",resolve(base,'client/index.ts'),base).length).toBeGreaterThan(0);
 expect(auditText("export {browserSessionRefreshEnvironment} from './sessionRefresh.js';",resolve(base,'client/index.ts'),base)).toEqual([]);
});
