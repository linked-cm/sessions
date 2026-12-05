import type {AuthorizedMainContext,SessionOperationStatus} from '../../index.js';
const object=(value:unknown):Record<string,unknown>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid operation status');return value as Record<string,unknown>;};
const text=(value:unknown):string=>{if(typeof value!=='string'||!value.trim())throw new Error('Invalid operation status');return value;};
/** Positive-whitelist DTO, including when a separately installed backend port misbehaves. */
export function safeOperationStatus(context:AuthorizedMainContext,operationId:string,value:unknown):SessionOperationStatus{
  const row=object(value),actorId=text(row.actorId),id=text(row.operationId),requestedAt=text(row.requestedAt);
  if(actorId!==context.actorId||id!==operationId||!Number.isFinite(Date.parse(requestedAt)))throw new Error('Operation attribution mismatch');
  const {state,reason,code,sessionId,revision,missingProviderOccurrenceIds}=row;
  const common={actorId,operationId:id,requestedAt};
  switch(state){
    case 'processing':return {...common,state:'processing'};
    case 'confirmed':return {...common,state:'confirmed',sessionId:text(sessionId),revision:text(revision)};
    case 'mapping-review':{
      if(!Array.isArray(missingProviderOccurrenceIds))throw new Error('Invalid operation mapping status');
      const ids=Array.from(missingProviderOccurrenceIds);if(!ids.every(item=>typeof item==='string'&&item.trim()))throw new Error('Invalid operation mapping status');
      return {...common,state:'mapping-review',sessionId:text(sessionId),missingProviderOccurrenceIds:ids as string[]};
    }
    case 'uncertain':if(reason!=='provider-outcome-unknown'&&reason!=='persistence-unconfirmed')throw new Error('Invalid operation status');
      return {...common,state:'uncertain',reason};
    case 'failed':if(typeof code!=='string'||!['unsupported-capability','provider-disconnected','access-denied','invalid-input','conflict','uncertain-operation'].includes(code))throw new Error('Invalid operation error');
      return {...common,state:'failed',code:code as Extract<SessionOperationStatus,{state:'failed'}>['code']};
    default:throw new Error('Invalid operation status');
  }
}
