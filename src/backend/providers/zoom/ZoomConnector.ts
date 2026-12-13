import {createHash,randomUUID} from 'node:crypto';
import type {RuntimeContext,Page} from '@linked.cm/notifications';
import {parseInstant,assertTimeZone} from '@linked.cm/notifications/models';
import type {SessionProvider,ProviderSessionRef,ProviderSnapshot,ProviderOperation,ProviderSessionSummary,
  SessionDraft,SessionEdit,EditScope,ProviderRegistration,ProviderRegistrationInput,ProviderRegistrationRef,
  ProviderInstanceRef,AttendancePage,RecordingPage,RegistrationState,SeriesOccurrenceWindow} from '../../../contracts/provider.js';
import type {ZoomSettingsV1} from './ZoomSettingsV1.js';
import {ZoomHttp,ZoomApiError,ZoomTransportUncertain,record,text,items,identifier,instancePath,participantInstancePath} from './ZoomHttp.js';

import {normalizeEmail} from '../../registration/values.js';
import {validateZoomSettings} from './validateZoomSettings.js';
import {snapshotZoomInput} from './snapshotZoomInput.js';

export class ZoomObservedConflict extends Error {
  constructor(readonly currentRevision:string){super('Zoom session changed; review the current schedule');this.name='ZoomObservedConflict';}
}
const end=(start:string,duration:unknown)=>{
  if(typeof duration!=='number'||!Number.isFinite(duration)||duration<0)throw new TypeError('Invalid Zoom duration');
  return new Date(parseInstant(start).getTime()+duration*60_000).toISOString();
};
const safeSettings=(raw:unknown):Readonly<Record<string,unknown>>=>{
  const source=raw?record(raw):{};
  const allowed=['approval_type','registration_type','meeting_authentication','authentication_option','waiting_room',
    'join_before_host','mute_upon_entry','host_video','participant_video','auto_recording',
    'registrants_email_notification','registrants_confirmation_email'];
  return Object.fromEntries(allowed.filter(key=>source[key]!==undefined).map(key=>[key,source[key]]));
};
export function zoomSnapshot(ref:ProviderSessionRef,raw:unknown):ProviderSnapshot {
  const meeting=record(raw);
  if(identifier(meeting.id)!==ref.providerSessionId)throw new TypeError('Zoom returned a different meeting');
  if(![2,3,8].includes(Number(meeting.type)))throw new TypeError('Unsupported Zoom meeting type');
  const occurrences=meeting.occurrences===undefined?[]:items(meeting.occurrences).map(o=>({
    providerOccurrenceId:identifier(o.occurrence_id),startUtc:parseInstant(text(o.start_time)).toISOString(),
    endUtc:end(text(o.start_time),o.duration),cancelled:o.status==='deleted',
  })).sort((a,b)=>a.providerOccurrenceId.localeCompare(b.providerOccurrenceId));
  if(new Set(occurrences.map(row=>row.providerOccurrenceId)).size!==occurrences.length){
    throw new TypeError('Zoom returned duplicate occurrence IDs');
  }
  // No-fixed-time series have no invented start. They require an occurrence chosen
  // by the app before reminders can be scheduled; listing/import discovery still works.
  const start=meeting.start_time===undefined?occurrences.find(o=>!o.cancelled)?.startUtc:text(meeting.start_time);
  if(!start)throw new TypeError('Zoom has no scheduled occurrence; choose a scheduled meeting');
  const timezone=assertTimeZone(text(meeting.timezone));
  const common={title:text(meeting.topic),...(typeof meeting.agenda==='string'?{description:meeting.agenda}:{}),
    kind:'meeting' as const,startUtc:parseInstant(start).toISOString(),
    endUtc:meeting.duration===undefined?occurrences.find(o=>!o.cancelled)!.endUtc:end(start,meeting.duration),timezone};
  const settings={...safeSettings(meeting.settings),meetingType:meeting.type,
    ...(meeting.recurrence?{recurrence:meeting.recurrence}:{})};
  // Join/start URLs, tokens, passcodes and personal registrant fields are never snapshots.
  const content={ref:{connectionId:ref.connectionId,providerSessionId:ref.providerSessionId,
    ...(ref.providerOccurrenceId?{providerOccurrenceId:ref.providerOccurrenceId}:{})},common,
    cancelled:meeting.status==='deleted',occurrences,settings};
  return {...content,revision:createHash('sha256').update(JSON.stringify({content,providerSettings:meeting.settings??{}})).digest('hex')};
}
function query(path:string,params:Record<string,string|undefined>):string {
  const values=new URLSearchParams(Object.entries(params).filter((p):p is [string,string]=>p[1]!==undefined));
  return path+(values.size?'?'+values.toString():'');
}
function zoomStart(value:string):string {
  const instant=parseInstant(value);
  // Zoom's documented start_time is yyyy-MM-ddTHH:mm:ssZ. A .000Z form is parsed as local time.
  if(/\.\d*[1-9]\d*Z$/.test(value))throw new TypeError('Zoom start_time requires whole UTC seconds');
  return instant.toISOString().slice(0,19)+'Z';
}
function writeFields(common:SessionEdit<ZoomSettingsV1>['common'],settings?:Partial<ZoomSettingsV1>) {
  if(settings!==undefined)validateZoomSettings(settings,true);
  const result:Record<string,unknown>={};
  if(common.title!==undefined)result.topic=common.title;
  if(common.description!==undefined)result.agenda=common.description;
  if(common.timezone!==undefined)result.timezone=assertTimeZone(common.timezone);
  if(common.startUtc!==undefined)result.start_time=zoomStart(common.startUtc);
  if(common.endUtc!==undefined) {
    if(!common.startUtc)throw new TypeError('Both start and end are required for a duration edit');
    const minutes=(parseInstant(common.endUtc).getTime()-parseInstant(common.startUtc).getTime())/60_000;
    if(!Number.isInteger(minutes)||minutes<1)throw new TypeError('Zoom duration must be whole positive minutes');
    result.duration=minutes;
  }
  if(common.kind&&common.kind!=='meeting')throw new TypeError('Webinar capability is not enabled');
  if(settings?.version!==undefined&&settings.version!==1)throw new TypeError('Unsupported Zoom settings version');
  if(settings?.settings)result.settings={...settings.settings};
  if(settings?.recurrence)result.recurrence=settings.recurrence;
  if(settings?.type!==undefined)result.type=settings.type;
  return result;
}
function intendedMatches(snapshot:ProviderSnapshot,edit:SessionEdit<ZoomSettingsV1>,privateSettings:Record<string,unknown>):boolean {
  const common=edit.common;
  for(const key of ['title','description','timezone','kind'] as const)if(common[key]!==undefined&&snapshot.common[key]!==common[key])return false;
  for(const key of ['startUtc','endUtc'] as const)if(common[key]!==undefined&&snapshot.common[key]!==parseInstant(common[key]).toISOString())return false;
  for(const[key,value]of Object.entries(edit.providerSettings?.settings??{}))if(JSON.stringify(privateSettings[key])!==JSON.stringify(value))return false;
  if(edit.providerSettings?.recurrence&&!matchesRecurrence(snapshot.settings.recurrence,edit.providerSettings.recurrence))return false;
  if(edit.providerSettings?.type!==undefined && snapshot.settings.meetingType!==edit.providerSettings.type)return false;
  return true;
}

