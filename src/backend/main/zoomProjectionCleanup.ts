import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {
  Attendance,Recording,RegistrationGuard,RegistrationIdentityPreview,RegistrationProviderBinding,RegistrationRevision,
  Session,SessionConnection,SessionInstance,SessionOccurrence,SessionRegistration,SessionReminderAudience,SessionReminderRevision,SessionReminderSource,
  SessionSyncCheckpoint,
} from '../../shapes/models.js';
import {SessionMainAccessError,identifier,mainScope} from './context.js';

const batchSize=128;

type ScopedRow={
  id:string;organizationId:string;applicationId:string;environmentId:string;branchId:string;
  connection?:{id?:string}|null;session?:{id?:string}|null;occurrence?:{id?:string}|null;
  instance?:{id?:string}|null;registration?:{id?:string}|null;
  providerSessionId?:string;connectionId?:string;
};

function unconfirmed():never{throw new Error('Zoom projection cleanup unconfirmed');}
function linked(value:unknown):string|undefined{
  if(typeof value!=='object'||value===null||Array.isArray(value))return undefined;
  const id=Reflect.get(value,'id');
  return typeof id==='string'&&id.trim()?id:undefined;
}
function owned(ctx:AuthorizedMainContext,row:ScopedRow):void{
  if(typeof row.id!=='string'||!row.id.trim()||row.organizationId!==ctx.organizationId||row.applicationId!==ctx.applicationId||
    row.environmentId!==ctx.environmentId||row.branchId!==ctx.branchId)throw new SessionMainAccessError();
}
async function rowsFrom(result:PromiseLike<unknown>):Promise<ScopedRow[]>{
  const rows=await result;
  if(!Array.isArray(rows))unconfirmed();
  return rows.flatMap(row=>{
    if(typeof row!=='object'||row===null||Array.isArray(row))unconfirmed();
    return [row as ScopedRow];
  });
}
async function forIds(ids:readonly string[],run:(chunk:{id:string}[])=>PromiseLike<unknown>):Promise<void>{
  if(ids.length===0)return;
  for(let index=0;index<ids.length;index+=batchSize){
    const chunk=ids.slice(index,index+batchSize).map(id=>({id}));
    if(chunk.length===0)continue;
    await run(chunk);
  }
}
async function loadByIds(ids:readonly string[],load:(chunk:{id:string}[])=>PromiseLike<unknown>):Promise<ScopedRow[]>{
  if(ids.length===0)return [];
  const found:ScopedRow[]=[];
  for(let index=0;index<ids.length;index+=batchSize){
    const chunk=ids.slice(index,index+batchSize).map(id=>({id}));
    if(chunk.length===0)continue;
    found.push(...await rowsFrom(load(chunk)));
  }
  return found;
}
async function expectIdsGone(ids:readonly string[],load:(chunk:{id:string}[])=>PromiseLike<unknown>):Promise<void>{
  if(ids.length===0)return;
  for(let index=0;index<ids.length;index+=batchSize){
    const chunk=ids.slice(index,index+batchSize).map(id=>({id}));
    if(chunk.length===0)continue;
    const rows=await rowsFrom(load(chunk));
    if(rows.length>0)unconfirmed();
  }
}
function provenIds(ctx:AuthorizedMainContext,rows:readonly ScopedRow[],accept:(row:ScopedRow)=>boolean):string[]{
  const ids=new Set<string>();
  for(const row of rows){
    owned(ctx,row);
    if(!accept(row))unconfirmed();
    ids.add(row.id);
  }
  return [...ids];
}

