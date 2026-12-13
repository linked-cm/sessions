import type {SessionHostOperation,SessionHostResource} from './types.js';
import {validateZoomSettings} from '../providers/zoom/validateZoomSettings.js';
import {validateReminderPolicy} from '../reminders/projectSessionReminders.js';
import type {ReminderPolicy} from '../reminders/types.js';

type Check=(value:unknown)=>void;
const invalid:()=>never=()=>{throw new TypeError('Invalid session DTO');};
const string:Check=value=>{if(typeof value!=='string'||!value.trim())invalid();};
const text:Check=value=>{if(typeof value!=='string')invalid();};
const boolean:Check=value=>{if(typeof value!=='boolean')invalid();};
const count:Check=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();};
const canonicalUtc:Check=value=>{try{if(typeof value!=='string'||new Date(value).toISOString()!==value)invalid();}catch{invalid();}};
const one=(...values:unknown[]):Check=>value=>{if(!values.includes(value))invalid();};
const list=(item:Check,nonempty=false):Check=>value=>{if(!Array.isArray(value)||(nonempty&&!value.length))invalid();(value as unknown[]).forEach(item);};
const map=(item:Check):Check=>value=>{const source=record(value);for(const [key,v] of Object.entries(source)){string(key);item(v);}};
/** DTOs may use ordinary or null-prototype records, but only own enumerable data.
 * Inspect descriptors before any schema reads so accessors cannot run during validation. */
function plainData(value:unknown,active=new Set<object>()):void{
  if(value===null||value===undefined||['string','number','boolean'].includes(typeof value))return;
  if(typeof value!=='object')invalid();const object=value as object;
  if(active.has(object))invalid();active.add(object);
  const array=Array.isArray(object),prototype=Object.getPrototypeOf(object);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)invalid();
  const descriptors=Object.getOwnPropertyDescriptors(object),keys=Reflect.ownKeys(descriptors);
  if(array&&keys.length!==(object as unknown[]).length+1)invalid();
  for(const key of keys){
    if(typeof key!=='string'||['__proto__','constructor','prototype'].includes(key))invalid();
    const descriptor=descriptors[key as string]!;
    if(!Object.hasOwn(descriptor,'value')||(!descriptor.enumerable&&!(array&&key==='length')))invalid();
    if(array&&key!=='length'&&(!/^(0|[1-9][0-9]*)$/.test(key as string)||Number(key)>=(object as unknown[]).length))invalid();
    plainData(descriptor.value,active);
  }
  active.delete(object);
}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))invalid();
  const prototype=Object.getPrototypeOf(value);if(prototype!==Object.prototype&&prototype!==null)invalid();
  return value as Record<string,unknown>;
}
function object(required:Record<string,Check>,optional:Record<string,Check>={}):Check{return value=>{const source=record(value);
  for(const key of Object.keys(source))if(!Object.hasOwn(required,key)&&!Object.hasOwn(optional,key))invalid();
  for(const [key,check] of Object.entries(required))check(source[key]);for(const [key,check] of Object.entries(optional))if(source[key]!==undefined)check(source[key]);};}