function matchesRecurrence(observed:unknown,expected:NonNullable<ZoomSettingsV1['recurrence']>):boolean {
  if(!observed)return false;
  const actual=record(observed);
  return Object.entries(expected).every(([key,value])=>actual[key]===value);
}

function occurrenceReadbackMatches(snapshot:ProviderSnapshot,edit:SessionEdit<ZoomSettingsV1>,reportedId:unknown):boolean {
  const id=snapshot.ref.providerOccurrenceId;
  if(id&&reportedId!==undefined&&identifier(reportedId)!==id)return false;
  if(!id||!snapshot.occurrences.length)return true;
  const occurrence=snapshot.occurrences.find(row=>row.providerOccurrenceId===id);
  return occurrence!==undefined&&!occurrence.cancelled&&
    (edit.common.startUtc===undefined||occurrence.startUtc===parseInstant(edit.common.startUtc).toISOString())&&
    (edit.common.endUtc===undefined||occurrence.endUtc===parseInstant(edit.common.endUtc).toISOString());
}

function occurrenceWindows(windows:readonly SeriesOccurrenceWindow[]):string[] {
  const ordered=windows.map(({startUtc,endUtc})=>{
    const start=parseInstant(startUtc),finish=parseInstant(endUtc);
    if(finish<=start)throw new TypeError('Invalid series occurrence window');
    return start.toISOString()+'/'+finish.toISOString();
  }).sort();
  if(new Set(ordered).size!==ordered.length)throw new TypeError('Duplicate series occurrence window');
  return ordered;
}