/** Deletes a disconnected Zoom connection's imported data while keeping organizer settings. */
export async function cleanupZoomProjections(ctx:AuthorizedMainContext,dataset:IDataset,connectionId:string):Promise<void>{
  const selectedConnection=identifier(connectionId);
  if(ctx.branchId!=='main')throw new SessionMainAccessError();
  const connection=await SessionConnection.selectAll().where(p=>p.equals({id:selectedConnection}).and(mainScope(p,ctx))).one().exec(dataset);
  if(!connection||connection.id!==selectedConnection||connection.providerKind!=='zoom'||connection.health!=='disconnected'){
    throw new SessionMainAccessError();
  }
  owned(ctx,connection);
  const sessionRows=await rowsFrom(Session.selectAll().where(p=>mainScope(p,ctx).and(p.connection.equals({id:selectedConnection}))
    .and(p.providerSessionId.isDefined()).and(p.providerSessionId.notEquals(''))).exec(dataset));
  const sessionIds=provenIds(ctx,sessionRows,row=>linked(row.connection)===selectedConnection&&Boolean(row.providerSessionId?.trim()));
  const sessionIdSet=new Set(sessionIds);
  const occurrenceRows=await loadByIds(sessionIds,chunk=>SessionOccurrence.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  const occurrenceIds=provenIds(ctx,occurrenceRows,row=>sessionIdSet.has(linked(row.session)??''));
  const occurrenceIdSet=new Set(occurrenceIds);
  const instanceRows=await loadByIds(occurrenceIds,chunk=>SessionInstance.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));
  const instanceIds=provenIds(ctx,instanceRows,row=>occurrenceIdSet.has(linked(row.occurrence)??''));
  const instanceIdSet=new Set(instanceIds);
  const registrationRows=await loadByIds(sessionIds,chunk=>SessionRegistration.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  const registrationIds=provenIds(ctx,registrationRows,row=>sessionIdSet.has(linked(row.session)??''));
  const registrationIdSet=new Set(registrationIds);
  const attendanceByInstance=await loadByIds(instanceIds,chunk=>Attendance.selectAll().where(p=>mainScope(p,ctx).and(p.instance.oneOf(chunk))).exec(dataset));
  const attendanceByRegistration=await loadByIds(registrationIds,chunk=>Attendance.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  const attendanceIds=provenIds(ctx,[...attendanceByInstance,...attendanceByRegistration],row=>{
    const instanceId=linked(row.instance),registrationId=linked(row.registration);
    const instanceOwned=instanceId!==undefined&&instanceIdSet.has(instanceId);
    const registrationOwned=registrationId!==undefined&&registrationIdSet.has(registrationId);
    return (instanceOwned&&registrationId===undefined)||(registrationOwned&&instanceId===undefined)||(instanceOwned&&registrationOwned);
  });
  const recordingRows=await loadByIds(instanceIds,chunk=>Recording.selectAll().where(p=>mainScope(p,ctx).and(p.instance.oneOf(chunk))).exec(dataset));
  const recordingIds=provenIds(ctx,recordingRows,row=>instanceIdSet.has(linked(row.instance)??''));
  const previewRows=await loadByIds(registrationIds,chunk=>RegistrationIdentityPreview.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  const previewIds=provenIds(ctx,previewRows,row=>registrationIdSet.has(linked(row.registration)??''));
  const revisionRows=await loadByIds(registrationIds,chunk=>RegistrationRevision.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  const registrationRevisionIds=provenIds(ctx,revisionRows,row=>registrationIdSet.has(linked(row.registration)??''));
  const bindings=()=>RegistrationProviderBinding.selectAll().where(p=>mainScope(p,ctx)
    .and(p.connectionId.equals(selectedConnection))).exec(dataset);
  const bindingIds=provenIds(ctx,await rowsFrom(bindings()),row=>row.connectionId===selectedConnection);
  const guardRows=await loadByIds(sessionIds,chunk=>RegistrationGuard.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  const guardIds=provenIds(ctx,guardRows,row=>sessionIdSet.has(linked(row.session)??''));
  const sourceRows=await loadByIds(occurrenceIds,chunk=>SessionReminderSource.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));
  const sourceIds=provenIds(ctx,sourceRows,row=>occurrenceIdSet.has(linked(row.occurrence)??''));
  const reminderRevisionRows=await loadByIds(occurrenceIds,chunk=>SessionReminderRevision.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));
  const reminderRevisionIds=provenIds(ctx,reminderRevisionRows,row=>occurrenceIdSet.has(linked(row.occurrence)??''));
  // Sync may save a retry checkpoint before the meeting first projects.
  const checkpoints=()=>SessionSyncCheckpoint.selectAll().where(p=>mainScope(p,ctx)
    .and(p.connection.equals({id:selectedConnection}))).exec(dataset);
  const checkpointIds=provenIds(ctx,await rowsFrom(checkpoints()),row=>linked(row.connection)===selectedConnection);

  await forIds(attendanceIds,chunk=>Attendance.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(instanceIds,chunk=>Attendance.selectAll().where(p=>mainScope(p,ctx).and(p.instance.oneOf(chunk))).exec(dataset));
  await expectIdsGone(registrationIds,chunk=>Attendance.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  await forIds(recordingIds,chunk=>Recording.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(instanceIds,chunk=>Recording.selectAll().where(p=>mainScope(p,ctx).and(p.instance.oneOf(chunk))).exec(dataset));
  await forIds(previewIds,chunk=>RegistrationIdentityPreview.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(registrationIds,chunk=>RegistrationIdentityPreview.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  await forIds(registrationRevisionIds,chunk=>RegistrationRevision.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(registrationIds,chunk=>RegistrationRevision.selectAll().where(p=>mainScope(p,ctx).and(p.registration.oneOf(chunk))).exec(dataset));
  await forIds(bindingIds,chunk=>RegistrationProviderBinding.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  if((await rowsFrom(bindings())).length)unconfirmed();


  await forIds(registrationIds,chunk=>SessionRegistration.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(sessionIds,chunk=>SessionRegistration.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  await forIds(guardIds,chunk=>RegistrationGuard.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(sessionIds,chunk=>RegistrationGuard.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  await forIds(instanceIds,chunk=>SessionInstance.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(occurrenceIds,chunk=>SessionInstance.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));

  await forIds(sourceIds,chunk=>SessionReminderSource.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(occurrenceIds,chunk=>SessionReminderSource.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));
  await forIds(reminderRevisionIds,chunk=>SessionReminderRevision.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(occurrenceIds,chunk=>SessionReminderRevision.selectAll().where(p=>mainScope(p,ctx).and(p.occurrence.oneOf(chunk))).exec(dataset));

  await forIds(occurrenceIds,chunk=>SessionOccurrence.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(sessionIds,chunk=>SessionOccurrence.selectAll().where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  await forIds(checkpointIds,chunk=>SessionSyncCheckpoint.deleteWhere(p=>mainScope(p,ctx).and(p.oneOf(chunk))).exec(dataset));
  if((await rowsFrom(checkpoints())).length)unconfirmed();

  // Keep the organizer's audience choice while clearing registry refresh evidence.
  await forIds(sessionIds,chunk=>SessionReminderAudience.update({health:'stale',coverageRevision:'',
    registryRefreshEvidence:'',registryRefreshEpoch:''})
    .where(p=>mainScope(p,ctx).and(p.session.oneOf(chunk))).exec(dataset));
  const audiences=await loadByIds(sessionIds,chunk=>SessionReminderAudience.selectAll().where(p=>mainScope(p,ctx)
    .and(p.session.oneOf(chunk))).exec(dataset));
  for(const audience of audiences){
    owned(ctx,audience);
    if(!sessionIdSet.has(linked(audience.session)??'')||Reflect.get(audience,'registryRefreshEvidence')||
      Reflect.get(audience,'coverageRevision')||Reflect.get(audience,'registryRefreshEpoch'))unconfirmed();
  }

  await forIds(sessionIds,chunk=>Session.deleteWhere(p=>mainScope(p,ctx).and(p.connection.equals({id:selectedConnection})).and(p.oneOf(chunk))).exec(dataset));
  await expectIdsGone(sessionIds,chunk=>Session.selectAll().where(p=>mainScope(p,ctx).and(p.connection.equals({id:selectedConnection})).and(p.oneOf(chunk))).exec(dataset));
}