const either=(...checks:Check[]):Check=>value=>{for(const check of checks){try{check(value);return;}catch{}}invalid();};
const identity=one('webid-email','account-email','user-provided'),scope=one('series','occurrence');
const expectedRevision:Check=value=>{if(value!==null)string(value);};
const storedTemplate=object({key:text,version:text});
const reminderPolicyFields={enabled:boolean,offsetsMinutes:list(count),channels:list(string),reminderTemplate:storedTemplate,changeTemplate:storedTemplate,notifyChanges:boolean,lateGraceMinutes:count,expiryMinutesAfterStart:count,staleData:one('suppress','last-known')};
function ownedReminderPolicy(value:unknown):ReminderPolicy {
  const source=record(value),reminderTemplate=record(source.reminderTemplate),changeTemplate=record(source.changeTemplate);
  const revision=source.revision,enabled=source.enabled,notifyChanges=source.notifyChanges,lateGraceMinutes=source.lateGraceMinutes,expiryMinutesAfterStart=source.expiryMinutesAfterStart,staleData=source.staleData,offsetsMinutes=source.offsetsMinutes,channels=source.channels;
  const reminderKey=reminderTemplate.key,reminderVersion=reminderTemplate.version,changeKey=changeTemplate.key,changeVersion=changeTemplate.version;
  if(typeof revision!=='string'||typeof enabled!=='boolean'||typeof notifyChanges!=='boolean'||typeof lateGraceMinutes!=='number'||typeof expiryMinutesAfterStart!=='number'||(staleData!=='suppress'&&staleData!=='last-known')||typeof reminderKey!=='string'||typeof reminderVersion!=='string'||typeof changeKey!=='string'||typeof changeVersion!=='string'||!Array.isArray(offsetsMinutes)||!Array.isArray(channels))invalid();
  const offsets:number[]=[],selected:string[]=[];
  for(const item of offsetsMinutes){if(typeof item!=='number')invalid();offsets.push(item);}
  for(const item of channels){if(typeof item!=='string')invalid();selected.push(item);}
  return {revision,enabled,offsetsMinutes:offsets,channels:selected,reminderTemplate:{key:reminderKey,version:reminderVersion},changeTemplate:{key:changeKey,version:changeVersion},notifyChanges,lateGraceMinutes,expiryMinutesAfterStart,staleData};
}
const storedReminderPolicy:Check=value=>{
  object({revision:string,...reminderPolicyFields})(value);
  validateReminderPolicy(ownedReminderPolicy(value));
};
const reminderPolicy:Check=value=>{
  object(reminderPolicyFields)(value);
  storedReminderPolicy({...record(value),revision:'pending'});
};
const providerAudience=object({source:one('provider-registry'),enabled:boolean,revision:string});
const commonFields={title:string,kind:one('meeting'),startUtc:string,endUtc:string,timezone:string};
const common=object(commonFields,{description:text}),partialCommon=object({},{...commonFields,description:text});
const settings:Check=value=>{validateZoomSettings(value);};
const fullSettings:Check=value=>{validateZoomSettings(value,false,true);};
const ref=object({applicationId:string,occurrenceId:string});
const registerInput=object({scope,idempotencyKey:string},{identityRoute:identity,registrationEmail:string});
const identityInput=object({route:identity},{suppliedEmail:string});
const inputs:Record<Exclude<SessionHostOperation,'webhook'|'deauthorization'>,Check>={
  'organizer.overview':object({}),
  'organizer.beginConnection':object({connectionId:string},{redirectUri:string}),
  'organizer.completeConnection':object({state:string,code:string}),
  'organizer.listImportable':object({connectionId:string},{cursor:string}),
  'organizer.importSession':object({operationId:string,connectionId:string,providerSessionId:string}),
  'organizer.createSession':object({operationId:string,connectionId:string,common,providerSettings:fullSettings}),
  'organizer.updateSettings':object({operationId:string,occurrenceId:string,expectedRevision:string,scope},{
    common:partialCommon,providerSettings:settings,expectedOccurrences:list(object({startUtc:canonicalUtc,endUtc:canonicalUtc}),true),
  }),
  'organizer.commandStatus':object({operationId:string}),
  'organizer.connectionGrants':object({connectionId:string,grantedApplicationIds:list(string)}),
  'organizer.preview':object({occurrenceId:string}),
  'organizer.setConnectionReminderPolicy':object({connectionId:string,expectedRevision,policy:reminderPolicy}),
  'organizer.setProviderAudience':object({sessionId:string,expectedRevision,enabled:boolean}),
  'organizer.getConnectionReminderPolicy':object({connectionId:string}),
  'organizer.setSeriesReminderPolicy':object({sessionId:string,expectedRevision,policy:reminderPolicy}),
  'organizer.getSeriesReminderPolicy':object({sessionId:string}),
  'organizer.getProviderAudience':object({sessionId:string}),
  'organizer.reconcileProviderRegistrants':object({sessionId:string}),
  'organizer.getOccurrenceReminders':object({occurrenceId:string}),
  'organizer.setOccurrenceRemindersPaused':object({occurrenceId:string,expectedGeneration:expectedRevision,paused:boolean}),
  'registration.register':object({ref,input:registerInput}),
  'registration.previewIdentityChange':object({registrationId:string,input:identityInput}),
  'registration.confirmIdentityChange':object({previewId:string,idempotencyKey:string}),
  'registration.cancelRegistration':object({registrationId:string}),
  'registration.resolveJoin':object({ref}),
  events:either(object({mode:one('sessions'),sessionIds:list(string,true)}),object({mode:one('collection')})),
};
export function inputDto(operation:SessionHostOperation,value:unknown,applicationId:string):{body:Record<string,unknown>;resources:readonly SessionHostResource[]}{
  if(operation==='webhook'||operation==='deauthorization')return {body:{},resources:[]};
  plainData(value);inputs[operation](value);const body=record(value),resources:SessionHostResource[]=[];
  if(body.ref){const selected=record(body.ref);if(selected.applicationId!==applicationId)invalid();resources.push({kind:'occurrence',id:selected.occurrenceId as string});}
  for(const [field,kind] of [['connectionId','connection'],['occurrenceId','occurrence'],['registrationId','registration'],['previewId','preview'],['operationId','operation'],['sessionId','session']] as const){
    if(body[field]!==undefined)resources.push({kind,id:body[field] as string});
  }
  if(operation==='organizer.connectionGrants'&&(body.grantedApplicationIds as string[]).some(id=>id!==applicationId))invalid();
  if(operation==='events'){if(body.mode==='collection')resources.push({kind:'collection'});else for(const id of body.sessionIds as string[])resources.push({kind:'session',id});}
  return {body,resources:Object.freeze(resources.map(value=>Object.freeze(value)))};
}
const attribution={operationId:string,actorId:string,requestedAt:string};
const operationStatus=either(object({...attribution,state:one('processing')}),object({...attribution,state:one('confirmed'),sessionId:string,revision:string}),
  object({...attribution,state:one('mapping-review'),sessionId:string,missingProviderOccurrenceIds:list(string)}),
  object({...attribution,state:one('uncertain'),reason:one('provider-outcome-unknown','persistence-unconfirmed')}),
  object({...attribution,state:one('failed'),code:one('unsupported-capability','provider-disconnected','access-denied','invalid-input','conflict','uncertain-operation')}));
