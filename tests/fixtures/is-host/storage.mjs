import {createServer,request as httpRequest} from 'node:http';
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import assert from 'node:assert/strict';
const token=value=>'Basic '+Buffer.from(value.username+':'+value.password).toString('base64');
const credential=()=>({username:'fixture',password:randomBytes(32).toString('hex')});
function equal(a,b){const x=Buffer.from(a??''),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
export function route(request,config){
 if(request.headers.host!==config.host||!request.url.startsWith('/')||request.url.startsWith('//')||request.headers['x-http-method-override']||request.headers['x-method-override'])return null;
 const raw=request.url.split('?')[0];
 const match=/^\/([a-z0-9-]+)\/(sparql|update|data|get|stored)$/.exec(raw);if(!match)return null;
 const [,dataset,endpoint]=match,access=config.datasets.find(value=>value.name===dataset&&equal(request.headers.authorization,token(value.credentials)));if(!access)return null;
 const url=new URL(request.url,'http://fixture.invalid');
 const params=[...url.searchParams];
 const type=(request.headers['content-type']??'').split(';')[0].trim().toLowerCase();
 if(endpoint==='sparql'||endpoint==='update'){
  if(params.length||request.method!=='POST'||type!==(endpoint==='sparql'?'application/sparql-query':'application/sparql-update'))return null;
 }else{
  const allowed=endpoint==='data'?['GET','POST','PUT','DELETE']:['GET'];
  if(!allowed.includes(request.method)||params.length>1||params.some(([key])=>!(endpoint==='stored'?['graph','default','query']:['graph','default']).includes(key)))return null;
  if(['POST','PUT'].includes(request.method)&&!['text/turtle','application/n-triples','application/n-quads','application/ld+json','application/rdf+xml','application/trig'].includes(type))return null;
 }
 return config.upstream+request.url;
}
export async function proxyMain(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8'));
 const server=createServer(async(req,res)=>{
  const target=route(req,config);if(!target){res.writeHead(403);res.end('Restricted fixture route');return;}
  try{
   let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>1024*1024)throw Error('body limit');chunks.push(chunk);}
   const response=await fetch(target,{method:req.method,redirect:'error',headers:{authorization:token(config.upstreamCredential),accept:req.headers.accept??'*/*',...(req.headers['content-type']?{'content-type':req.headers['content-type']}:{})},...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)}),signal:AbortSignal.timeout(15000)});
   res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'text/plain'});res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(502);res.end('Fixture upstream failed');}
 });
 server.listen(8080,'0.0.0.0');
 let hits=0;createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/count'){res.end(JSON.stringify({hits}));return;}hits++;res.end(JSON.stringify({head:{vars:[]},boolean:true}));}).listen(8081,'0.0.0.0');
}
export async function startStorage(run){
 const {docker,ownResource,fusekiImage,ports,hashFile,availableSubnet}=await import('./supervisor.mjs');
 const templatePath=fileURLToPath(new URL('./storage-template.ttl',import.meta.url));
 assert.equal(await hashFile(templatePath),'e5b2f03c2a8b8702ab73e3642eee5012bb183a05af700f3357c2c5c02db1bc53');
 const template=await readFile(templatePath,'utf8');
 const directory=join(run.root,'storage');await mkdir(directory);const configDir=join(directory,'configuration');await mkdir(configDir);
 const privateName=run.id+'-private',publicName=run.id+'-public',upstreamCredential={username:'admin',password:randomBytes(32).toString('hex')};
 const datasets=[privateName,publicName].map(name=>({name,credentials:credential()}));
 for(let i=0;i<datasets.length;i++)await writeFile(join(configDir,i?'public.ttl':'assembler.ttl'),template.replaceAll('{NAME}',datasets[i].name).replaceAll('{FUSEKI_BASE}','/fuseki-base'));
 const proxyCode=join(directory,'proxy.mjs');await copyFile(fileURLToPath(import.meta.url),proxyCode);
 const proxyConfig=join(directory,'proxy.json');await writeFile(proxyConfig,JSON.stringify({host:'127.0.0.1:'+ports.storage,upstream:'http://'+run.id+'-fuseki:3030',upstreamCredential,datasets}),{mode:0o600});
 const envFile=join(directory,'fuseki.env');await writeFile(envFile,['ADMIN_PASSWORD='+upstreamCredential.password,'ENABLE_DATA_WRITE=false','ENABLE_UPDATE=false','ENABLE_SHACL=false','FUSEKI_BASE=/fuseki-base','FUSEKI_HOME=/jena-fuseki','ASSEMBLER=/fuseki-base/configuration/assembler.ttl','CONFIG=/fuseki-base/config.ttl','QUERY_TIMEOUT=10000','USE_SYSTEM_CA_CERTS='].join('\n')+'\n',{mode:0o600});
 const image=JSON.parse(await docker(['image','inspect',fusekiImage,'--format','{{json .Id}}']));assert.equal(image,'sha256:9163e8f599d902ee65dedd2e3c0ff082b3f350b8a09ae82365a4628f72c0b35a');
 const proxyImage=await docker(['image','inspect','node:20-bullseye','--format','{{.Id}}']);assert.equal(proxyImage,'sha256:fd2e9277155d93ec0df32672ff9601b0900d79f43f42755f9eedfaa85f824908');run.manifest.proxyImage={id:proxyImage,purpose:'Fixture-only builtin HTTP proxy; app remains Node24'};await run.save();
 const network=await ownResource(run,'networks',['network','create','--internal','--subnet',await availableSubnet(run,0),run.id]);
 const ingress=await ownResource(run,'networks',['network','create','--subnet',await availableSubnet(run,1),run.id+'-ingress']);
 const data=await ownResource(run,'volumes',['volume','create',run.id+'-data']);
 // Initialize only the new named data volume and the new configuration bind, then remove that exact initialization container.
 const init=await ownResource(run,'containers',['create','--pull=never','--name',run.id+'-permissions','--user','0:0','--entrypoint','chown','--mount',`type=volume,src=${data},dst=/owned-data`,'--mount',`type=bind,src=${configDir},dst=/owned-config`,fusekiImage,'-R','9008:0','/owned-data','/owned-config']);
 await docker(['start','-a',init]);await docker(['rm','-v',init]);run.manifest.containers=run.manifest.containers.filter(id=>id!==init);await run.save();
 const fuseki=await ownResource(run,'containers',['run','--pull=never','-d','--name',run.id+'-fuseki','--network',network,'--mount',`type=bind,src=${configDir},dst=/fuseki-base/configuration`,'--mount',`type=volume,src=${data},dst=/fuseki-base/databases`,'--env-file',envFile,fusekiImage]);
 // Proxy needs its own readable files; credentials remain synthetic and never enter the evidence manifest.
 const proxy=await ownResource(run,'containers',['run','--pull=never','-d','--name',run.id+'-proxy','--network',ingress,'-p',`127.0.0.1:${ports.storage}:8080`,'--mount',`type=bind,src=${proxyCode},dst=/fixture/proxy.mjs,readonly`,'--mount',`type=bind,src=${proxyConfig},dst=/fixture/proxy.json,readonly`,proxyImage,'node','/fixture/proxy.mjs','--proxy','/fixture/proxy.json']);
 await docker(['network','connect',network,proxy]);
 const stores=datasets.map(value=>({...value,endpoint:`http://127.0.0.1:${ports.storage}/${value.name}`}));
 const query=async(store,sparql)=>fetch(store.endpoint+'/sparql',{method:'POST',headers:{authorization:token(store.credentials),'content-type':'application/sparql-query',accept:'application/sparql-results+json'},body:sparql});
 let ready=false,lastResponse;for(let i=0;i<80;i++){try{const r=await query(stores[0],'ASK {}');if(r.ok){ready=true;break;}lastResponse={status:r.status,body:(await r.text()).slice(0,300)};}catch(error){lastResponse={error:String(error)};}await new Promise(r=>setTimeout(r,250));}
 if(!ready){
  const redact=value=>[upstreamCredential.password,...datasets.map(d=>d.credentials.password)].reduce((text,secret)=>text.replaceAll(secret,'[redacted]'),value);
  const diagnostics={lastResponse};
  for(const [name,id]of [['fuseki',fuseki],['proxy',proxy]]){
   diagnostics[name]={state:await docker(['inspect',id,'--format','{{json .State}}'])};
   try{const {exec}=await import('./supervisor.mjs');const result=await exec('docker',['logs',id],{maxBuffer:100000});diagnostics[name].log=redact(result.stdout+'\n'+result.stderr);}catch{diagnostics[name].log='unavailable';}
  }
  await writeFile(join(run.root,'startup-diagnostics.json'),JSON.stringify(diagnostics,null,2));
  throw Error('Owned current-image fixture did not become query-ready; sanitized diagnostics at '+run.root+'/startup-diagnostics.json');
 }
 const published=JSON.parse(await docker(['inspect',fuseki,'--format','{{json .HostConfig.PortBindings}}']));assert.ok(!published||Object.keys(published).length===0);
 const user=await docker(['inspect',fuseki,'--format','{{.Config.User}}']);assert.equal(user,'9008');
 const entrypoint=await docker(['inspect',fuseki,'--format','{{json .Config.Entrypoint}}']),imageEntrypoint=await docker(['image','inspect',fusekiImage,'--format','{{json .Config.Entrypoint}}']);assert.equal(entrypoint,imageEntrypoint);
 run.manifest.storage={fuseki,proxy,user,entrypoint:JSON.parse(entrypoint),published,privateDataset:privateName,publicDataset:publicName,locations:datasets.map(d=>'/fuseki-base/databases/'+d.name),noPublishedFuseki:true};await run.save();
 return {private:stores[0],public:stores[1],query,fuseki,proxy,async restart(){await docker(['restart',fuseki]);for(let i=0;i<80;i++){try{if((await query(stores[0],'ASK {}')).ok)return;}catch{}await new Promise(r=>setTimeout(r,250));}throw Error('Owned Fuseki restart failed');}};
}
export async function storageChecks(run,storage){
 const {FusekiStore}=await import('@_linked/fuseki/shapes/FusekiStore');
 const {Shape}=await import('@_linked/core/shapes/Shape');
 const {literalProperty,objectProperty}=await import('@_linked/core/shapes/SHACL');
 const {linkedPackage}=await import('@_linked/core/utils/Package');
 const {setShapeGraphs}=await import('@_linked/core/utils/graphRouting');
 const {graphs}=await import('@_linked/core/ontologies/graphs');
 const {docker}=await import('./supervisor.mjs');
 const {linkedShape}=linkedPackage('@fixture/is-proof',{baseUri:'https://fixture.example/'});
 class Probe extends Shape{};Probe.targetClass={id:'https://fixture.example/Child'};
 literalProperty({path:{id:'https://fixture.example/value'},datatype:{id:'http://www.w3.org/2001/XMLSchema#string'},maxCount:1})(Probe.prototype,'value',{});linkedShape(Probe);
 class ClassAssertion extends Shape{};ClassAssertion.targetClass={id:'http://www.w3.org/2000/01/rdf-schema#Class'};
 objectProperty({path:{id:'http://www.w3.org/2000/01/rdf-schema#subClassOf'},shape:Shape,maxCount:1})(ClassAssertion.prototype,'parent',{});linkedShape(ClassAssertion);
 const ds=new FusekiStore({...storage.private,defaultGraph:''}),pub=new FusekiStore({...storage.public,defaultGraph:''});
 const id='https://fixture.example/private-sentinel',publicId='https://fixture.example/public-positive';
 await run.check('real-private-public-DSL',async()=>{
  await Probe.create({value:'private-sentinel-value'}).withId(id).exec(ds);
  await Probe.create({value:'approved-public-value'}).withId(publicId).exec(pub);
  assert.equal((await Probe.selectAll().for(id).one().exec(ds)).value,'private-sentinel-value');
  assert.equal(await Probe.selectAll().count(ds),1);assert.equal(await Probe.selectAll().for(id).exists(ds),true);
  assert.equal(await Probe.selectAll().for(id).exists(pub),false);
 });
 const raw=async(path,{method='POST',auth=storage.private.credentials,type='application/sparql-query',body='ASK {}',host}={})=>{
  const base=new URL(storage.private.endpoint);
  return new Promise((yes,no)=>{const req=httpRequest({hostname:base.hostname,port:base.port,path,method,headers:{host:host??base.host,...(auth?{authorization:token(auth)}:{}),'content-type':type}},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>yes({status:res.statusCode,body:Buffer.concat(chunks).toString()}));});req.on('error',no);req.end(body);});
 };
 await run.check('scoped-credential-and-normalization-denials',async()=>{
  const path='/'+storage.private.name+'/sparql';
  for(const auth of [null,{username:'wrong',password:'wrong'},storage.public.credentials])assert.equal((await raw(path,{auth})).status,403);
  for(const path of ['/'+storage.public.name+'/sparql','/unknown/sparql','/$/datasets','/$/status','/ds/sparql','/'+storage.private.name+'/upload','/'+storage.private.name+'/shacl','/'+storage.private.name+'//sparql','/'+storage.private.name+'/%2e%2e/sparql','/'+storage.private.name+'/%252fsparql','/'+storage.private.name+'/sparql/','http://foreign.example/'+storage.private.name+'/sparql','/'+storage.private.name+'/SPARQL'])assert.equal((await raw(path)).status,403,path);
  assert.equal((await raw(path,{host:'foreign.example'})).status,403);
  for(const suffix of ['sparql','get','stored'])assert.equal((await raw('/'+storage.private.name+'/'+suffix,{type:'application/sparql-update',body:'DELETE WHERE {?s ?p ?o}'})).status,403);
  assert.equal((await Probe.selectAll().for(id).one().exec(ds)).value,'private-sentinel-value');
  assert.equal((await Probe.selectAll().for(publicId).one().exec(pub)).value,'approved-public-value');
 });
 await run.check('default-named-inference-stored-and-no-union',async()=>{
  const child='https://fixture.example/Child',parent='https://fixture.example/Parent',named='https://fixture.example/named';
  await ClassAssertion.create({parent:{id:parent}}).withId(child).exec(ds);
  const ask=async(sparql)=>{const response=await storage.query(storage.private,sparql);assert.equal(response.status,200);return (await response.json()).boolean;};
  assert.equal(await ask(`ASK { <${id}> a <${parent}> }`),true);
  const stored=await raw('/'+storage.private.name+'/stored?query='+encodeURIComponent(`ASK { <${id}> a <${parent}> }`),{method:'GET',body:''});
  assert.equal(stored.status,200);assert.equal(JSON.parse(stored.body).boolean,false);
  setShapeGraphs(ds,{[Probe.shape.id]:named,[ClassAssertion.shape.id]:named});
  await ClassAssertion.create({parent:{id:parent}}).withId(child).exec(ds);
  await Probe.create({value:'named-only'}).withId(id+'-named').exec(ds);
  assert.equal(await ask(`ASK { GRAPH <${named}> { <${id}-named> a <${parent}> } }`),true);
  assert.equal(await ask(`ASK { <${id}-named> ?p ?o }`),false);
  const namedStored=await raw('/'+storage.private.name+'/stored?query='+encodeURIComponent(`ASK { GRAPH <${named}> { <${id}-named> a <${parent}> } }`),{method:'GET',body:''});assert.equal(namedStored.status,200);assert.equal(JSON.parse(namedStored.body).boolean,false);
  setShapeGraphs(ds,{[Probe.shape.id]:graphs.default,[ClassAssertion.shape.id]:graphs.default});
  assert.equal((await raw('/'+storage.private.name+'/stored',{method:'PUT',type:'text/turtle',body:'<https://fixture.example/bad> <https://fixture.example/p> "bad" .'})).status,403);
  assert.equal(await ask('ASK { <https://fixture.example/bad> ?p ?o }'),false);
 });
 await run.check('real-private-public-graph-store-positive-and-cross-credential-negative',async()=>{
  const graph='https://fixture.example/gsp-control';
  for(const store of [storage.private,storage.public]){
   const path='/'+store.name+'/data?graph='+encodeURIComponent(graph);
   const put=await raw(path,{method:'PUT',auth:store.credentials,type:'text/turtle',body:'<https://fixture.example/gsp-node> <https://fixture.example/p> \"gsp-control\" .'});assert.ok([200,201,204].includes(put.status),put.body);
   const get=await raw(path,{method:'GET',auth:store.credentials,body:''});assert.equal(get.status,200);assert.ok(get.body.includes('gsp-control'));
   const denied=await raw(path,{method:'DELETE',auth:store===storage.private?storage.public.credentials:storage.private.credentials,body:''});assert.equal(denied.status,403);
   assert.ok((await raw(path,{method:'GET',auth:store.credentials,body:''})).body.includes('gsp-control'));
   assert.ok([200,204].includes((await raw(path,{method:'DELETE',auth:store.credentials,body:''})).status));
  }
 });
 await run.check('SERVICE-refusal-with-reachable-recorder-control',async()=>{
  const fetchInside=async(path)=>JSON.parse(await docker(['exec',storage.proxy,'node','-e',`fetch('http://127.0.0.1:8081${path}').then(r=>r.text()).then(console.log)`]));
  await fetchInside('/positive');const before=(await fetchInside('/count')).hits;assert.equal(before,1);
  const response=await storage.query(storage.private,`ASK { SERVICE <http://${run.id}-proxy:8081/probe> { ?s ?p ?o } }`);
  const body=await response.text();assert.ok(response.status>=400,'SERVICE must be refused');assert.match(body,/SERVICE[\s\S]*(?:disabled|not allowed|not permitted)|(?:disabled|not allowed|not permitted)[\s\S]*SERVICE/i);run.manifest.serviceRefusal={status:response.status,diagnostic:body.slice(0,500),recorderBefore:before};
  assert.equal((await fetchInside('/count')).hits,before);
 });
 await run.check('Fuseki-restart-retains-both-datasets',async()=>{
  await storage.restart();assert.equal((await Probe.selectAll().for(id).one().exec(ds)).value,'private-sentinel-value');
  assert.equal((await Probe.selectAll().for(publicId).one().exec(pub)).value,'approved-public-value');
 });
 return {ds,pub,Probe};
}
if(process.argv[2]==='--proxy')await proxyMain(process.argv[3]);
