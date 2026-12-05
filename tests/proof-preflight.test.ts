import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
const runner=fileURLToPath(new URL('../scripts/run-proof.mjs',import.meta.url));
function run(args:string[],values:Record<string,string>={}){
  return spawnSync(process.execPath,[runner,'reactivity',...args],{encoding:'utf8',env:values});
}
it('help describes configuration without connecting or claiming a passing proof',()=>{
  const r=run(['--help']);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('Preflight is not proof evidence');
});
it('missing or production-like dataset never silently runs a proof',()=>{
  expect(run([]).status).not.toBe(0);
  expect(run(['--check'],{LINKED_PROOF_DATASET_URL:'http://localhost:3030/pg-main',LINKED_PROOF_APP_URL:'http://localhost:4999'}).status).not.toBe(0);
  expect(run(['--check'],{LINKED_PROOF_DATASET_URL:'https://remote.example.test/linked-zoom-test-a',LINKED_PROOF_APP_URL:'http://localhost:4999'}).status).not.toBe(0);
});
it('isolated preflight is allowed but missing real proof fixture still fails',()=>{
  const values={LINKED_PROOF_DATASET_URL:'http://127.0.0.1:4998/linked-zoom-test-a',LINKED_PROOF_APP_URL:'http://127.0.0.1:4999'};
  const check=run(['--check'],values);
  expect(check.status).toBe(0);
  expect(check.stdout).toContain('proof NOT executed');
  const actual=run([],values);
  expect(actual.status).not.toBe(0);
  expect(actual.stderr).toContain('Proof not implemented yet');
});


it.each(['main-host','session-events','reminder-restart'])('replacement %s proof refuses missing setup and missing implementation without connecting',kind=>{
 const values={LINKED_PROOF_DATASET_URL:'http://127.0.0.1:4998/linked-zoom-test-a',LINKED_PROOF_APP_URL:'http://127.0.0.1:4999'};
 const missing=spawnSync(process.execPath,[runner,kind],{encoding:'utf8',env:{}});
 expect(missing.status).not.toBe(0);expect(missing.stderr).toContain('Missing proof configuration');
 const check=spawnSync(process.execPath,[runner,kind,'--check'],{encoding:'utf8',env:values});
 expect(check.status).toBe(0);expect(check.stdout).toContain('proof NOT executed');
 const absent=spawnSync(process.execPath,[runner,kind],{encoding:'utf8',env:values});
 expect(absent.status).not.toBe(0);expect(absent.stderr).toContain('Proof not implemented yet');
});
