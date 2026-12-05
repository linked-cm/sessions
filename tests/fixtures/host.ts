import {vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {createSessionRuntime,type ReadySessionRuntime} from '../../src/backend/host/composition.js';
import type {SessionRuntimeOptions,SessionHostRequest,VerifiedSessionHostRequest} from '../../src/backend/host/types.js';
import {fixture as graph,ctx} from './main-dsl.js';
import {sessionsModelShapes} from '../../src/shapes/models.js';
import {notificationsModelShapes} from '@linked.cm/notifications/models';
export {ctx};
export function deferred<T>(){let resolve!:(value:T)=>void,reject!:(reason:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
/** All auth, storage, provider and clock ports here are unit fixtures, not live qualification. */
export function hostFixture(){
  const f=graph(),raw=Object.assign(f.ds,{dataRoot:()=>f.binding.dataRoot,graphQuery:vi.fn(async()=>{throw Error('unused graph');})});
  const dataset=raw as unknown as IDataset;
  setShapeGraphs(dataset,Object.fromEntries([...sessionsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/sessions']),
    ...notificationsModelShapes.map(shape=>[shape.shape.id,'https://test.example/data/graph/notifications'])]));
  const authorize=vi.fn(f.binding.authorize),privateAccess=vi.fn(async()=>{}),current=vi.fn(()=>true),requestCurrent=vi.fn(()=>true),resource=vi.fn(async(_resources:readonly unknown[])=>{}),close=vi.fn();
  const fetcher=vi.fn(async(_url?:unknown,_init?:unknown):Promise<Response>=>{throw Error('unit provider not selected');}),readKey=vi.fn(()=>new Uint8Array(32).fill(9)),secret=vi.fn(async()=>'fixture-secret');
  const runtime={organizationId:ctx.organizationId,applicationId:ctx.applicationId,environmentId:ctx.environmentId,branchId:'main' as const,datasetConnectionId:'private-fixture',automationActorId:'worker'};
  const authenticate=vi.fn(async(request:SessionHostRequest):Promise<VerifiedSessionHostRequest>=>({context:ctx,method:request.method,url:request.url,bodySha256:request.bodySha256,
    runtime,runtimeInstanceId:'fixture-instance',expiresAt:Date.now()+60000,authorize:resource,isCurrent:requestCurrent,close}));
  const options:SessionRuntimeOptions={runtime,runtimeInstanceId:'fixture-instance',binding:{...f.binding,dataset,authorize,verifyPrivateAccess:privateAccess},isCurrent:current,
    configuration:{publicBaseUrl:'https://app.example',registeredCallbacks:{oauthRedirect:['https://app.example/callback'],webhook:['https://app.example/sessions/zoom/webhook'],deauthorization:['https://app.example/sessions/zoom/deauthorization']},
      zoom:{clientId:'fixture-client',scopes:['read'],oauthRedirectUrl:'https://app.example/callback',webhookUrl:'https://app.example/sessions/zoom/webhook',deauthorizationUrl:'https://app.example/sessions/zoom/deauthorization',credentialRefs:{clientSecret:'CLIENT',webhookSecret:'WEBHOOK',credentialEncryptionKey:'KEY'}},managementResource:{enabled:true}},
    availableSecretNames:new Set(['CLIENT','WEBHOOK','KEY']),verifier:{authenticate,webhook:vi.fn(async()=>({context:{...ctx,actorId:'worker'},connectionId:'fixture',accountId:'fixture',secret:'fixture'}))},
    clock:{now:()=>Date.now(),setTimer:(callback,ms)=>setTimeout(callback,ms),clearTimer:handle=>clearTimeout(handle as ReturnType<typeof setTimeout>)},
    limits:{requestMs:10000,streamMs:30000,authorizationIntervalMs:1000,maxBodyBytes:100000},keyring:{activeKeyId:'fixture',readKey},oauth:{stateLifetimeMs:60000,resolveClientSecret:secret,fetcher},
    authorizeOrganizer:vi.fn(async()=>{}),authorizeProvider:vi.fn(async()=>{}),
    registration:{accounts:{current:vi.fn(async()=>({accountId:'account',personId:'person',displayName:'Fixture'}))},generatedAddresses:{ensure:vi.fn(async()=>({mappingId:'mapping',address:'fixture@example.test'}))},audience:{authorize:vi.fn(async()=>{})},previewMs:10000},
    authorizeNotification:vi.fn(async()=>{}),channels:{repository:{authorizePerson:vi.fn(async()=>{}),privateValue:vi.fn(async()=>({kind:'email' as const,address:'fixture@example.test'}))},templates:[],adapters:[]},
    automation:{auditLoopMs:60000,pollMs:60000,onError:vi.fn()},
  };
  const make=()=>{const value=createSessionRuntime(options);if(value.status!=='ready')throw Error('fixture not configured');return value as ReadySessionRuntime;};
  const request=(operation='organizer/overview',body:unknown={})=>new Request('https://app.example/sessions/runtime/'+operation,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  return {...f,raw,options,make,request,authorize,privateAccess,current,requestCurrent,resource,close,authenticate,fetcher,secret,readKey};
}
