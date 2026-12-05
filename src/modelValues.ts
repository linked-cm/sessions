import type {RuntimeScope} from '@linked.cm/notifications';
import {scopeFields,parseInstant,serializeInstant,assertProviderId,assertTimeZone} from '@linked.cm/notifications/models';

export interface OccurrenceData {
  sessionId:string; providerOccurrenceId:string; startUtc:string; endUtc:string;
  timezone:string; revision:string; state:string;
}
export interface StoredOccurrence {
  session:{id:string}; providerOccurrenceId:string; startUtc:Date; endUtc:Date;
  timezone:string; revision:string; state:string;
}
export function occurrenceToStorage(scope:RuntimeScope,value:OccurrenceData) {
  const startUtc=parseInstant(value.startUtc),endUtc=parseInstant(value.endUtc);
  if (endUtc<=startUtc) throw new TypeError('Occurrence must end after it starts');
  return {...scopeFields(scope),session:{id:value.sessionId},providerOccurrenceId:assertProviderId(value.providerOccurrenceId),
    startUtc,endUtc,timezone:assertTimeZone(value.timezone),revision:value.revision,state:value.state};
}
export function occurrenceFromStorage(value:StoredOccurrence):OccurrenceData {
  return {sessionId:value.session.id,providerOccurrenceId:assertProviderId(value.providerOccurrenceId),
    startUtc:serializeInstant(value.startUtc),endUtc:serializeInstant(value.endUtc),
    timezone:assertTimeZone(value.timezone),revision:value.revision,state:value.state};
}
export function instanceToStorage(scope:RuntimeScope,value:{occurrenceId:string;providerInstanceId:string;actualStart:string;actualEnd?:string}) {
  const actualStart=parseInstant(value.actualStart);
  const actualEnd=value.actualEnd?parseInstant(value.actualEnd):undefined;
  if (actualEnd && actualEnd<actualStart) throw new TypeError('Actual instance ends before start');
  return {...scopeFields(scope),occurrence:{id:value.occurrenceId},providerInstanceId:assertProviderId(value.providerInstanceId),
    actualStart,...(actualEnd?{actualEnd}:{}),state:actualEnd?'ended':'active'};
}