function changesFixedSeries(before:ProviderSnapshot,edit:SessionEdit<ZoomSettingsV1>):boolean {
  if(edit.scope!=='series'||Number(edit.providerSettings?.type??before.settings.meetingType)!==8)return false;
  return (['startUtc','endUtc'] as const).some(field=>{
    const requested=edit.common[field];
    return requested!==undefined&&parseInstant(requested).toISOString()!==before.common[field];
  })||(edit.common.timezone!==undefined&&edit.common.timezone!==before.common.timezone)||
    (edit.providerSettings?.recurrence!==undefined&&!matchesRecurrence(before.settings.recurrence,edit.providerSettings.recurrence))||
    Number(before.settings.meetingType)!==8;
}

function seriesReadbackMatches(snapshot:ProviderSnapshot,expected:readonly string[]):boolean {
  const active=snapshot.occurrences.filter(row=>!row.cancelled);
  if(active.length!==expected.length)return false;
  return occurrenceWindows(active).every((window,index)=>window===expected[index]);
}
/** @deprecated Broad backend context until S3 main-only service admission. */
export class ZoomConnector implements SessionProvider<ZoomSettingsV1,RuntimeContext> {
  readonly kind='zoom';
  readonly capabilities={sessionKinds:['meeting'] as Array<'meeting'|'webinar'>,create:true,import:true,registration:true,
    personalJoinLinks:true,attendance:true,recordings:true,breakoutPreassign:true,hostSurface:false};
  constructor(readonly http:ZoomHttp){}
  async listImportable(ctx:RuntimeContext,connectionId:string,cursor?:string):Promise<Page<ProviderSessionSummary>> {
    const grant=await this.http.access.token(ctx,connectionId);
    const page=record(await this.http.request(ctx,connectionId,query('/users/'+encodeURIComponent(grant.hostUserId)+'/meetings',{
      type:'scheduled',next_page_token:cursor,
    })));
    return {items:items(page.meetings).map(m=>({ref:{connectionId,providerSessionId:identifier(m.id)},title:text(m.topic),kind:'meeting'})),
      ...(page.next_page_token?{nextCursor:text(page.next_page_token)}:{})};
  }
  async read(ctx:RuntimeContext,ref:ProviderSessionRef):Promise<ProviderSnapshot> {
    return zoomSnapshot(ref,await this.http.request(ctx,ref.connectionId,query('/meetings/'+encodeURIComponent(ref.providerSessionId),{
      occurrence_id:ref.providerOccurrenceId,show_previous_occurrences:'true',
    })));
  }
  async create(ctx:RuntimeContext,draft:SessionDraft<ZoomSettingsV1>):Promise<ProviderOperation<ProviderSnapshot>> {
    validateZoomSettings(draft.providerSettings,true,true);
    const grant=await this.http.access.token(ctx,draft.connectionId);
    if(draft.providerSettings.hostUserId!==grant.hostUserId)throw new Error('Zoom host is outside the connection grant');
    const body={...writeFields(draft.common,draft.providerSettings),type:draft.providerSettings.type??2};
    let created=false;
    try {
      const received=await this.http.request(ctx,draft.connectionId,'/users/'+encodeURIComponent(grant.hostUserId)+'/meetings','POST',{
        ...body,
      });
      created=true;
      const raw=record(received);
      const ref={connectionId:draft.connectionId,providerSessionId:identifier(raw.id)};
      return {state:'confirmed',value:zoomSnapshot(ref,raw)};
    }catch(error){if(created||error instanceof ZoomTransportUncertain)return {state:'uncertain',operationId:randomUUID()};throw error;}
  }
  async update(ctx:RuntimeContext,ref:ProviderSessionRef,input:SessionEdit<ZoomSettingsV1>):Promise<ProviderOperation<ProviderSnapshot>> {
    const edit=snapshotZoomInput(input);
    if(edit.scope==='occurrence'&&!ref.providerOccurrenceId)throw new TypeError('Occurrence edit requires the provider occurrence ID');
    if(edit.expectedRevisionScope!==undefined&&edit.expectedRevisionScope!=='series')throw new TypeError('Invalid expected revision scope');
    const series:ProviderSessionRef={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId};
    const seriesRevisionForOccurrence=edit.scope==='occurrence'&&edit.expectedRevisionScope==='series';
    const before=await this.read(ctx,edit.scope==='series'||seriesRevisionForOccurrence?series:ref);
    if(before.cancelled||before.revision!==edit.expectedRevision)throw new ZoomObservedConflict(before.revision);
    // A projection without dates also uses "single" for an incomplete recurring response.
    const oneOff=seriesRevisionForOccurrence&&ref.providerOccurrenceId==='single'&&
      Number(before.settings.meetingType)===2&&!before.occurrences.length&&!before.cancelled;
    if(seriesRevisionForOccurrence&&!oneOff&&!before.occurrences.some(occurrence=>
      occurrence.providerOccurrenceId===ref.providerOccurrenceId&&!occurrence.cancelled))throw new ZoomObservedConflict(before.revision);
    const target=edit.scope==='series'||oneOff?series:ref;
    const body=writeFields(edit.common,edit.providerSettings);
    if(target.providerOccurrenceId&&(body.topic!==undefined||body.recurrence!==undefined||body.type!==undefined)) {
      throw new TypeError('Zoom occurrence edit does not support series title or recurrence changes');
    }
    const changesSchedule=changesFixedSeries(before,edit);
    if(changesSchedule&&(!Array.isArray(edit.expectedOccurrences)||!edit.expectedOccurrences.length)){
      throw new TypeError('A fixed-time series edit requires all expected occurrence windows');
    }
    if(edit.expectedOccurrences!==undefined&&(!changesSchedule||!Array.isArray(edit.expectedOccurrences))){
      throw new TypeError('Expected occurrence windows require a fixed-time series schedule edit');
    }
    const expected=edit.expectedOccurrences===undefined?undefined:occurrenceWindows(edit.expectedOccurrences);
    let updated=false;
    try {
      await this.http.request(ctx,ref.connectionId,query('/meetings/'+encodeURIComponent(ref.providerSessionId),{
        occurrence_id:target.providerOccurrenceId,
      }),'PATCH',body);
      updated=true;
      const raw=record(await this.http.request(ctx,target.connectionId,query('/meetings/'+encodeURIComponent(target.providerSessionId),{
        occurrence_id:target.providerOccurrenceId,show_previous_occurrences:'true',
      })));
      const after=zoomSnapshot(target,raw);
      if(after.cancelled||!occurrenceReadbackMatches(after,edit,raw.occurrence_id)){
        return {state:'uncertain',operationId:randomUUID()};
      }
      if(expected&&!seriesReadbackMatches(after,expected))return {state:'uncertain',operationId:randomUUID()};
      if(!intendedMatches(after,edit,raw.settings?record(raw.settings):{}))throw new ZoomObservedConflict(after.revision);
      return {state:'confirmed',value:after};
    }catch(error){
      if(error instanceof ZoomObservedConflict)throw error;
      if(updated||error instanceof ZoomTransportUncertain)return {state:'uncertain',operationId:randomUUID()};throw error;
    }
  }
  async cancel(ctx:RuntimeContext,ref:ProviderSessionRef,scope:EditScope):Promise<ProviderOperation<ProviderSnapshot>> {
    if(scope==='occurrence'&&!ref.providerOccurrenceId)throw new TypeError('Cancellation requires the occurrence ID');
    const target=scope==='series'?{connectionId:ref.connectionId,providerSessionId:ref.providerSessionId}:ref;
    const before=await this.read(ctx,target);
    try {
      await this.http.request(ctx,ref.connectionId,query('/meetings/'+encodeURIComponent(ref.providerSessionId),{
        occurrence_id:scope==='occurrence'?ref.providerOccurrenceId:undefined,
        schedule_for_reminder:'false',cancel_meeting_reminder:'false',
      }),'DELETE');
      return {state:'confirmed',value:{...before,cancelled:true,revision:'cancelled:'+before.revision}};
    }catch(error){if(error instanceof ZoomTransportUncertain)return {state:'uncertain',operationId:randomUUID()};throw error;}
  }
  async listRegistrants(ctx:RuntimeContext,ref:ProviderSessionRef,cursor?:string):Promise<Page<ProviderRegistration>> {
    const statuses=['approved','pending','denied'] as const;
    const owner=JSON.stringify([ref.connectionId,ref.providerSessionId,ref.providerOccurrenceId??'']);
    let stage=0,token:string|undefined;
    if(cursor){
      const decoded=record(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')));
      if(decoded.owner!==owner||typeof decoded.stage!=='number'||!Number.isInteger(decoded.stage)||decoded.stage<0||decoded.stage>2)throw new TypeError('Invalid registrant cursor');
      stage=decoded.stage;token=decoded.token===undefined?undefined:text(decoded.token);
    }
    const page=record(await this.http.request(ctx,ref.connectionId,query('/meetings/'+encodeURIComponent(ref.providerSessionId)+'/registrants',{
      occurrence_id:ref.providerOccurrenceId,next_page_token:token,status:statuses[stage],
    })));
    const next=page.next_page_token?{owner,stage,token:text(page.next_page_token)}:stage<2?{owner,stage:stage+1}:undefined;
    return {items:items(page.registrants).map(r=>this.registration(ref,r)),
      ...(next?{nextCursor:Buffer.from(JSON.stringify(next)).toString('base64url')}:{})};
  }
  private registration(ref:ProviderSessionRef,r:Record<string,unknown>,fallbackEmail?:string):ProviderRegistration {
    const state:RegistrationState=r.status==='denied'?'rejected':r.status==='pending'?'pending':r.status==='approved'?'approved':'pending';
    return {ref:{...ref,providerRegistrantId:identifier(r.registrant_id??r.id)},email:text(r.email??fallbackEmail),state,
      ...(typeof r.join_url==='string'?{joinUrl:r.join_url}:{})};
  }
  private async readOccurrenceRegistration(
    ctx: RuntimeContext, ref: ProviderSessionRef, registrantId: string, expectedEmail: string,
  ): Promise<ProviderRegistration> {
    const email = normalizeEmail(expectedEmail);
    const seen = new Set<string>();
    let cursor: string | undefined;
    // Zoom's single-registrant endpoint has no occurrence selector.
    do {
      const page = await this.listRegistrants(ctx, ref, cursor);
      const match = page.items.find(item => item.ref.providerRegistrantId === registrantId);
      if (match) {
        if (normalizeEmail(match.email) !== email) throw new Error('Zoom registration email mismatch');
        return match;
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Zoom registration cursor repeated');
      if (cursor) seen.add(cursor);
    } while (cursor);
    throw new Error('Zoom registration not confirmed for the selected occurrence');
  }
  async register(ctx:RuntimeContext,input:ProviderRegistrationInput):Promise<ProviderOperation<ProviderRegistration>> {
    if(input.scope==='occurrence'&&!input.ref.providerOccurrenceId)throw new TypeError('Registration requires the occurrence ID');
    let created=false;
    try {
      const name=input.displayName.trim().split(/\s+/);if(!name[0])throw new TypeError('Registrant name required');
      const received=await this.http.request(ctx,input.ref.connectionId,query('/meetings/'+encodeURIComponent(input.ref.providerSessionId)+'/registrants',{
        occurrence_ids:input.scope==='occurrence'?input.ref.providerOccurrenceId:undefined,
      }),'POST',{email:input.email,first_name:name[0],last_name:name.slice(1).join(' ')});
      created=true;
      const raw=record(received);
      // Read authoritative status; a 201 without status does not imply approval.
      const id=identifier(raw.registrant_id??raw.id);
      if (input.scope === 'occurrence') {
        const value = await this.readOccurrenceRegistration(ctx, input.ref, id, input.email);
        if (value.state === 'approved' && !value.joinUrl && typeof raw.join_url === 'string') {
          return { state: 'confirmed', value: { ...value, joinUrl: raw.join_url } };
        }
        return { state: 'confirmed', value };
      }
      const current=record(await this.http.request(ctx,input.ref.connectionId,'/meetings/'+encodeURIComponent(input.ref.providerSessionId)+'/registrants/'+encodeURIComponent(id)));
      return {state:'confirmed',value:this.registration(input.ref,{...raw,...current},input.email)};
    }catch(error){if(created||error instanceof ZoomTransportUncertain)return {state:'uncertain',operationId:randomUUID()};throw error;}
  }
  async cancelRegistration(ctx:RuntimeContext,ref:ProviderRegistrationRef):Promise<ProviderOperation<void>> {
    try {
      await this.http.request(ctx,ref.connectionId,query('/meetings/'+encodeURIComponent(ref.providerSessionId)+'/registrants/'+encodeURIComponent(ref.providerRegistrantId),{
        occurrence_id:ref.providerOccurrenceId,
      }),'DELETE');return {state:'confirmed',value:undefined};
    }catch(error){if(error instanceof ZoomTransportUncertain)return {state:'uncertain',operationId:randomUUID()};throw error;}
  }
  async attendance(ctx:RuntimeContext,ref:ProviderInstanceRef,cursor?:string):Promise<AttendancePage> {
    const page=record(await this.http.request(ctx,ref.connectionId,query('/past_meetings/'+participantInstancePath(ref.providerInstanceId)+'/participants',{
      next_page_token:cursor,
    })));
    return {items:items(page.participants).map(p=>({providerParticipantId:
      [p.id,p.participant_user_id,p.user_id].some(v=>typeof v==='string'&&v.length>0)?identifier([p.id,p.participant_user_id,p.user_id].find(v=>typeof v==='string'&&v.length>0)):
      'observation:'+createHash('sha256').update(JSON.stringify([ref.providerInstanceId,p.join_time,p.name,p.user_id])).digest('hex'),
      ...(p.registrant_id?{providerRegistrantId:identifier(p.registrant_id)}:{}),
      ...(typeof p.user_email==='string'?{email:p.user_email}:{}),joinedAt:text(p.join_time),
      ...(typeof p.leave_time==='string'?{leftAt:p.leave_time}:{})})),...(page.next_page_token?{nextCursor:text(page.next_page_token)}:{})};
  }
  async recordings(ctx:RuntimeContext,ref:ProviderInstanceRef):Promise<RecordingPage> {
    const raw=record(await this.http.request(ctx,ref.connectionId,'/meetings/'+instancePath(ref.providerInstanceId)+'/recordings'));
    // Zoom omits the recording ID for caption and timeline sidecar files.
    const recordings=items(raw.recording_files).filter(file=>
      file.id!==undefined||(file.file_type!=='CC'&&file.file_type!=='TIMELINE'));
    return {items:recordings.map(r=>({id:identifier(r.id),providerInstanceId:ref.providerInstanceId,
      state:r.status==='completed'?'available':r.status==='deleted'?'deleted':r.status==='failed'?'unavailable':'processing'}))};
  }
}
