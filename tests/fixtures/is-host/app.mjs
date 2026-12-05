import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:https';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';
import express from 'express';
import {LinkedServer,registerCallRoutes,enterRequestContext} from '@_linked/server/shapes/LinkedServer';
import {setQueryCatalogResolver} from '@_linked/server/utils/queryPlane';
import {setRawQueriesMode} from '@_linked/server/utils/rawQueries';
import {setRpcExposureMode} from '@_linked/server/utils/rpcExposure';
import {withAccess} from '@_linked/server-utils/utils/QueryAccess';
import {LinkedStorage} from '@_linked/core/utils/LinkedStorage';
import {ShapeCatalog} from '@_linked/core/utils/ShapeCatalog';
import {Shape} from '@_linked/core/shapes/Shape';
import {literalProperty} from '@_linked/core/shapes/SHACL';
import {linkedPackage} from '@_linked/core/utils/Package';
import {FusekiStore} from '@_linked/fuseki/shapes/FusekiStore';
import {createSolidAccessTokenVerifier} from '@_linked/auth/utils/solidAccessToken';
import {createSessionRuntime,createSessionHttpHandler,sessionHostRoutes} from '@linked.cm/sessions/backend/main';
import {Session,SessionOccurrence,SessionConnection,ZoomGrantRecord,SessionRegistration,SessionReminderPolicy,SessionAppPolicy,SessionSyncCheckpoint,sessionsModelShapes} from '@linked.cm/sessions/models';
import {ZoomPrivateCodec} from '@linked.cm/sessions/backend/zoom';
import {NotificationNotSentError} from '@linked.cm/notifications/channels';
import {DeliveryAttempt} from '@linked.cm/notifications/models';
const config=JSON.parse(await readFile(process.argv[2],'utf8'));
const base=`https://127.0.0.1:${config.port}`,scope={organizationId:'fixture-org',applicationId:'fixture-app',environmentId:'fixture-env',branchId:'main'};
const runtimeBinding={...scope,datasetConnectionId:'fixture-private',automationActorId:config.issuer+'/worker'};
const instance=randomUUID(),worker={...scope,actorId:runtimeBinding.automationActorId},human={...scope,actorId:config.issuer+'/organizer'};
let projectionPause;
class PrivateFixtureStore extends FusekiStore{
 dataRoot(){return 'https://fixture.example/data';}
 async updateQuery(query){const result=await super.updateQuery(query);if(projectionPause?.armed&&query.toJSON().shape===SessionOccurrence.shape.id){projectionPause.armed=false;projectionPause.reached=true;await new Promise(resolve=>{projectionPause.release=resolve;});}return result;}
}
const ds=new PrivateFixtureStore({...config.storage.private,defaultGraph:''}),pub=new FusekiStore({...config.storage.public,defaultGraph:''});
const {setShapeGraphs}=await import('@_linked/core/utils/graphRouting');
const {notificationsModelShapes}=await import('@linked.cm/notifications/models');
setShapeGraphs(ds,Object.fromEntries([...sessionsModelShapes.map(s=>[s.shape.id,'https://fixture.example/data/graph/sessions']),...notificationsModelShapes.map(s=>[s.shape.id,'https://fixture.example/data/graph/notifications'])]));
const {linkedShape}=linkedPackage('@fixture/public-schedule',{baseUri:'https://fixture.example/'});
class PublicSchedule extends Shape{};PublicSchedule.targetClass={id:'https://fixture.example/PublicSchedule'};
for(const field of ['title','revision'])literalProperty({path:{id:'https://fixture.example/'+field},datatype:{id:'http://www.w3.org/2001/XMLSchema#string'},maxCount:1})(PublicSchedule.prototype,field,{});linkedShape(PublicSchedule);
await PublicSchedule.create({title:'Independent public control',revision:'public-seed'}).withId('https://fixture.example/public-schedule').exec(pub);
LinkedStorage.setDefaultDataset(withAccess(pub,{read:()=>true,write:'none',graph:'none'}));
setQueryCatalogResolver(()=>ShapeCatalog.from([PublicSchedule.shape]));setRawQueriesMode('off');setRpcExposureMode('enforce');
const signed=createSolidAccessTokenVerifier({allowLocalhost:true});
const correlations=new Map(),active=new Set();let alive=true,allowed=true,connectionId;
let providerRegistrant;
let providerState={id:'123456789',type:2,topic:'Fixture session',start_time:'2026-12-01T18:00:00Z',duration:60,timezone:'UTC',settings:{}};
let transportMode='accepted',preparationPause;
const effects={transport:0,provider:0,authorization:0,errors:[],closed:0};
const principal=(ctx)=>{if(![human.actorId,worker.actorId,config.issuer+'/participant'].includes(ctx.actorId)||ctx.applicationId!==scope.applicationId||ctx.branchId!=='main'||!alive)throw Error('Fixture authority denied');};
const authenticate=async(request,headers)=>{
 let context,expiresAt=Date.now()+30000,record,closed=false;
 if(request.operation==='webhook'||request.operation==='deauthorization'){
  const raw=Buffer.from(request.bodyBytes).toString(),timestamp=headers['x-zm-request-timestamp'];
  const expected='v0='+createHmac('sha256',config.webhookSecret).update('v0:'+timestamp+':'+raw).digest('hex');
  const value=headers['x-zm-signature']??'';
  if(value.length!==expected.length||!timingSafeEqual(Buffer.from(value),Buffer.from(expected))||Math.abs(Date.now()/1000-Number(timestamp))>300)throw Error('Webhook denied');
  context=worker;
 }else{
  const key=createHash('sha256').update(headers.dpop??'').digest('hex');record=correlations.get(key);correlations.delete(key);
  if(!record||record.url!==request.url||record.method!==request.method||record.bodySha256!==request.bodySha256)throw Error('Unprepared request');
  const verified=await signed.verify({accessToken:headers['x-linked-user-token'],dpop:headers.dpop,method:request.method,url:request.url,expectedClientId:'fixture-client',allowLocalhost:true});
  if(verified.webId!==record.webId)throw Error('Principal mismatch');
  context={...scope,actorId:verified.webId};expiresAt=Math.min(record.expiresAt,verified.expiresAt);
 }
 const authorize=async(resources)=>{
  effects.authorization++;principal(context);if(!allowed||closed||Date.now()>=expiresAt)throw Error('Current fixture authority denied');
  if((request.operation.startsWith('organizer.')||request.operation==='events')&&(!config.management||context.actorId!==human.actorId))throw Error('Management unavailable');
  for(const resource of resources)if(resource.kind==='session'){
   const row=await Session.selectAll().for(resource.id).one().exec(ds);if(!row||row.applicationId!==scope.applicationId)throw Error('Foreign session');
  }
 };
 const authority={context,method:request.method,url:request.url,bodySha256:request.bodySha256,runtime:runtimeBinding,runtimeInstanceId:instance,expiresAt,authorize,isCurrent:()=>alive&&allowed&&!closed&&Date.now()<expiresAt,close(){if(!closed){closed=true;active.delete(authority);effects.closed++;}}};active.add(authority);return authority;
};
const runtime=createSessionRuntime({runtime:runtimeBinding,runtimeInstanceId:instance,isCurrent:()=>alive,
 binding:{dataset:ds,graphRouting:'host',dataRoot:'https://fixture.example/data',scope,mainBranchId:'physical-main',executionBranchId:'physical-main',automationActorId:worker.actorId,authorize:async ctx=>principal(ctx),verifyPrivateAccess:async()=>{if(LinkedStorage.getDefaultDataset()===ds)throw Error('Private alias');}},
 configuration:{publicBaseUrl:base,registeredCallbacks:{oauthRedirect:[base+'/callback'],webhook:[base+'/sessions/zoom/webhook'],deauthorization:[base+'/sessions/zoom/deauthorization']},zoom:{clientId:'fixture-client',scopes:['read'],oauthRedirectUrl:base+'/callback',webhookUrl:base+'/sessions/zoom/webhook',deauthorizationUrl:base+'/sessions/zoom/deauthorization',credentialRefs:{clientSecret:'CLIENT',webhookSecret:'WEBHOOK',credentialEncryptionKey:'KEY'}},managementResource:{enabled:config.management},...(config.delivery?{deliveryActivation:{runtime:runtimeBinding,enabled:true}}:{})},
 availableSecretNames:new Set(['CLIENT','WEBHOOK','KEY']),verifier:{authenticate,webhook:async()=>({context:worker,connectionId,accountId:'fixture-account',secret:config.webhookSecret})},
 clock:{now:Date.now,setTimer:(f,ms)=>setTimeout(f,ms),clearTimer:clearTimeout},limits:{requestMs:10000,streamMs:15000,authorizationIntervalMs:100,maxBodyBytes:100000},
 keyring:{activeKeyId:'fixture',readKey:()=>Buffer.from(config.codecKey,'hex')},oauth:{stateLifetimeMs:60000,clientSecret:'synthetic-private-client',fetcher:async(url,init)=>{effects.provider++;const target=new URL(url);if(target.origin!=='https://api.zoom.us')throw Error('Unconfigured synthetic provider origin');const path=target.pathname,method=init?.method??'GET';if(path==='/v2/meetings/123456789/registrants'&&method==='POST'){const value=JSON.parse(init.body);providerRegistrant={id:'fixture-registrant',registrant_id:'fixture-registrant',email:value.email,status:'approved',join_url:'https://zoom.us/w/123456789?tk=synthetic-personal-token'};return Response.json(providerRegistrant,{status:201});}if(path==='/v2/meetings/123456789/registrants/fixture-registrant'&&method==='GET'&&providerRegistrant)return Response.json(providerRegistrant);if(path==='/v2/meetings/123456789/registrants'&&method==='GET')return Response.json({registrants:providerRegistrant&&target.searchParams.get('status')==='approved'?[providerRegistrant]:[]});if(path==='/v2/meetings/123456789'&&method==='GET')return Response.json(providerState);throw Error('Unconfigured synthetic provider request');}},
 authorizeOrganizer:async ctx=>{principal(ctx);if(ctx.actorId!==human.actorId||!config.management)throw Error('Organizer denied');},authorizeProvider:async ctx=>principal(ctx),
 registration:{accounts:{current:async()=>({accountId:'fixture-account-person',personId:'https://fixture.example/person',displayName:'Fixture',storedEmail:'synthetic@example.invalid'})},generatedAddresses:{ensure:async()=>{throw Error('Not configured');}},audience:{authorize:async ctx=>principal(ctx)},previewMs:10000},authorizeNotification:async ctx=>principal(ctx),channels:{repository:{authorizePerson:async ctx=>principal(ctx),privateValue:async()=>{if(preparationPause?.armed){preparationPause.armed=false;preparationPause.reached=true;await new Promise(resolve=>{preparationPause.release=resolve;});}if(transportMode==='not-sent')throw new NotificationNotSentError('ineligible');return {kind:'email',address:'synthetic@example.invalid'};}},templates:['session.reminder','session.changed'].map(key=>({key,version:'1',locales:{en:{title:'Fixture',text:'Fixture notification',subject:'Fixture',html:'<p>Fixture notification</p>',requiredVariables:[]}}})),adapters:[{kind:'linked-email',options:{providerAccountId:'fixture-only',sender:{address:'sender@example.invalid',name:'Fixture'},sendEmail:async()=>{effects.transport++;process.send?.({effect:'transport',mode:transportMode});if(transportMode==='uncertain')throw Error('Synthetic unknown transport result');if(transportMode==='blocked')await new Promise(()=>{});}}}]},reminders:{staleData:()=> 'last-known'},automation:{auditLoopMs:60000,pollMs:60000,onError:error=>effects.errors.push(String(error))}});
