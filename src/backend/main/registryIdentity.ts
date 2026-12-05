import {createHash} from 'node:crypto';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';

export type RegistryIdentityScope=Pick<AuthorizedMainContext,'organizationId'|'applicationId'|'environmentId'|'branchId'>;
export type RegistryPrivatePlacement={
  connectionId:string;providerAccountId:string;sessionId:string;occurrenceId:string;providerRegistrantId:string;personId:string;aliasId:string;
};
const unavailable:()=>never=()=>{throw new Error('Provider registry identity unavailable');};
function exact(value:unknown):string{
  if(typeof value!=='string'||value.trim().length===0)unavailable();
  return value;
}

/** Canonical private AAD. No key, decrypt, or identifier derivation. */
export function providerRegistryPrivateAad(scope:RegistryIdentityScope,identity:RegistryPrivatePlacement):string{
  try{
    const organizationId=scope.organizationId,applicationId=scope.applicationId,environmentId=scope.environmentId,branchId=scope.branchId;
    const connectionId=identity.connectionId,providerAccountId=identity.providerAccountId,sessionId=identity.sessionId,occurrenceId=identity.occurrenceId;
    const providerRegistrantId=identity.providerRegistrantId,personId=identity.personId,aliasId=identity.aliasId;
    if(branchId!=='main')unavailable();
    return JSON.stringify(['provider-registrant-private',exact(organizationId),exact(applicationId),exact(environmentId),'main',exact(connectionId),exact(providerAccountId),exact(sessionId),exact(occurrenceId),exact(personId),exact(aliasId),exact(providerRegistrantId),'email-name-join']);
  }catch{unavailable();}
}

/** Historical completion witness. Independent of the current registration mode. */
export function providerRegistryCompletedObservationRevision(scope:RegistryIdentityScope,observation:RegistryPrivatePlacement&{id:string;dataRevision:string;revision:string;state:string;present:true;providerSessionId:string;providerOccurrenceId?:string}):string{
  try{
    const organizationId=scope.organizationId,applicationId=scope.applicationId,environmentId=scope.environmentId,branchId=scope.branchId;
    const id=observation.id,connectionId=observation.connectionId,providerAccountId=observation.providerAccountId,sessionId=observation.sessionId,occurrenceId=observation.occurrenceId;
    const providerRegistrantId=observation.providerRegistrantId,personId=observation.personId,aliasId=observation.aliasId;
    const dataRevision=observation.dataRevision,revision=observation.revision,state=observation.state,present=observation.present,providerSessionId=observation.providerSessionId,providerOccurrenceId=observation.providerOccurrenceId;
    if(branchId!=='main'||present!==true)unavailable();
    if(providerOccurrenceId!==undefined&&(typeof providerOccurrenceId!=='string'||providerOccurrenceId.trim().length===0))unavailable();
    const body=JSON.stringify(['provider-registry-completed-observation:v1',exact(id),exact(organizationId),exact(applicationId),exact(environmentId),'main',exact(connectionId),exact(sessionId),exact(occurrenceId),exact(providerAccountId),exact(providerRegistrantId),exact(personId),exact(aliasId),exact(dataRevision),exact(revision),exact(state),true,exact(providerSessionId),providerOccurrenceId===undefined?null:providerOccurrenceId]);
    return createHash('sha256').update(body).digest('hex');
  }catch{unavailable();}
}
