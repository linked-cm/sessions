import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const kind=process.argv[2];
const modes={
  'main-host':{file:'tests/integration/main-host.proof.test.ts',required:['LINKED_PROOF_DATASET_URL','LINKED_PROOF_APP_URL']},
  'session-events':{file:'tests/integration/session-events.proof.spec.ts',required:['LINKED_PROOF_DATASET_URL','LINKED_PROOF_APP_URL']},
  'reminder-restart':{file:'tests/integration/reminder-restart.proof.test.ts',required:['LINKED_PROOF_DATASET_URL','LINKED_PROOF_APP_URL']},
  reactivity:{file:'tests/integration/reactivity.proof.spec.ts',required:['LINKED_PROOF_DATASET_URL','LINKED_PROOF_APP_URL']},
  standalone:{file:'tests/integration/standalone.proof.test.ts',required:['LINKED_PROOF_DATASET_URL']},
  zoom:{file:'tests/integration/zoom.pilot.test.ts',required:['LINKED_PROOF_DATASET_URL','LINKED_ZOOM_PILOT_CONFIG']},
};
const mode=modes[kind];
if(!mode)throw new Error('Unknown proof mode');
if(process.argv.includes('--help')){
  console.log(JSON.stringify({mode:kind,required:mode.required,testFile:mode.file,note:kind==='zoom'?'Live mode uses the operator SSH runner; CONFIG is its reviewed public target manifest. --check executes no proof.':'Preflight is not proof evidence.'}));
  process.exit(0);
}
for(const key of mode.required)if(!process.env[key])throw new Error('Missing proof configuration: '+key);
function proofUrl(value){
 if(kind!=='zoom')return new URL(value);
 try{return new URL(value);}catch{throw new Error('Invalid Zoom proof configuration');}
}
const dataset=proofUrl(process.env.LINKED_PROOF_DATASET_URL);
if(!['localhost','127.0.0.1','[::1]'].includes(dataset.hostname)||!/^\/linked-zoom-test-[a-z0-9-]+\/?$/.test(dataset.pathname)){
  throw new Error('Proofs require a loopback linked-zoom-test-* dataset, never a production binding');
}
if(process.env.LINKED_PROOF_APP_URL){
  const app=proofUrl(process.env.LINKED_PROOF_APP_URL);
  if(!['localhost','127.0.0.1','[::1]'].includes(app.hostname))throw new Error('Proof app must be loopback');
}
if(process.argv.includes('--check')){console.log('Isolated configuration valid; proof NOT executed.');process.exit(0);}
if(!existsSync(mode.file))throw new Error('Proof not implemented yet: '+mode.file);
if(kind==='zoom'){
 if(process.env.LINKED_ZOOM_PILOT_OPT_IN!=='yes')throw new Error('Live pilot requires LINKED_ZOOM_PILOT_OPT_IN=yes');
 // Preserve every supplied option; the closed CLI rejects unknown, mixed, duplicate or missing arguments.
 const result=spawnSync(process.execPath,[fileURLToPath(new URL('./zoom-pilot.mjs',import.meta.url)),'--local','--live','--target',process.env.LINKED_ZOOM_PILOT_CONFIG,...process.argv.slice(3)],{stdio:'inherit'});
 if(result.error)throw new Error('Pilot runner unavailable');
 process.exit(result.status??1);
}
const result=spawnSync(process.execPath,[join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')),'vitest.mjs'),'run',mode.file],{stdio:'inherit'});
if(result.error)throw result.error;
process.exit(result.status??1);