if(runtime.status!=='ready')throw Error('Fixture runtime not ready');
connectionId=runtime.components.services.grants.connectionId(worker,'fixture');
await runtime.runNative(worker,async c=>{if(!await SessionConnection.selectAll().for(connectionId).exists(ds))await c.services.grants.connect(worker,connectionId,{accessToken:'private-token-sentinel',refreshToken:'private-refresh-sentinel',expiresAt:new Date(Date.now()+3600000).toISOString(),scopes:['read'],accountId:'fixture-account',hostUserId:'fixture-host'});});
const feature=createSessionHttpHandler(runtime),app=express();
// Capture the trusted URL before Express captures its own absolute-form protohost.
// The immutable record is private to this listener and shared by both feature paths.
const requestTargets=new WeakMap();
app.use(enterRequestContext);
app.use('/sessions',(req,res,next)=>{
 if(req.method==='POST')return next();
 const target=requestTargets.get(req);
 const known=Object.hasOwn(sessionHostRoutes,target.pathname)&&!target.search;
 // Unsupported methods never enter Fetch Request construction or body parsing.
 // Drain incoming bytes without buffering so a keep-alive peer can reuse its connection.
 req.resume();res.setHeader('cache-control','no-store');
 return res.status(known?405:404).json({error:{code:known?'method-not-allowed':'invalid-route'}});
},express.raw({type:()=>true,limit:'100kb'}),async(req,res)=>{
 const abort=new AbortController();res.on('close',()=>abort.abort());
 try{const response=await feature(new Request(requestTargets.get(req).href,{method:req.method,headers:req.headers,body:req.body,signal:abort.signal,duplex:'half'}));res.status(response.status);response.headers.forEach((v,k)=>res.setHeader(k,v));res.flushHeaders();if(response.body)Readable.fromWeb(response.body).pipe(res);else res.end();}catch{res.status(500).end();}
});
app.use(express.json());app.use(enterRequestContext);
const linked=new LinkedServer({server:{rawQueries:'off',rpcExposure:'enforce'}});linked.server=app;
await linked.ensurePackageBackendProviders('@_linked/server',true);registerCallRoutes(app,linked);
if(config.browserRoot)app.use(express.static(config.browserRoot));
// This public-only sibling control contains no configuration, credentials or symlinks.
const staticControl=new URL('./public-control/',import.meta.url);
await mkdir(staticControl);await writeFile(new URL('is-host-static-control.txt',staticControl),'Fixture static control\n');
app.use(express.static(fileURLToPath(staticControl),{index:false,dotfiles:'deny'}));
const server=createServer({key:await readFile(config.tlsKey),cert:await readFile(config.tlsCert)},(req,res)=>{
 const reject=status=>{
  req.once('error',()=>res.destroy());req.once('aborted',()=>res.destroy());req.resume();
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify({error:{code:status===400?'invalid-request-target':'invalid-route'}}));
 };
 let url;
 try{url=req.url.startsWith('/')?new URL(req.url,base):new URL(req.url);}catch{return reject(400);}
 if(url.origin!==base||url.protocol!=='https:'||url.username||url.password||url.href.includes('#'))return reject(404);
 const target=Object.freeze({href:url.href,pathname:url.pathname,search:url.search});
 requestTargets.set(req,target);
 // Express and generic backend providers must see the same canonical origin-form.
 req.url=target.href.slice(url.origin.length);req.originalUrl=req.url;
 app(req,res);
});
await new Promise((yes,no)=>{server.once('error',no);server.listen(config.port,'127.0.0.1',yes);});await runtime.start();
const {CountBuilder}=await import('@_linked/core/queries/CountBuilder');
const {AskBuilder}=await import('@_linked/core/queries/AskBuilder');
const {graphs}=await import('@_linked/core/ontologies/graphs');
const {DraftGraph}=await import('@_linked/core/shapes/NamedGraph');
const graphId='https://fixture.example/public-data/graph/drafts/unauthorized',graphContent={mediaType:'text/turtle',text:'<https://fixture.example/bad> <https://fixture.example/p> \"bad\" .'};
const queries={publicCount:CountBuilder.of({shapeClass:PublicSchedule}).toJSON(),publicAsk:AskBuilder.of({shapeClass:PublicSchedule}).toJSON(),
 privateCount:CountBuilder.of({shapeClass:SessionConnection}).toJSON(),privateAsk:AskBuilder.of({shapeClass:SessionConnection}).toJSON(),
 knownPrivateAsPublic:PublicSchedule.selectAll().for(connectionId).toJSON(),shapeless:AskBuilder.forNode(connectionId).toJSON(),traversal:SessionOccurrence.select(p=>[p.session.select(s=>[s.title])]).toJSON(),
 named:PublicSchedule.selectAll().from('https://fixture.example/data/graph/sessions').toJSON(),union:PublicSchedule.selectAll().from(graphs.union).toJSON(),
 publicCreate:PublicSchedule.create({title:'Temporary mutation control',revision:'control'}).toJSON(),
 publicUpdate:PublicSchedule.update({title:'Updated mutation control'}).where(p=>p.equals({id:'https://fixture.example/mutation-control'})).toJSON(),
 publicDelete:PublicSchedule.delete('https://fixture.example/mutation-control').toJSON(),
 writes:[['createQuery',PublicSchedule.create({title:'unauthorized'}).withId(connectionId).toJSON()],['updateQuery',PublicSchedule.update({title:'unauthorized'}).where(p=>p.equals({id:connectionId})).toJSON()],['deleteQuery',PublicSchedule.delete(connectionId).toJSON()],['deleteQuery',PublicSchedule.deleteAll().toJSON()]],
 graphs:[DraftGraph.create({id:graphId}).withContent(graphContent).toGraphQuery(),DraftGraph.replaceContent(graphId,graphContent).toGraphQuery(),DraftGraph.patchContent(graphId,{insert:graphContent}).toGraphQuery(),DraftGraph.delete(graphId).toGraphQuery()]};
