import assert from 'node:assert/strict';
import {startApp} from '../fixtures/is-host/supervisor.mjs';
export async function reminderRestartProof(run,storage,issuer,initial,replace){
 let app=initial;
 const restart=async(management=true)=>{const previous=app.ready.instance;await app.close();app=await startApp(run,storage,issuer,{management,delivery:true});replace(app);assert.notEqual(app.ready.instance,previous);};
 const now=new Date(Date.now()+30*60000-15000).toISOString();
 const phase=process.env.LINKED_IS_RESTART_PHASE??'all';assert.ok(['all','activation'].includes(phase));run.manifest.restartPhase=phase;
 if(phase==='all'){
 await run.check('actual-worker-accepted-history-survives-child-restart',async()=>{
  await app.control('provider',{start_time:now});await app.control('sync');
  const recipient=await app.control('seedRecipient',{name:'accepted'});
  assert.equal((await app.control('preview',recipient.occurrenceId)).total,1);
  assert.equal((await app.control('source')).length,1);
  await app.control('reconcile');assert.equal((await app.control('status')).effects.transport,1);
  assert.equal((await app.control('history'))[0].state,'accepted');
  await restart();await app.control('reconcile');assert.equal((await app.control('source')).length,0);
  assert.equal((await app.control('status')).effects.transport,0);
 });
 await run.check('actual-uncertain-history-survives-child-restart',async()=>{
  await app.control('transport','uncertain');await app.control('seedRecipient',{name:'uncertain'});await app.control('reconcile');
  assert.ok((await app.control('history')).some(r=>r.state==='uncertain'));
  assert.equal((await app.control('status')).effects.transport,1);
  await restart();await app.control('reconcile');assert.equal((await app.control('source')).length,0);assert.equal((await app.control('status')).effects.transport,0);
 });
 await run.check('actual-attempting-history-after-SIGKILL-no-duplicate',async()=>{
  await app.control('transport','blocked');await app.control('seedRecipient',{name:'attempting'});
  const pending=app.control('reconcile').catch(error=>String(error));
  const until=Date.now()+10000;while((await app.control('status')).effects.transport===0){if(Date.now()>until)throw Error('Transport marker deadline');await new Promise(r=>setTimeout(r,40));}
  assert.ok((await app.control('history')).some(r=>r.state==='attempting'));
  await assert.rejects(startApp(run,storage,issuer),/termination/);await app.kill();await pending;await restart();await app.control('reconcile');
  assert.equal((await app.control('source')).length,0);assert.equal((await app.control('status')).effects.transport,0);
 });
 }
 await run.check('management-off-denies-UI-but-sync-worker-and-personal-join-stay-live',async()=>{
  await app.control('provider',{start_time:now});await app.control('sync');const recipient=await app.control('registerParticipant');
  await restart(false);
  assert.equal((await app.authenticated('/sessions/runtime/organizer/overview')).status,403);
  assert.equal((await app.authenticated('/sessions/runtime/events',{mode:'collection'})).status,403);
  const status=await app.control('status');assert.equal(status.tasks,true);assert.equal(status.worker,true);
  const before=status.effects.provider;await app.control('provider',{start_time:now});await app.control('sync');assert.ok((await app.control('status')).effects.provider>before);
  const joined=await app.authenticated('/sessions/runtime/registration/resolveJoin',{ref:{applicationId:'fixture-app',occurrenceId:recipient.occurrenceId}},{actor:'participant'});
  assert.equal(joined.status,200,await joined.clone().text());assert.equal((await joined.json()).ok,true);
  await app.control('reconcile');assert.equal((await app.control('status')).effects.transport,1);
 });
 await run.check('real-known-no-send-retry-is-process-local-and-new-recipient-sends',async()=>{
  const seed=await app.control('seedRecipient',{name:'known-no-send'}),inputs=await app.control('source'),input=inputs.find(v=>v.recipientId===seed.personId);assert.ok(input);
  const before=(await app.control('status')).effects.transport;await app.control('transport','not-sent');await app.control('dispatch',input);
  assert.equal((await app.control('status')).effects.transport,before);assert.ok((await app.control('history')).some(r=>r.state==='failed'));
  const digest=await app.control('sentinels');assert.ok((await app.control('preview',seed.occurrenceId)).total>0);assert.deepEqual(await app.control('sentinels'),digest);assert.equal((await app.control('status')).effects.transport,before);
  await app.control('transport','accepted');assert.equal((await app.control('dispatch',input)).outcome,'accepted');assert.equal((await app.control('status')).effects.transport,before+1);
  const second=await app.control('seedRecipient',{name:'no-send-restart'}),pending=(await app.control('source')).find(v=>v.recipientId===second.personId);await app.control('transport','not-sent');await app.control('dispatch',pending);
  await restart(false);assert.equal((await app.control('preview',second.occurrenceId)).total,0);await app.control('reconcile');assert.equal((await app.control('status')).effects.transport,0);
  const fresh=await app.control('seedRecipient',{name:'new-after-restart'});await app.control('reconcile');assert.equal((await app.control('status')).effects.transport,1);assert.ok((await app.control('history')).filter(r=>r.state==='accepted').length>=3);
 });
 await run.check('actual-partial-S3-write-blocks-S5-until-coherent-completion',async()=>{
  await app.control('source');const before=await app.control('batch');
  await app.control('projectionPause');await app.control('provider',{start_time:new Date(Date.parse(now)+60000).toISOString()});
  const sync=app.control('sync');let syncError;sync.catch(e=>{syncError=e;});
  const until=Date.now()+10000;while(!(await app.control('projectionStatus')).reached){if(syncError)throw syncError;if(Date.now()>until)throw Error('Projection pause deadline');await new Promise(r=>setTimeout(r,25));}
  const partial=await app.control('projectionRaw');assert.ok(partial.checkpoints.some(c=>c.state==='syncing'));assert.notEqual(partial.sessions[0].revision,partial.occurrences[0].revision);
  const raw=await app.control('graph');assert.notEqual(raw[0].revision,before.snapshots[0].occurrence.revision);
  let complete=false;const reading=app.control('batch').then(value=>{complete=true;return value;});
  await new Promise(r=>setTimeout(r,200));assert.equal(complete,false,'S5 read crossed partial S3 commit');
  await app.control('projectionRelease');await sync;const after=await reading;
  assert.ok(after.snapshots.every(s=>s.scheduleComplete&&s.occurrence.revision===raw[0].revision));
  const inputs=await app.control('source'),again=await app.control('source');assert.deepEqual(again,inputs);
  const occurrence=raw[0].id,digest=await app.control('sentinels'),effects=(await app.control('status')).effects.transport;assert.equal((await app.control('preview',occurrence)).total,inputs.length);assert.deepEqual(await app.control('sentinels'),digest);assert.equal((await app.control('status')).effects.transport,effects);assert.ok(inputs.length>0);
  for(const input of inputs){assert.deepEqual(await app.control('current',input),input);assert.ok(await app.control('resolveDestination',input));}
  await app.control('policy',{enabled:false});assert.equal((await app.control('preview',occurrence)).total,0);assert.equal((await app.control('source')).length,0);assert.equal(await app.control('current',inputs[0]),null);assert.equal(await app.control('resolveDestination',inputs[0]),null);
  await app.control('policy',{enabled:true});assert.ok((await app.control('preview',occurrence)).total>0);
 });
 await run.check('actual-adapter-final-guard-refuses-policy-drift-after-preparation',async()=>{
  const seed=await app.control('seedRecipient',{name:'late-guard'}),input=(await app.control('source')).find(v=>v.recipientId===seed.personId);assert.ok(input);
  const before=(await app.control('status')).effects.transport;await app.control('preparationPause');
  const dispatch=app.control('dispatch',input);let failure;dispatch.catch(e=>{failure=e;});
  const until=Date.now()+10000;while(!(await app.control('preparationStatus')).reached){if(failure)throw failure;if(Date.now()>until)throw Error('Preparation pause deadline');await new Promise(r=>setTimeout(r,25));}
  await app.control('preference',{personId:seed.personId,enabled:false});await app.control('preparationRelease');assert.equal((await dispatch).outcome,'failed');
  assert.equal((await app.control('status')).effects.transport,before);assert.equal(await app.control('current',input),null);
  await app.control('preference',{personId:seed.personId,enabled:true});assert.ok(await app.control('current',input));
 });
 await run.check('actual-current-destination-optout-cancel-reschedule-and-expiry-refuse',async()=>{
  const inputs=await app.control('source'),input=inputs[0];assert.ok(input);const before=(await app.control('status')).effects.transport;
  await app.control('preference',{personId:input.recipientId,enabled:false});assert.equal(await app.control('current',input),null);assert.equal(await app.control('resolveDestination',input),null);assert.equal((await app.control('dispatch',input)).state,'skipped');
  await app.control('preference',{personId:input.recipientId,enabled:true});assert.ok(await app.control('current',input));
  await app.control('destination',input.destinationId);assert.equal(await app.control('current',input),null);assert.equal((await app.control('dispatch',input)).state,'skipped');
  const remaining=(await app.control('source')).find(v=>v.recipientId!==input.recipientId);assert.ok(remaining);
  await app.control('occurrence',{id:remaining.source.id,values:{state:'cancelled'}});assert.equal(await app.control('current',remaining),null);assert.equal((await app.control('dispatch',remaining)).state,'skipped');
  await app.control('occurrence',{id:remaining.source.id,values:{state:'scheduled'}});assert.ok(await app.control('current',remaining));
  await app.control('provider',{start_time:new Date(Date.parse(now)+120000).toISOString()});await app.control('sync');assert.equal(await app.control('current',remaining),null);assert.equal((await app.control('dispatch',remaining)).state,'skipped');
  await app.control('policy',{notifyChanges:false});await app.control('provider',{start_time:new Date(Date.now()-7200000).toISOString()});await app.control('sync');
  assert.equal((await app.control('source')).length,0);assert.equal((await app.control('preview',remaining.source.id)).total,0);assert.equal((await app.control('dispatch',remaining)).state,'skipped');assert.equal((await app.control('status')).effects.transport,before);
 });
 return app;
}
