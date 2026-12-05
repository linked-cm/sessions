import {parseInstant,assertTimeZone} from '@linked.cm/notifications/models';
import type {ProviderSessionRef,ProviderSnapshot} from '../../contracts/provider.js';
import {record,text} from '../providers/zoom/ZoomHttp.js';
import {identifier} from './context.js';

/** Existing private snapshot encoding only. This validates data, not admission or checkpoint state. */
export function parseAcceptedPendingSnapshot(value:string,expected:Pick<ProviderSessionRef,'connectionId'|'providerSessionId'>):ProviderSnapshot {
  const raw=record(JSON.parse(value)),reference=record(raw.ref),common=record(raw.common);
  if(identifier(reference.connectionId)!==expected.connectionId||identifier(reference.providerSessionId)!==expected.providerSessionId||
    typeof raw.cancelled!=='boolean'||!['meeting','webinar'].includes(text(common.kind)))throw new Error('Pending projection binding invalid');
  if(reference.providerOccurrenceId!==undefined){identifier(reference.providerOccurrenceId);if(raw.cancelled!==true)throw new Error('Pending occurrence projection is not acknowledged cancellation');}
  identifier(raw.revision);identifier(common.title);assertTimeZone(text(common.timezone));
  parseInstant(text(common.startUtc));parseInstant(text(common.endUtc));
  if(common.description!==undefined)text(common.description);record(raw.settings);
  if(!Array.isArray(raw.occurrences))throw new Error('Pending projection occurrences invalid');
  const ids=new Set<string>();
  for(const item of raw.occurrences){const occurrence=record(item),id=identifier(occurrence.providerOccurrenceId);
    if(ids.has(id)||(occurrence.cancelled!==undefined&&typeof occurrence.cancelled!=='boolean'))throw new Error('Pending projection occurrence invalid');
    ids.add(id);parseInstant(text(occurrence.startUtc));parseInstant(text(occurrence.endUtc));
  }
  // The caller owns admission/checkpoint-state checks; this validates exact provider binding and JSON fields.
  return raw as unknown as ProviderSnapshot;
}
