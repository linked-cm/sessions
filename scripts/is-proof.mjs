import {createRun,cleanupDocker,startApp,ports} from '../tests/fixtures/is-host/supervisor.mjs';
import {startStorage,storageChecks} from '../tests/fixtures/is-host/storage.mjs';
const mode=process.argv[2];
const run=await createRun(mode);
let issuer,app;
try{
 await run.release();
 const storage=await startStorage(run);
 await run.check('current-image-query-ready',async()=>{const r=await storage.query(storage.private,'ASK {}');if(!r.ok)throw Error('Private query failed');});
 if(mode==='storage')await storageChecks(run,storage);
 if(mode!=='storage'){
  const {startIssuer}=await import('../tests/fixtures/is-host/issuer.mjs');issuer=await startIssuer(ports.issuer);
  let browserRoot;if(mode==='session-events'){const {buildBrowser}=await import('../tests/fixtures/is-host/browser.mjs');browserRoot=await buildBrowser(run);}
  app=await startApp(run,storage,issuer,{browserRoot});
  const {mainHostProof}=await import('../tests/integration/main-host.proof.mjs');await mainHostProof(run,app);
  if(mode==='session-events'){const {browserProof}=await import('../tests/fixtures/is-host/browser.mjs');await browserProof(run,app);}
  if(mode==='reminder-restart'){const {reminderRestartProof}=await import('../tests/integration/reminder-restart.proof.mjs');app=await reminderRestartProof(run,storage,issuer,app,next=>{app=next;});}
 }
}finally{try{await app?.close();}finally{try{await issuer?.close();}finally{await cleanupDocker(run);}}}

console.log(JSON.stringify({status:'passed',mode,manifest:run.root+'/manifest.json'}));
