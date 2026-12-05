import {mkdtemp, mkdir, copyFile, writeFile, readFile} from 'node:fs/promises';
import {spawn, spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {it, expect} from 'vitest';

const script = fileURLToPath(new URL('../scripts/zoom-pilot-supervisor.mjs', import.meta.url));
async function fixture(mode: string) {
  const root = await mkdtemp(join(tmpdir(), 'pilot-supervisor-'));
  const scripts = join(root, 'scripts'); await mkdir(scripts);
  await copyFile(script, join(scripts, 'zoom-pilot-supervisor.mjs'));
  // A separate owned executable fixture, never part of the deployable artifact.
  await writeFile(join(scripts, 'zoom-pilot.mjs'), `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const mode=${JSON.stringify(mode)}, log=${JSON.stringify(join(root, 'ops'))};
let running=false;
const input=createInterface({input:process.stdin});
input.on('line',line=>{
 const q=JSON.parse(line);appendFileSync(log,q.op+'\\n');
 const five=mode.startsWith('five'), total=five?5:4;
 const d={expected:mode==='five-drift'&&running?4:total,accepted:['accepted','overcount','trailing'].includes(mode)||running&&['success','five-success','five-drift','five-overcount'].includes(mode)?total:0,uncertain:mode==='uncertain'?1:0,failed:0,attempting:mode==='overcount'||mode==='five-overcount'&&running?1:0,blocked:false};
 let result;
 if(q.op==='prepare') result={state:'prepared',changed:0,running:false};
 if(q.op==='send'){running=true;result={state:'prepared',changed:0,running:true};}
 if(q.op==='status')result={stage:'send',prepared:true,running,stopped:false,failures:0,delivery:d};
 if(q.op==='stop'){result={stopped:true};}
 if(mode==='malformed'&&q.op==='status')process.stdout.write('PRIVATE-BAD\\n');
 else process.stdout.write(JSON.stringify({version:1,id:q.id,kind:'result',result})+'\\n');
 if(q.op==='stop'){if(mode==='trailing')process.stdout.write('PRIVATE-UNFINISHED');input.close();}
});
input.on('close',()=>process.stdin.pause());
`);
  const receipt = join(root, 'receipt.json');
  const argv = [join(scripts, 'zoom-pilot-supervisor.mjs'), '--profile', join(root, 'unused.json'), '--deadline', new Date(Date.now() + (mode === 'deadline' ? 350 : 5000)).toISOString(), '--receipt', receipt];
  return {root, argv, receipt};
}
it('supervisor check performs no private intake, child, provider or browser work', () => {
 const run=spawnSync(process.execPath,[script,'--check','--profile','/nonexistent-private'],{encoding:'utf8'});
 expect(run.status).toBe(0);expect(run.stderr).toBe('');expect(run.stdout).toContain('NOT executed');
});
it.each(['success','accepted','uncertain','deadline','malformed','prepare','overcount','trailing','five-success','five-drift','five-overcount'])('fixed supervisor %s closes its real child and emits only finite receipt', async mode=>{
 const f=await fixture(mode); if(mode!=='prepare')f.argv.push('--arm');
 const child=spawn(process.execPath,f.argv,{stdio:['ignore','pipe','pipe']});
 let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);
 const code=await new Promise(resolve=>child.once('close',resolve));
 const receipt=JSON.parse(await readFile(f.receipt,'utf8'));
 expect(receipt.stopped).toBe(true);expect(out).toBe('');expect(err).not.toContain('PRIVATE');
 expect(code).toBe(['success','five-success','accepted','prepare'].includes(mode)?0:1);
 const ops=await readFile(join(f.root,'ops'),'utf8');expect(ops).toContain('stop');
 if(['accepted','uncertain','prepare'].includes(mode))expect(ops).not.toContain('send');
 if(mode==='success')expect(receipt.delivery.accepted).toBe(4);
 if(mode==='five-success')expect(receipt.delivery).toMatchObject({expected:5,accepted:5});
},10000);
it('an independent server process survives its launching controller exit and stops at its deadline',async()=>{
 const f=await fixture('deadline');f.argv.push('--arm');
 const launcher=spawnSync(process.execPath,['--input-type=module','-e',`import {spawn} from 'node:child_process'; const c=spawn(process.execPath,${JSON.stringify(f.argv)},{detached:true,stdio:'ignore'});c.unref();`],{encoding:'utf8'});
 expect(launcher.status).toBe(0);
 let receipt: unknown;
 for(let i=0;i<100;i++){try{receipt=JSON.parse(await readFile(f.receipt,'utf8'));break;}catch{await new Promise(r=>setTimeout(r,20));}}
 expect(receipt).toMatchObject({stopped:true,success:false});
});
