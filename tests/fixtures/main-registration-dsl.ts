import {fixture,ctx,connectionId,clock} from './main-dsl.js';
import {MainGraphRegistrationRepository} from '../../src/backend/main/registrationRepository.js';
import {MainRegistrationService} from '../../src/backend/main/registration.js';
import {ZoomPrivateCodec} from '../../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {SessionAppPolicy,SessionRegistration,SessionOccurrence} from '../../src/shapes/models.js';
export async function registrationFixture(){let instant=clock().getTime();const now=()=>new Date(instant);const f=fixture();await f.sync.reconcile(ctx,{connectionId,providerSessionId:f.raw.id});
 f.ds.seed(SessionAppPolicy,{id:'https://test.example/policy',...ctx,connection:{id:connectionId},allowedIdentityRoutes:['account-email','webid-email','user-provided'],defaultIdentityRoute:'account-email',requireRecordingConsent:false,publication:'public'});
 const codec=new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>new Uint8Array(32)}),repo=new MainGraphRegistrationRepository(f.binding,codec,f.coordinator,now);const providerRows:any[]=[],posts:any[]=[],cancels:any[]=[];
 const provider:any={...f.provider,listRegistrants:async()=>({items:structuredClone(providerRows.filter(r=>r.state!=='cancelled'))}),register:async(_c:any,i:any)=>{posts.push(structuredClone(i));const row={ref:{...i.ref,providerRegistrantId:'reg-'+posts.length},email:i.email,state:'approved',joinUrl:'https://zoom.example/private-'+posts.length};providerRows.push(row);return {state:'confirmed',value:row}},cancelRegistration:async(_c:any,r:any)=>{cancels.push(r);providerRows.find(v=>v.ref.providerRegistrantId===r.providerRegistrantId).state='cancelled';return {state:'confirmed',value:undefined}}};
 const account={accountId:'a',personId:'p',displayName:'Person',storedEmail:'old@example.test'},audience={authorize:async()=>{}};
 const service=new MainRegistrationService({binding:f.binding,repository:repo,provider,coordinator:f.coordinator,codec,publisher:f.publisher,previewMs:60000,now,accounts:{current:async()=>structuredClone(account)},generatedAddresses:{ensure:async()=>({mappingId:'m',address:'opaque@example.test'})},audience});
 const ref={applicationId:ctx.applicationId,occurrenceId:f.ds.all(SessionOccurrence)[0].id};return {...f,service,repo,account,audience,ref,posts,cancels,providerRows,setTime:(value:number)=>{instant=value;}};}