const registration=either(object({state:one('pending','approved','rejected','cancelled','waitlisted'),registrationId:string}),
  object({state:one('replacement-pending'),registrationId:string,operationId:string}),object({state:one('repair-required'),registrationId:string,operationId:string,code:string}),
  object({state:one('uncertain'),operationId:string}),object({state:one('identity_choice_required'),allowedRoutes:list(identity)}),object({state:one('identity_input_required'),route:identity}));
const overview=object({scope:object({organizationId:string,applicationId:string,environmentId:string,branchId:one('main')}),
  authorizationRedirectUris:list(string),worker:object({enabled:boolean,running:boolean}),
  connections:list(object({id:string,providerKind:string,providerAccountId:string,health:string,grantedApplicationIds:list(string)})),
  sessions:list(object({id:string,title:string,connectionId:string,providerSessionId:string,revision:string,registrationCounts:map(count),syncState:string,
    occurrences:list(object({id:string,title:string,startUtc:string,endUtc:string,timezone:string,state:string,revision:string}))}))});
const occurrenceReminderStatus=either(object({state:one('unprepared'),generation:one(null)}),object({state:one('ready','paused','invalidated'),generation:string}));
const outputs:Record<Exclude<SessionHostOperation,'events'|'webhook'|'deauthorization'>,Check>={
  'organizer.overview':overview,'organizer.beginConnection':object({connectionId:string,authorizationUrl:string}),'organizer.completeConnection':object({connectionId:string}),
  'organizer.listImportable':object({items:list(object({ref:object({connectionId:string,providerSessionId:string},{providerOccurrenceId:string}),title:string,kind:one('meeting','webinar')}))},{nextCursor:string}),
  'organizer.importSession':operationStatus,'organizer.createSession':operationStatus,'organizer.updateSettings':operationStatus,'organizer.commandStatus':operationStatus,
  'organizer.connectionGrants':object({id:string,grantedApplicationIds:list(string)}),
  'organizer.preview':object({total:count,recipients:count,byChannel:map(count),staleOccurrenceIds:list(string)}),
  'organizer.setConnectionReminderPolicy':object({revision:string}),'organizer.setProviderAudience':object({revision:string}),
  'organizer.getConnectionReminderPolicy':either(object({policy:storedReminderPolicy}),object({policy:one(null)})),
  'organizer.setSeriesReminderPolicy':object({revision:string}),
  'organizer.getSeriesReminderPolicy':either(object({policy:storedReminderPolicy}),object({policy:one(null)})),
  'organizer.getProviderAudience':either(object({audience:providerAudience}),object({audience:one(null)})),
  'organizer.getOccurrenceReminders':occurrenceReminderStatus,'organizer.setOccurrenceRemindersPaused':occurrenceReminderStatus,
  'organizer.reconcileProviderRegistrants':object({state:one('synced','stale','repair-required','setup-required'),counts:object({present:count,approved:count,pending:count,rejected:count,missing:count})},{lastCompleteAt:canonicalUtc}),
  'registration.register':registration,'registration.confirmIdentityChange':registration,
  'registration.cancelRegistration':value=>{if(value!==undefined)invalid();},
  'registration.previewIdentityChange':object({id:string,personId:string,registrationId:string,registrationRevision:string,policyRevision:string,oldEmail:string,newEmail:string,route:identity,
    coveredOccurrenceIds:list(string),providerLinkMayChange:boolean,expiresAt:string}),
  'registration.resolveJoin':either(object({ok:one(true),url:string}),object({ok:one(false),reason:one('pending','rejected','too-early','cancelled','ended','not-registered','repair-required')},{startsAtUtc:string})),
};
export function outputDto(operation:Exclude<SessionHostOperation,'events'|'webhook'|'deauthorization'>,value:unknown):unknown{plainData(value);outputs[operation](value);return value===undefined?null:structuredClone(value);}
export function freezeDto<T>(value:T):T{if(value&&typeof value==='object'){Object.values(value).forEach(freezeDto);Object.freeze(value);}return value;}
