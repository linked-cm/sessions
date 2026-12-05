import {mkdtemp,writeFile,readFile,lstat,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {randomUUID,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
export const exec=promisify(execFile);
export const ports=Object.freeze({storage:49381,app:49382,issuer:49383,recorder:49384});
export const fusekiImage='ghcr.io/linked-fw/fuseki@sha256:780537ec5156a044cb08af21b357e057378f6bc86b69a1b53bd23a8f2bd28780';
export function preflight({optIn,mode,node=process.versions.node}){
  if(optIn!=='owned-disposable')throw Error('Set LINKED_IS_PROOF_OPT_IN=owned-disposable to create an isolated proof fixture.');
  if(!['storage','main-host','session-events','reminder-restart'].includes(mode))throw Error('Unknown real proof mode');
  if(!/^24\./.test(node))throw Error('Current proof requires the reviewed Node24 runtime.');
}
export async function reservePorts(){
 const servers=[];
 try{for(const port of Object.values(ports)){const server=createServer();await new Promise((yes,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',yes);});servers.push(server);}}
 catch(error){await Promise.all(servers.map(server=>new Promise(r=>server.close(r))));throw error;}
 return ()=>Promise.all(servers.map(server=>new Promise(r=>server.close(r))));
}
export async function createRun(mode){
 preflight({optIn:process.env.LINKED_IS_PROOF_OPT_IN,mode});
 const release=await reservePorts();
 try{
  const root=await mkdtemp(join(tmpdir(),'linked-zoom-is-'));
  const id='linked-zoom-is-'+randomUUID();
  const sourceRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
  const files=['scripts/is-proof.mjs','tests/integration/main-host.proof.mjs','tests/integration/reminder-restart.proof.mjs',...['supervisor.mjs','storage.mjs','storage-template.ttl','issuer.mjs','app.mjs','browser.mjs'].map(name=>'tests/fixtures/is-host/'+name)];
  const fixtureFiles=Object.fromEntries(await Promise.all(files.map(async file=>[file,await hashFile(join(sourceRoot,file))])));
  const sourceRevision=(await exec('git',['rev-parse','HEAD'],{cwd:sourceRoot})).stdout.trim();
  const manifest={schema:1,sourceRevision,fixtureFiles,id,root,mode,createdAt:new Date().toISOString(),ports,fusekiImage,node:process.versions.node,containers:[],volumes:[],networks:[],children:[],checks:[]};
  const save=()=>writeFile(join(root,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600});await save();
  return {root,id,manifest,save,release,async check(name,work){const start=performance.now();try{await work();manifest.checks.push({name,status:'passed',milliseconds:Math.round(performance.now()-start)});}catch(error){manifest.checks.push({name,status:'failed',milliseconds:Math.round(performance.now()-start),error:String(error)});throw error;}finally{await save();}}};
 }catch(error){await release();throw error;}
}
export async function docker(args,options={}){return (await exec('docker',args,{maxBuffer:2*1024*1024,...options})).stdout.trim();}
export async function ownResource(run,kind,args){
 const id=await docker(args);run.manifest[kind].push(id);await run.save();return id;
}
export async function cleanupDocker(run){
 // The exact object created in this process is the authority. No name discovery or wildcard cleanup.
 const errors=[];
 for(const id of [...run.manifest.containers].reverse())try{await docker(['rm','-f','-v',id]);}catch{errors.push('container '+id);}
 for(const id of [...run.manifest.volumes].reverse())try{await docker(['volume','rm',id]);}catch{errors.push('volume '+id);}
 for(const id of [...run.manifest.networks].reverse())try{await docker(['network','rm',id]);}catch{errors.push('network '+id);}
 run.manifest.cleanup={at:new Date().toISOString(),errors};await run.save();
 if(errors.length)throw Error('Owned fixture cleanup failed: '+errors.join(', '));
}
export async function hashFile(file){return createHash('sha256').update(await readFile(file)).digest('hex');}
export async function validateRunPath(root,file){
 const path=resolve(file),base=await realpath(root);
 if(!path.startsWith(base+'/')||(await lstat(path)).isSymbolicLink())throw Error('Not an owned regular fixture path');
 return path;
}
function range(value){
 const [raw,prefix]=value.split('/'),parts=raw.split('.');
 if(parts.length>4||parts.some(v=>!/^\d+$/.test(v)||Number(v)>255))throw Error('Unrecognized IPv4 route '+value);
 const bits=prefix===undefined?parts.length*8:Number(prefix);if(!Number.isInteger(bits)||bits<0||bits>32)throw Error('Invalid route mask');
 while(parts.length<4)parts.push('0');
 const ip=parts.reduce((n,v)=>n*256+Number(v),0),size=2**(32-bits),start=Math.floor(ip/size)*size;return [start,start+size-1];
}
export async function availableSubnet(run,index){
 const occupied=[];
 const ids=(await docker(['network','ls','--format','{{.ID}}'])).split(/\s+/).filter(Boolean);
 const configs=await docker(['network','inspect',...ids,'--format','{{json .IPAM.Config}}']);
 for(const line of configs.split('\n')){const config=JSON.parse(line);for(const item of config??[])if(item.Subnet&&!item.Subnet.includes(':'))occupied.push(item.Subnet);}
 const routes=(await exec('netstat',['-rn','-f','inet'])).stdout;
 for(const line of routes.split('\n')){const value=line.trim().split(/\s+/)[0];if(value&&/^\d/.test(value)&&value!=='0.0.0.0/0')occupied.push(value);}
 const subnet=`10.222.250.${index*16}/28`,candidate=range(subnet);
 if(occupied.some(value=>{const r=range(value);return candidate[0]<=r[1]&&r[0]<=candidate[1];}))throw Error('Approved candidate subnet overlaps current Docker/host routes: '+subnet);
 run.manifest.subnetChecks??=[];run.manifest.subnetChecks.push({subnet,at:new Date().toISOString(),existingRanges:occupied});await run.save();return subnet;
}
export async function startApp(run,storage,issuer,{management=true,delivery=true,browserRoot}={}){
 const {fork}=await import('node:child_process'),{copyFile,mkdir}=await import('node:fs/promises');
 const {fileURLToPath}=await import('node:url');
 const consumer=process.env.LINKED_IS_CONSUMER;
 if(!consumer)throw Error('LINKED_IS_CONSUMER must name the verified owned current consumer.');
 const proof=JSON.parse(await readFile(join(consumer,'evidence','verification.json'),'utf8'));
 if(proof.transitionalNotificationLegacy?.length)throw Error('Consumer still exposes legacy notifications');
 run.manifest.consumer={path:await realpath(consumer),lockSha256:await hashFile(join(consumer,'package-lock.json')),verificationSha256:await hashFile(join(consumer,'evidence','verification.json'))};await run.save();
 if(run.manifest.children.some(child=>!child.terminated||child.drained===false&&child.termination!=='SIGKILL'))throw Error('Previous owned app termination is not established');
 const dir=join(consumer,run.id+'-app-'+run.manifest.children.length);await mkdir(dir);const entry=join(dir,'app.mjs');await copyFile(fileURLToPath(new URL('./app.mjs',import.meta.url)),entry);
 const tlsKey=join(run.root,'tls-key.pem'),tlsCert=join(run.root,'tls-cert.pem');
 if(!run.appFixtureSecrets)await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',tlsKey,'-out',tlsCert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost']);
 const {randomBytes}=await import('node:crypto');
 run.appFixtureSecrets??={codecKey:randomBytes(32).toString('hex'),webhookSecret:randomBytes(32).toString('hex')};
 const config={port:ports.app,storage:{private:storage.private,public:storage.public},issuer:issuer.issuer,tlsKey,tlsCert,management,delivery,...run.appFixtureSecrets,...(browserRoot?{browserRoot}:{})};
 const configPath=join(run.root,'app-'+run.manifest.children.length+'-private.json');await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const child=fork(entry,[configPath],{execPath:process.execPath,cwd:dir,env:{PATH:process.env.PATH,TMPDIR:run.root,HOME:run.root,NODE_ENV:'test',SITE_ROOT:`https://127.0.0.1:${ports.app}`,DATA_ROOT:'https://fixture.example/public-data'},stdio:['ignore','pipe','pipe','ipc']});
 run.manifest.children.push({pid:child.pid,entry,instance:'pending'});await run.save();
 let logs='',sequence=0;const pending=new Map();
 child.stdout.on('data',chunk=>{logs+=chunk;});child.stderr.on('data',chunk=>{logs+=chunk;});
 const redact=value=>[config.codecKey,config.webhookSecret,...[storage.private,storage.public].map(s=>s.credentials.password)].reduce((text,secret)=>text.replaceAll(secret,'[redacted]'),value);
 const ready=await new Promise((yes,no)=>{
  const timer=setTimeout(()=>no(Error('App readiness timeout')),15000);
  child.once('exit',(code,signal)=>{clearTimeout(timer);no(Error('Fixture app exited '+code+'/'+signal+' '+redact(logs).slice(-3000)));});
  child.on('message',message=>{if(message.effect){run.manifest.effects??=[];run.manifest.effects.push({pid:child.pid,effect:message.effect,mode:message.mode,at:new Date().toISOString()});void run.save();return;}if(message.ready){clearTimeout(timer);yes(message);return;}const item=pending.get(message.id);if(item){pending.delete(message.id);clearTimeout(item.timer);message.error?item.no(Error(message.error)):item.yes(message.value);}});
 }).catch(async error=>{
  if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await new Promise((yes,no)=>{const timer=setTimeout(()=>no(Error('Failed-start child termination unconfirmed')),5000);child.once('exit',()=>{clearTimeout(timer);yes();});});}
  await writeFile(join(dir,'app-sanitized.log'),redact(logs));run.manifest.children.at(-1).terminated=true;await run.save();throw error;
 });
 run.manifest.children.at(-1).instance=ready.instance;await run.save();
 const control=(command,input)=>new Promise((yes,no)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);no(Error('Fixture IPC deadline: '+command));},15000);pending.set(id,{yes,no,timer});child.send({id,command,input});});
 const ca=await readFile(tlsCert),{request}=await import('node:https'),{Readable}=await import('node:stream');
 const fetchLocal=async(path,init={})=>new Promise((yes,no)=>{
  const url=new URL(path,`https://127.0.0.1:${ports.app}`);if(url.origin!==`https://127.0.0.1:${ports.app}`)throw Error('Foreign fixture request');
  const req=request(url,{method:init.method??'POST',headers:init.headers,ca,signal:init.signal},res=>{yes(new Response([204,205,304].includes(res.statusCode)?null:Readable.toWeb(res),{status:res.statusCode,headers:res.headers}));});req.on('error',no);req.end(init.body);
 });
 const prepare=async(path,body={},options={})=>{const text=JSON.stringify(body),url=`https://127.0.0.1:${ports.app}${path}`;const auth=await issuer.headers(url,text,options);await control('prepare',auth.correlation);return {headers:auth.headers,body:text,signal:options.signal};};
 const authenticated=async(path,body={},options={})=>fetchLocal(path,await prepare(path,body,options));
 return {ready,control,fetchLocal,authenticated,prepare,config,child,async kill(){
  if(child.exitCode!==null||child.signalCode!==null)throw Error('Expected live owned child');
  await new Promise((yes,no)=>{const timer=setTimeout(()=>no(Error('Killed child termination unconfirmed')),5000);child.once('exit',()=>{clearTimeout(timer);yes();});child.kill('SIGKILL');});
  for(const item of pending.values()){clearTimeout(item.timer);item.no(Error('Owned child killed'));}pending.clear();
  await writeFile(join(dir,'app-sanitized.log'),redact(logs));run.manifest.children.at(-1).terminated=true;run.manifest.children.at(-1).termination='SIGKILL';await run.save();
 },async close(){
  if(child.exitCode===null&&child.signalCode===null){try{await control('stop');run.manifest.children.at(-1).drained=true;}catch{run.manifest.children.at(-1).drained=false;child.kill('SIGTERM');}await new Promise((yes,no)=>{if(child.exitCode!==null||child.signalCode!==null)return yes();const timer=setTimeout(()=>no(Error('Owned app termination unconfirmed; no replacement permitted')),5000);child.once('exit',()=>{clearTimeout(timer);yes();});});}
  await writeFile(join(dir,'app-sanitized.log'),redact(logs));
  run.manifest.children.at(-1).terminated=true;await run.save();
 }};
}
