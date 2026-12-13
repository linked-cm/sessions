import {createHash} from 'node:crypto';
import type {AuthorizedMainContext} from '../../index.js';
import type {Session} from '../../shapes/models.js';
import type {ProviderSnapshot} from '../../contracts/provider.js';

export type ProviderRegistrationMode=NonNullable<Session['providerRegistrationMode']>;

export function readProviderRegistrationMode(value:unknown):ProviderRegistrationMode|undefined{
  if(value===undefined)return undefined;
  if(value==='zoom:scheduled:v1'||value==='zoom:recurring:1:v1'||value==='zoom:recurring:2:v1'||value==='zoom:recurring:3:v1'||value==='unsupported:v1')return value;
  throw new Error('Registry coverage unavailable');
}

/** Structural registration mode. Approval 0 and 1 are the same mode; registrant state stays separate. */
export function deriveProviderRegistrationMode(snapshot:Pick<ProviderSnapshot,'settings'>):ProviderRegistrationMode {
  let settings:unknown;
  try{settings=snapshot.settings;}catch{return 'unsupported:v1';}
  if(settings===null||typeof settings!=='object'||Array.isArray(settings))return 'unsupported:v1';
  let meetingType:unknown,approvalType:unknown;
  try{
    meetingType=Reflect.get(settings,'meetingType');
    approvalType=Reflect.get(settings,'approval_type');
  }catch{return 'unsupported:v1';}
  if(approvalType!==0&&approvalType!==1)return 'unsupported:v1';
  if(meetingType===2)return 'zoom:scheduled:v1';
  if(meetingType!==8)return 'unsupported:v1';
  let registrationType:unknown;
  try{registrationType=Reflect.get(settings,'registration_type');}catch{return 'unsupported:v1';}
  if(registrationType===1)return 'zoom:recurring:1:v1';
  if(registrationType===2)return 'zoom:recurring:2:v1';
  if(registrationType===3)return 'zoom:recurring:3:v1';
  return 'unsupported:v1';
}

export type RegistryCoverageOccurrence={occurrenceId:string;providerOccurrenceId:string;cancelled:boolean};
export type RegistryCoverageInput={
  connectionId:string;providerAccountId:string;sessionId:string;providerSessionId:string;
  mode:ProviderRegistrationMode;allSeriesRegistrants?:boolean;occurrences:readonly RegistryCoverageOccurrence[];
};
function refused():never {throw new Error('Registry coverage unavailable');}
/** Uninstall retains the audience settings and clears their stored coverage. */
export function readRegistryCoverageRevision(value:unknown):string|undefined{
  if(value===undefined||value===null||value==='')return undefined;
  if(typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value))return value;
  return refused();
}
function opaque(value:unknown):string {
  if(typeof value!=='string'||!value.trim())refused();
  return value;
}

/** Occurrence-membership hash. It does not authorize a supported mode or a nonempty fetch. */
export function providerRegistryCoverageRevision(context:Pick<AuthorizedMainContext,'organizationId'|'applicationId'|'environmentId'|'branchId'>,input:RegistryCoverageInput):string {
  let listed:readonly unknown[]|undefined,length=0;
  try{
    const occurrences=input.occurrences;
    if(!Array.isArray(occurrences))refused();
    length=occurrences.length;
    listed=occurrences;
  }catch{refused();}
  if(listed===undefined||typeof length!=='number'||!Number.isSafeInteger(length)||length<0)refused();
  const tuples:{occurrenceId:string;providerOccurrenceId:string;cancelled:boolean}[]=[];
  const bySession=new Map<string,{providerOccurrenceId:string;cancelled:boolean}>(),byProvider=new Map<string,string>();
  for(let index=0;index<length;index+=1){
    let row:unknown,occurrenceId:unknown,providerOccurrenceId:unknown,cancelled:unknown;
    try{
      if(!(index in listed))refused();
      row=listed[index];
      if(typeof row!=='object'||row===null||Array.isArray(row))refused();
      occurrenceId=Reflect.get(row,'occurrenceId');
      providerOccurrenceId=Reflect.get(row,'providerOccurrenceId');
      cancelled=Reflect.get(row,'cancelled');
    }catch{refused();}
    if(typeof occurrenceId!=='string'||!occurrenceId.trim()||typeof providerOccurrenceId!=='string'||!providerOccurrenceId.trim()||typeof cancelled!=='boolean')refused();
    const previous=bySession.get(occurrenceId);
    if(previous){if(previous.providerOccurrenceId!==providerOccurrenceId||previous.cancelled!==cancelled)refused();continue;}
    if(byProvider.has(providerOccurrenceId)&&byProvider.get(providerOccurrenceId)!==occurrenceId)refused();
    bySession.set(occurrenceId,{providerOccurrenceId,cancelled});
    byProvider.set(providerOccurrenceId,occurrenceId);
    tuples.push({occurrenceId,providerOccurrenceId,cancelled});
  }
  let organizationId:unknown,applicationId:unknown,environmentId:unknown,branchId:unknown,connectionId:unknown,providerAccountId:unknown,sessionId:unknown,providerSessionId:unknown,mode:unknown;
  try{
    organizationId=context.organizationId;applicationId=context.applicationId;environmentId=context.environmentId;branchId=context.branchId;
    connectionId=input.connectionId;providerAccountId=input.providerAccountId;sessionId=input.sessionId;providerSessionId=input.providerSessionId;mode=input.mode;
  }catch{refused();}
  if(branchId!=='main')refused();
  if(mode!=='zoom:scheduled:v1'&&mode!=='zoom:recurring:1:v1'&&mode!=='zoom:recurring:2:v1'&&mode!=='zoom:recurring:3:v1'&&mode!=='unsupported:v1')refused();
  tuples.sort((left,right)=>left.occurrenceId<right.occurrenceId?-1:left.occurrenceId>right.occurrenceId?1:left.providerOccurrenceId<right.providerOccurrenceId?-1:left.providerOccurrenceId>right.providerOccurrenceId?1:left.cancelled===right.cancelled?0:left.cancelled?1:-1);
  const canonical=['provider-registry-coverage:v1',opaque(organizationId),opaque(applicationId),opaque(environmentId),'main',opaque(connectionId),opaque(providerAccountId),opaque(sessionId),opaque(providerSessionId),mode,tuples.map(row=>[row.occurrenceId,row.providerOccurrenceId,row.cancelled])];
  if(input.allSeriesRegistrants===true&&mode.startsWith('zoom:recurring:'))canonical.push('all-series-registrants:v1');
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
