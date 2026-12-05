import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import type {ProviderRosterWitness} from './registry.js';

interface RefreshScope{
  sessionId:string;
  audienceRevision:string;
  coverageRevision:string;
  epoch:string;
}

function associatedData(ctx:AuthorizedMainContext,scope:RefreshScope):string{
  return JSON.stringify(['linked.sessions.complete-registry-refresh:v1',ctx.organizationId,ctx.applicationId,ctx.environmentId,
    ctx.branchId,scope.sessionId,scope.audienceRevision,scope.coverageRevision,scope.epoch]);
}

export function sealRegistryRefreshEvidence(codec:ZoomPrivateCodec,ctx:AuthorizedMainContext,scope:RefreshScope,
  witnesses:ReadonlyMap<string,ProviderRosterWitness>):string{
  const rows=[...witnesses].map(([occurrenceId,witness])=>[occurrenceId,witness.scheme,witness.keyId,witness.digest]);
  return codec.seal(rows,associatedData(ctx,scope));
}

export function openRegistryRefreshEvidence(codec:ZoomPrivateCodec,ctx:AuthorizedMainContext,scope:RefreshScope,value:string):ReadonlyMap<string,ProviderRosterWitness>|null{
  try{
    const rows=codec.open<unknown>(value,associatedData(ctx,scope));
    if(!Array.isArray(rows))return null;
    const evidence=new Map<string,ProviderRosterWitness>();
    for(const row of rows){
      if(!Array.isArray(row)||row.length!==4)return null;
      const [id,scheme,keyId,digest]=row;
      if(typeof id!=='string'||!id.trim()||evidence.has(id)||scheme!=='zoom-roster-hmac-v1'||
        typeof keyId!=='string'||!keyId.trim()||typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))return null;
      evidence.set(id,{scheme,keyId,digest});
    }
    return evidence;
  }catch{return null;}
}

export function sameProviderRosterWitness(left:ProviderRosterWitness|undefined,right:ProviderRosterWitness|undefined):boolean{
  return left!==undefined&&right!==undefined&&left.scheme===right.scheme&&left.keyId===right.keyId&&left.digest===right.digest;
}