const codec=new ZoomPrivateCodec({activeKeyId:'fixture',readKey:()=>Buffer.from(config.codecKey,'hex')});
const seedRecipient=async({name,participant=false})=>runtime.runNative(worker,async c=>{
 const [occurrence]=await SessionOccurrence.selectAll().exec(ds);if(!occurrence)throw Error('Sync fixture first');
 const personId=participant?'https://fixture.example/person':'https://fixture.example/person/'+name;
 const id='https://fixture.example/registration/'+name;
 const identity={accountId:'fixture-account-person',personId,source:'account-email',providerEmail:'synthetic@example.invalid'};
 const operation={version:1,kind:'import',phase:'confirmed',ref:{connectionId,providerSessionId:'123456789'},scope:'occurrence',coverageKeys:['single'],identity,idempotencyKey:'fixture-'+name,beforeProviderIds:[]};
 await SessionRegistration.create({...scope,session:{id:occurrence.session.id},occurrence:{id:occurrence.id},accountId:'fixture-account-person',personId,revision:'registration-'+name,state:'approved',operationState:'ready',coverageScope:'occurrence',coveredOccurrenceIds:[occurrence.id],identityRoute:'account-email',privateIdentityReference:codec.seal(identity,id+'|identity'),providerRegistrantId:'provider-'+name,privateJoinReference:codec.seal('https://zoom.us/w/123456789?tk=synthetic-personal-token',id+'|join'),operationId:'fixture-'+name,encryptedOperation:codec.seal(operation,id+'|operation|fixture-'+name),replacedRegistrationId:''}).withId(id).exec(ds);
 await SessionReminderPolicy.create({...scope,connection:{id:connectionId},revision:'policy-r1',enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplateKey:'session.reminder',reminderTemplateVersion:'1',changeTemplateKey:'session.changed',changeTemplateVersion:'1',notifyChanges:true,lateGraceMinutes:5,expiryMinutesAfterStart:15}).withId('https://fixture.example/reminder-policy').exec(ds);
 await SessionAppPolicy.create({...scope,connection:{id:connectionId},allowedIdentityRoutes:['account-email'],defaultIdentityRoute:'account-email',joinEarlyMinutes:60,requireRecordingConsent:false,publication:'public'}).withId('https://fixture.example/app-policy').exec(ds);
 const destination=await c.channels.registerDestination(worker,{opaqueId:'destination-'+name,personId,channel:'email',privateReference:'fixture:'+name,verified:true,enabled:true,permission:'granted',locale:'en'});
 return {occurrenceId:occurrence.id,registrationId:id,destinationId:destination.id,personId};
});
const commands={
 preparationPause:()=>{preparationPause={armed:true,reached:false};return true;},
 preparationStatus:()=>({reached:preparationPause?.reached===true}),
 preparationRelease:()=>{const release=preparationPause?.release;preparationPause=undefined;release?.();return true;},
 projectionPause:()=>{if(projectionPause?.armed||projectionPause?.release)throw Error('Pause already active');projectionPause={armed:true,reached:false};return true;},
 projectionStatus:()=>({reached:projectionPause?.reached===true}),
 projectionRelease:()=>{const release=projectionPause?.release;projectionPause=undefined;release?.();return true;},
 projectionRaw:async()=>({sessions:await Session.select(p=>[p.revision,p.title]).exec(ds),occurrences:await SessionOccurrence.select(p=>[p.revision,p.startUtc]).exec(ds),checkpoints:await SessionSyncCheckpoint.select(p=>[p.state]).exec(ds)}),
 batch:()=>runtime.runNative(worker,c=>c.reader.read(worker)),
 transport:input=>{if(!['accepted','uncertain','blocked','not-sent'].includes(input))throw Error('Invalid synthetic mode');transportMode=input;return true;},
 sync:()=>runtime.runNative(worker,c=>c.services.sync.reconcile(worker,{connectionId,providerSessionId:'123456789'})),
 seedRecipient,
 registerParticipant:()=>runtime.runNative({...scope,actorId:config.issuer+'/participant'},async c=>{
  const ctx={...scope,actorId:config.issuer+'/participant'},[occurrence]=await SessionOccurrence.selectAll().exec(ds);
  await SessionAppPolicy.create({...scope,connection:{id:connectionId},allowedIdentityRoutes:['account-email'],defaultIdentityRoute:'account-email',joinEarlyMinutes:60,requireRecordingConsent:false,publication:'public'}).withId('https://fixture.example/app-policy').exec(ds);
  const result=await c.services.registration.register(ctx,{applicationId:scope.applicationId,occurrenceId:occurrence.id},{scope:'series',identityRoute:'account-email',idempotencyKey:'participant-current-writer'});
  if(result.state!=='approved')throw Error('Actual registration not approved: '+result.state);
  await SessionReminderPolicy.create({...scope,connection:{id:connectionId},revision:'policy-r1',enabled:true,offsetsMinutes:[30],channels:['email'],reminderTemplateKey:'session.reminder',reminderTemplateVersion:'1',changeTemplateKey:'session.changed',changeTemplateVersion:'1',notifyChanges:true,lateGraceMinutes:5,expiryMinutesAfterStart:15}).withId('https://fixture.example/reminder-policy').exec(ds);
  await c.channels.registerDestination(ctx,{opaqueId:'participant-actual',personId:'https://fixture.example/person',channel:'email',privateReference:'fixture:participant',verified:true,enabled:true,permission:'granted',locale:'en'});
  return {occurrenceId:occurrence.id,registrationId:result.registrationId};
 }),
 source:()=>runtime.runNative(worker,c=>c.source.read(worker,new Date().toISOString())),
 preview:input=>runtime.runNative(worker,c=>c.source.preview(worker,input)),
 dispatch:input=>runtime.runNative(worker,c=>c.dispatcher.dispatch(worker,input)),
 resolveDestination:input=>runtime.runNative(worker,c=>c.source.resolveDestination(worker,input)),
 preference:input=>runtime.runNative(worker,c=>c.channels.setPreference(worker,{...input,channel:'email',locale:'en',permissionReference:'fixture-policy'})),
 occurrence:input=>runtime.runNative(worker,()=>SessionOccurrence.update(input.values).where(p=>p.equals({id:input.id})).exec(ds)),
 current:input=>runtime.runNative(worker,c=>c.source.current(worker,input)),
 reconcile:()=>runtime.runNative(worker,c=>c.worker.reconcileNow()),
 history:()=>runtime.runNative(worker,async()=> (await DeliveryAttempt.selectAll().exec(ds)).map(r=>({id:r.id,key:r.idempotencyKey,state:r.state,operationId:r.operationId}))),
 policy:input=>runtime.runNative(worker,()=>SessionReminderPolicy.update(input).where(p=>p.equals({id:'https://fixture.example/reminder-policy'})).exec(ds)),
 destination:input=>runtime.runNative(worker,c=>c.channels.revokeDestination(worker,input)),
 prepare:input=>{if(correlations.size>=1000)throw Error('Fixture correlation capacity');correlations.set(input.key,Object.freeze({...input}));return true;},
 sentinels:async()=>Promise.all([ds,pub].map(async store=>createHash('sha256').update(JSON.stringify(await store.rawQuery('SELECT ?g ?s ?p ?o WHERE { { GRAPH ?g { ?s ?p ?o } } UNION { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o'))).digest('hex'))),
 privatePositive:async()=>({count:await SessionConnection.selectAll().count(ds),known:await SessionConnection.selectAll().for(connectionId).exists(ds)}),
 publicWriteControl:enabled=>{withAccess(pub,{read:()=>true,write:enabled?()=>true:'none',graph:'none'});return true;},
 publicMutationSeed:()=>PublicSchedule.create({title:'Mutation seed',revision:'control'}).withId('https://fixture.example/mutation-control').exec(pub),
 publicMutationRows:()=>PublicSchedule.selectAll().exec(pub),
 publicMutationCleanup:async()=>{for(const row of await PublicSchedule.selectAll().exec(pub))if(row.id!=='https://fixture.example/public-schedule')await PublicSchedule.delete(row.id).exec(pub);return true;},
 status:()=>({instance,connectionId,effects,active:active.size,tasks:runtime.components.services.tasks.started,worker:runtime.components.worker.running}),
 provider:input=>{providerState={...providerState,...input};return true;},
 allow:input=>{allowed=input;return true;},
 overview:()=>runtime.runNative(human,c=>c.services.organizer.overview(human)),
 graph:()=>runtime.runNative(worker,()=>SessionOccurrence.selectAll().exec(ds)),
 publish:input=>runtime.components.events.publish(worker,input),
 publishForeign:input=>runtime.components.events.publish({...worker,applicationId:'foreign-app'},input),
 publishBurst:input=>Promise.all(Array.from({length:20},(_,i)=>runtime.components.events.publish(worker,{...input,revision:'burst-'+i}))),
 stop:async()=>{await runtime.stop();alive=false;await new Promise(r=>server.close(r));return true;},
};
process.on('message',async message=>{try{if(!Object.hasOwn(commands,message.command))throw Error('Unknown fixture control');const value=await commands[message.command](message.input);process.send?.({id:message.id,value});if(message.command==='stop')process.exit(0);}catch(error){process.send?.({id:message.id,error:String(error)});}});
process.send?.({ready:true,instance,connectionId,hostRoutes:Object.keys(sessionHostRoutes),publicQuery:PublicSchedule.selectAll().toJSON(),privateQuery:SessionConnection.selectAll().toJSON(),queries});
