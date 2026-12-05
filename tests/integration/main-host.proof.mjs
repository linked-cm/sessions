import assert from 'node:assert/strict';
import {METHODS} from 'node:http';
import {request as httpsRequest,Agent} from 'node:https';
import {connect} from 'node:tls';
import {readFile} from 'node:fs/promises';
export async function mainHostProof(run,app){
 const origin=`https://127.0.0.1:${app.config.port}`,ca=await readFile(app.config.tlsCert);
 // An explicit HTTPS path preserves the raw HTTP request-target on the TLS wire.
 // fetch/URL-based helpers would normalize it before it reached the actual listener.
 const raw=(target,{method='POST',headers={},body='{}',chunked=false,agent=false}={})=>new Promise((yes,no)=>{
  const bytes=Buffer.from(body);
  const req=httpsRequest({hostname:'127.0.0.1',port:app.config.port,path:target,method,ca,agent,headers:{'content-type':'application/json',...headers,...(chunked?{'transfer-encoding':'chunked'}:{'content-length':String(bytes.length)})}},res=>{
   let text='';res.setEncoding('utf8');res.on('data',part=>text+=part);res.on('error',no);
   res.on('end',()=>yes({status:res.statusCode,headers:res.headers,text,reused:req.reusedSocket}));
  });req.on('error',no);req.setTimeout(5000,()=>req.destroy(Error('Raw target request timeout')));
  if(chunked){req.write(bytes.subarray(0,Math.floor(bytes.length/2)));req.end(bytes.subarray(Math.floor(bytes.length/2)));}else req.end(bytes);
 });
 await run.check('actual-current-generic-public-and-private-boundary',async()=>{
  const backend=await app.control('privatePositive');assert.equal(backend.count,1);assert.equal(backend.known,true);
  for(const [path,body]of [['/call/@_linked/server/readQuery',{args:[app.ready.publicQuery]}],['/api/select',{query:app.ready.publicQuery}]]){
   const r=await app.fetchLocal(path,{headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200,await r.clone().text());const rows=await r.json();assert.equal(rows[0].title,'Independent public control');
  }
  for(const [path,body]of [['/call/@_linked/server/readQuery',{args:[app.ready.privateQuery]}],['/api/select',{query:app.ready.privateQuery}],['/api/select-raw',{query:'SELECT * WHERE {?s ?p ?o}'}]]){
   const r=await app.fetchLocal(path,{headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.status>=400,JSON.stringify({path,status:r.status}));assert.ok(!(await r.text()).includes('private-token-sentinel'));
  }
 });
 await run.check('supported-public-mutation-routes-positive-control',async()=>{
  const q=app.ready.queries,before=await app.control('sentinels');
  await app.control('publicWriteControl',true);
  try{for(const surface of ['rpc','api']){
   await app.control('publicMutationSeed');
   for(const [method,query] of [['create',q.publicCreate],['update',q.publicUpdate],['delete',q.publicDelete]]){
    const path=surface==='rpc'?'/call/@_linked/server/'+method+'Query':'/api/'+method;
    const body=surface==='rpc'?{args:[query]}:{query};
    const r=await app.fetchLocal(path,{headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200,await r.clone().text());
    const rows=await app.control('publicMutationRows');
    if(method==='create')assert.ok(rows.some(row=>row.title==='Temporary mutation control'));
    if(method==='update')assert.ok(rows.some(row=>row.title==='Updated mutation control'));
    if(method==='delete')assert.ok(!rows.some(row=>row.id==='https://fixture.example/mutation-control'));
   }
   await app.control('publicMutationCleanup');
  }}finally{await app.control('publicWriteControl',false);}
  assert.deepEqual(await app.control('sentinels'),before);
 });
 await run.check('actual-current-read-write-graph-matrix',async()=>{
  const q=app.ready.queries,before=await app.control('sentinels');
  const call=async(method,query)=>app.fetchLocal('/call/@_linked/server/'+method,{headers:{'content-type':'application/json'},body:JSON.stringify({args:[query]})});
  for(const [query,value]of [[q.publicCount,1],[q.publicAsk,true]]){const r=await call('readQuery',query);assert.equal(r.status,200,await r.clone().text());assert.equal(await r.json(),value);}
  run.manifest.genericOutcomes=[];
  const record=async(label,query)=>{const r=await call('readQuery',query),text=await r.text();assert.ok(r.status>=400);run.manifest.genericOutcomes.push({label,status:r.status,category:r.status===400?'decoder-or-catalog-refusal':'access-refusal',message:text.slice(0,300)});};
  for(const [label,query] of [['private-count-catalog',q.privateCount],['private-ask-catalog',q.privateAsk],['private-traversal-catalog',q.traversal]])await record(label,query);
  for(const [label,query] of [['unsupported-triples',{kind:'triples',subject:{id:app.ready.connectionId}}],['unknown-operation',{op:'unknown'}],['wrong-read-operation',{op:'delete'}]])await record(label,query);
  for(const query of [q.knownPrivateAsPublic,q.shapeless,q.named,q.union]){const r=await call('readQuery',query);if(r.ok){const result=await r.json();assert.ok(result===null||result===false||Array.isArray(result)&&result.length===0,JSON.stringify(result));run.manifest.genericOutcomes.push({label:query===q.knownPrivateAsPublic?'known-private-ID-as-public-shape':query===q.shapeless?'shapeless':query===q.named?'named-private-graph':'union',status:r.status,category:'supported-read-empty',result});}else assert.ok(r.status>=400);}
  for(const [method,query]of q.writes){
   const r=await call(method,query);assert.ok(r.status>=400,method);
   const api=await app.fetchLocal('/api/'+method.replace('Query',''),{headers:{'content-type':'application/json'},body:JSON.stringify({query})});assert.ok([401,403].includes(api.status));run.manifest.genericOutcomes.push({label:method,status:r.status,apiStatus:api.status,category:'supported-public-write-access-refusal'});
  }
  for(const query of q.graphs){const r=await call('graphQuery',query);assert.ok([401,403].includes(r.status),await r.clone().text());run.manifest.genericOutcomes.push({label:query.kind,status:r.status,category:'supported-graph-access-refusal'});}
  assert.deepEqual(await app.control('sentinels'),before,'Denied generic operations changed private graph');
 });
 await run.check('exact-body-correlation-replay-and-nearby-positive',async()=>{
  const path='/sessions/runtime/organizer/overview',before=await app.control('sentinels');
  const valid=await app.prepare(path);assert.equal((await app.fetchLocal(path,valid)).status,200);assert.equal((await app.fetchLocal(path,valid)).status,403);
  const mismatch=await app.prepare(path,{});assert.equal((await app.fetchLocal(path,{...mismatch,body:'{ }'})).status,403);
  assert.equal((await app.authenticated(path)).status,200);assert.deepEqual(await app.control('sentinels'),before);
 });
 await run.check('mounted-method-boundary-before-Fetch-construction',async()=>{
  const path='/sessions/runtime/organizer/overview',before=await app.control('sentinels'),effects=(await app.control('status')).effects;
  const prepared=await app.prepare(path),outcomes=[],transportOutcomes=[];
  assert.equal(app.ready.hostRoutes.length,18);
  const methods=METHODS.filter(method=>method!=='POST'&&method!=='CONNECT');
  const send=(route,method,body='{}')=>app.fetchLocal(route,{method,headers:{...prepared.headers,'content-length':String(Buffer.byteLength(body))},body});
  const refused=async(route,method,body,status)=>{
   const r=await send(route,method,body);assert.equal(r.status,status,route+' '+method);const text=await r.text();
   if(method==='HEAD')assert.equal(text,'');else assert.equal(JSON.parse(text).error.code,status===405?'method-not-allowed':'invalid-route');
   assert.equal(r.headers.get('cache-control'),'no-store');outcomes.push({route,method,status:r.status,bodyBytes:Buffer.byteLength(body)});
  };
  for(const route of app.ready.hostRoutes)for(const method of methods)await refused(route,method,'{}',405);
  for(const route of ['/sessions/unknown',path+'?probe=1',path+'/'])for(const method of [...methods,'POST'])await refused(route,method,'{}',404);
  for(const method of ['GET','HEAD','TRACE'])for(const body of ['',JSON.stringify({actorId:'posted-authority'}),'x'.repeat(102401)])await refused(path,method,body,405);
  // These tokens/tunnel events may be refused before Express. Never count that as a route405 proof.
  for(const method of ['BREW','TRACK']){
   const r=await send(path,method,'');const text=await r.text();assert.ok(r.status===400||r.status===405);
   if(r.status===405)assert.equal(JSON.parse(text).error.code,'method-not-allowed');
   transportOutcomes.push({method,status:r.status,category:r.status===400?'HTTP-parser-refusal':'reached-fixed-route-guard'});
  }
  try{
   const r=await app.fetchLocal(path,{method:'CONNECT',signal:AbortSignal.timeout(1500)});await r.text();
   transportOutcomes.push({method:'CONNECT',status:r.status,category:'HTTP-tunnel-transport-only'});assert.notEqual(r.status,500);
  }catch(error){assert.ok(['ECONNRESET','ABORT_ERR'].includes(error.code)||['AbortError','TimeoutError'].includes(error.name),String(error));transportOutcomes.push({method:'CONNECT',category:'HTTP-tunnel-not-dispatched',code:error.code??error.name});}
  const after=(await app.control('status')).effects;
  for(const key of ['provider','authorization','transport'])assert.equal(after[key],effects[key]);
  assert.deepEqual(await app.control('sentinels'),before);
  const valid=await app.fetchLocal(path,prepared);assert.equal(valid.status,200);assert.equal((await valid.json()).connections.length,1);
  const whitespace=await app.prepare(path);assert.equal((await app.fetchLocal(path,{...whitespace,body:'{ }'})).status,403);
  assert.equal((await app.authenticated(path)).status,200);assert.deepEqual(await app.control('sentinels'),before);
  assert.equal((await app.control('status')).effects.provider,effects.provider);
  run.manifest.methodOutcomes=outcomes;run.manifest.transportMethodOutcomes=transportOutcomes;
 });
 await run.check('request-target-normalized-once-before-Express-and-Fetch',async()=>{
  const path='/sessions/runtime/organizer/overview',prepared=await app.prepare(path),before=await app.control('sentinels'),effects=(await app.control('status')).effects,outcomes=[];
  const reject=async(target,method,status)=>{
   const r=await raw(target,{method,headers:prepared.headers});assert.equal(r.status,status,target+' '+method);
   if(method==='HEAD')assert.equal(r.text,'');
   const category=r.headers['cache-control']==='no-store'?'listener-or-fixed-route-refusal':'HTTP-parser-refusal';
   if(category==='listener-or-fixed-route-refusal'&&method!=='HEAD')assert.equal(JSON.parse(r.text).error.code,status===405?'method-not-allowed':status===400?'invalid-request-target':'invalid-route');
   outcomes.push({target,method,status,category});
  };
  for(const route of app.ready.hostRoutes)for(const method of ['GET','HEAD','TRACE'])await reject(origin+route,method,405);
  for(const method of METHODS.filter(m=>m!=='POST'&&m!=='CONNECT'))await reject(origin+path,method,405);
  for(const target of [origin+'/sessions/unknown',origin+path+'?probe=1',origin+path+'/'])for(const method of ['GET','HEAD','TRACE','POST'])await reject(target,method,404);
  for(const target of ['https://foreign.invalid'+path,'http://127.0.0.1:'+app.config.port+path,'https://user@127.0.0.1:'+app.config.port+path,'https://:password@127.0.0.1:'+app.config.port+path,origin+path+'#fragment',origin+path+'#',path+'#fragment','//foreign.invalid'+path])for(const method of ['GET','HEAD','TRACE','POST'])await reject(target,method,404);
  for(const target of ['sessions/runtime/organizer/overview','https://['])for(const method of ['GET','HEAD','TRACE','POST'])await reject(target,method,400);
  const after=(await app.control('status')).effects;for(const key of ['authorization','provider','transport'])assert.equal(after[key],effects[key]);
  assert.deepEqual(await app.control('sentinels'),before);
  const reused=await raw(origin+path,prepared);assert.equal(reused.status,200);assert.equal(JSON.parse(reused.text).connections.length,1);
  assert.equal((await raw(path,prepared)).status,403,'Successful absolute POST must consume the same correlation');
  for(const target of [path,origin+path,origin+'/sessions/runtime/organizer/x/../overview']){
   const positive=await raw(target,await app.prepare(path));assert.equal(positive.status,200);assert.equal(JSON.parse(positive.text).connections.length,1);
  }
  assert.deepEqual(await app.control('sentinels'),before);run.manifest.requestTargetOutcomes=outcomes;
 });
 await run.check('canonical-and-absolute-generic-and-public-static-siblings',async()=>{
  const before=await app.control('sentinels'),effects=(await app.control('status')).effects,outcomes=[];
  for(const [path,body]of [['/call/@_linked/server/readQuery',{args:[app.ready.publicQuery]}],['/api/select',{query:app.ready.publicQuery}]]){
   const normal=await raw(path,{body:JSON.stringify(body)}),absolute=await raw(origin+path,{body:JSON.stringify(body)});
   assert.equal(normal.status,200);assert.equal(absolute.status,200);assert.deepEqual(JSON.parse(absolute.text),JSON.parse(normal.text));assert.equal(JSON.parse(absolute.text)[0].title,'Independent public control');
   assert.equal((await raw('https://foreign.invalid'+path,{body:JSON.stringify(body)})).status,404);outcomes.push({path,canonical:200,absolute:200,foreign:404});
  }
  const file='/is-host-static-control.txt';
  for(const target of [file,origin+file]){const r=await raw(target,{method:'GET',body:''});assert.equal(r.status,200);assert.equal(r.text,'Fixture static control\n');}
  for(const path of ['/../app.mjs','/%2e%2e/app.mjs','/..%2fapp.mjs','/app.mjs','/app-0-private.json','/tls-key.pem','/tls-cert.pem','/.env','/.git/config','/public-control/../app-0-private.json'])for(const target of [path,origin+path]){
   const r=await raw(target,{method:'GET',body:''});assert.equal(r.status,404,path);for(const value of [app.config.codecKey,app.config.webhookSecret,'BEGIN PRIVATE KEY','private-token-sentinel'])assert.ok(!r.text.includes(value));
  }
  assert.equal((await raw('https://foreign.invalid'+file,{method:'GET',body:''})).status,404);
  const after=(await app.control('status')).effects;for(const key of ['authorization','provider','transport'])assert.equal(after[key],effects[key]);assert.deepEqual(await app.control('sentinels'),before);
  run.manifest.siblingTargetOutcomes=outcomes;run.manifest.staticTargetControl={canonical:200,absolute:200,foreign:404,nonDisclosingPaths:20};
 });
 await run.check('target-rejection-drain-keepalive-and-incomplete-post-abort',async()=>{
  const path='/sessions/runtime/organizer/overview',before=await app.control('sentinels'),effects=(await app.control('status')).effects,prepared=await app.prepare(path),agent=new Agent({keepAlive:true,maxSockets:1,ca});
  try{
   for(const [target,method,status]of [['https://foreign.invalid'+path,'POST',404],[origin+path+'#','TRACE',404],[origin+path,'HEAD',405]]){
    const refused=await raw(target,{method,body:'x'.repeat(150000),chunked:true,headers:prepared.headers,agent});assert.equal(refused.status,status);
   }
   const after=(await app.control('status')).effects;for(const key of ['authorization','provider','transport'])assert.equal(after[key],effects[key]);
   const valid=await raw(origin+path,{...prepared,agent,chunked:true});assert.equal(valid.status,200);assert.equal(valid.reused,true);
  }finally{agent.destroy();}
  const pending=await app.prepare(path),prior=(await app.control('status')).effects;
  // Abort after headers and a partial body have reached the TLS connection. The
  // raw parser must never call the verifier with incomplete bytes or consume proof.
  for(const target of [origin+path,'https://foreign.invalid'+path])await new Promise((yes,no)=>{
   const socket=connect({host:'127.0.0.1',port:app.config.port,ca}),timer=setTimeout(()=>{socket.destroy();no(Error('Abort probe timeout'));},2000);
   socket.on('error',error=>{if(error.code!=='ECONNRESET')no(error);});socket.once('close',()=>{clearTimeout(timer);yes();});
   socket.once('secureConnect',()=>{socket.write('POST '+target+' HTTP/1.1\r\nHost: 127.0.0.1:'+app.config.port+'\r\n'+Object.entries({...pending.headers,'content-length':'1000'}).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n{');setTimeout(()=>socket.destroy(),30);});
  });
  const after=(await app.control('status')).effects;for(const key of ['authorization','provider','transport'])assert.equal(after[key],prior[key]);
  assert.equal((await app.control('status')).active,0);assert.equal((await raw(path,pending)).status,200);assert.deepEqual(await app.control('sentinels'),before);
  run.manifest.targetLifecycle={drainedChunkedRejections:3,keepAliveSignedPost:200,incompleteCanonicalAndRejectedPostAborts:2,proofReuse:200};
 });
 await run.check('actual-signed-organizer-HTTP-and-refusal-controls',async()=>{
  const path='/sessions/runtime/organizer/overview';
  const valid=await app.authenticated(path);assert.equal(valid.status,200,await valid.clone().text());const body=await valid.json();assert.equal(body.connections.length,1);assert.equal(body.sessions.length,0);assert.ok(!JSON.stringify(body).includes('private-token-sentinel'));
  const before=(await app.control('status')).effects.provider;
  for(const options of [{actor:'foreign'},{client:'foreign-client'},{ttl:-10},{proofUrl:'https://127.0.0.1:49382/wrong'}]){
   const result=await app.authenticated(path,{},options);assert.equal(result.status,403);
  }
  const posted=await app.authenticated(path,{actorId:'someone-else'});assert.equal(posted.status,400);
  const missing=await app.fetchLocal(path,{headers:{'content-type':'application/json'},body:'{}'});assert.equal(missing.status,403);
  assert.equal((await app.control('status')).effects.provider,before);
 });
}
