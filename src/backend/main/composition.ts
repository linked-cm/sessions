import type {AuthorizedMainContext,SessionChangePublisher,SessionDeliveryPreview,SessionOrganizerOperation} from '../../index.js';
import {ZoomPrivateCodec,type ZoomPrivateKeyring} from '../providers/zoom/ZoomPrivateCodec.js';
import {SessionProcessCoordinator,type MainSessionBinding} from './context.js';
import {MainGraphZoomGrantStore} from './grants.js';
import {MainZoomOAuth,type MainZoomOAuthOptions} from './oauth.js';
import {isMissingZoomMeeting} from '../providers/zoom/ZoomHttp.js';
import {MainZoomConnector,type MainProviderOperation,type MainProviderTarget} from './provider.js';
import {MainSessionSyncService} from './sync.js';
import {MainZoomCommandService} from './commands.js';
import {MainSessionOrganizerService} from './organizer.js';
import {MainReminderPolicyStore} from './reminderPolicies.js';
import {MainGraphRegistrationRepository} from './registrationRepository.js';
import {MainRegistrationService,type MainRegistrationOptions} from './registration.js';
import {MainZoomBackendTasks,MainZoomWebhook} from './tasks.js';
import {OccurrenceReminderStore} from './occurrenceReminders.js';
import {createMainProviderRegistry,ProviderRegistrySetupRequiredError,type ProviderRegistryDiagnosticObserver} from './registryReconciliation.js';
import type {ProviderRegistryConfiguration} from '../configuration.js';
import type {ProviderRegistryRouting} from './registryRouting.js';

type MainZoomServicesBase={
  onProviderRegistryDiagnostic?:ProviderRegistryDiagnosticObserver;
  binding:MainSessionBinding;keyring:ZoomPrivateKeyring;oauth:MainZoomOAuthOptions;publisher:SessionChangePublisher;
  managementEnabled():boolean;authorizeOrganizer(ctx:AuthorizedMainContext,operation:SessionOrganizerOperation):Promise<void>;
  authorizeProvider(ctx:AuthorizedMainContext,operation:MainProviderOperation,target:Readonly<MainProviderTarget>):Promise<void>;
  preview(ctx:AuthorizedMainContext,occurrenceId:string):Promise<SessionDeliveryPreview>;
  registration:Omit<MainRegistrationOptions,'binding'|'coordinator'|'publisher'|'provider'|'repository'|'codec'|'now'>;
  automation:{context:AuthorizedMainContext;enabled?:true;auditLoopMs:number;onError?:(error:unknown)=>void;runAutomation?<T>(work:()=>Promise<T>):Promise<T>};clock?:()=>Date;
};
export type MainZoomServicesOptions=MainZoomServicesBase&(
  |{providerRegistry?:undefined;registryRouting?:Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>}
  |{providerRegistry:ProviderRegistryConfiguration;registryRouting:Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>}
);
/** Construction does no I/O and enables nothing. The host deliberately starts the returned tasks. */
export function createMainZoomServices(options:MainZoomServicesOptions){
  let diagnostic:ProviderRegistryDiagnosticObserver|undefined;
  try{const candidate=options.onProviderRegistryDiagnostic;if(typeof candidate==='function')diagnostic=candidate.bind(options);}catch{/* Optional observer cannot affect construction. */}
  if(options.automation.context.actorId!==options.binding.automationActorId)throw new TypeError('Automation identity must match the admitted runtime binding');
  const now=options.clock??options.oauth.now??(()=>new Date()),coordinator=new SessionProcessCoordinator(),codec=new ZoomPrivateCodec(options.keyring);
  const grants=new MainGraphZoomGrantStore(options.binding,codec,coordinator,now);
  const oauth=new MainZoomOAuth(grants,{...options.oauth,now});
  const provider=new MainZoomConnector({binding:options.binding,oauth,authorize:options.authorizeProvider,now});
  const automation=options.automation;
  const runAutomation=typeof automation.runAutomation==='function'?automation.runAutomation.bind(automation):undefined;
  if(options.providerRegistry!==undefined&&automation.enabled===true&&runAutomation===undefined)throw new ProviderRegistrySetupRequiredError();
  const authorizeRegistry=async(ctx:AuthorizedMainContext):Promise<void>=>{await options.authorizeOrganizer(ctx,'reconcileProviderRegistrants');};
  const sync=new MainSessionSyncService(options.binding,provider,coordinator,{auditMs:options.automation.auditLoopMs,publisher:options.publisher,now});
  const registryProvider={
    listRegistrants:provider.listRegistrants.bind(provider),
    read:async(...args:Parameters<MainZoomConnector['read']>)=>{
      try{return await provider.read(...args);}
      catch(error){
        if(isMissingZoomMeeting(error))await sync.recordMissingMeeting(...args,error);
        throw error;
      }
    },
  };
  const registryBase={...(diagnostic?{onProviderRegistryDiagnostic:diagnostic}:{}),binding:options.binding,codec,coordinator,provider:registryProvider,publisher:options.publisher,managementEnabled:options.managementEnabled,authorizeOrganizer:authorizeRegistry,now,...(runAutomation?{automation:{context:automation.context,runAutomation}}:{}),};
  const providerRegistry=options.providerRegistry===undefined?createMainProviderRegistry({...registryBase,...(options.registryRouting!==undefined?{routing:options.registryRouting}:{})}):createMainProviderRegistry({...registryBase,configuration:{locale:configuredLocale(options.providerRegistry),allSeriesRegistrants:options.providerRegistry.allSeriesRegistrants===true},routing:requiredRouting(options.registryRouting)});
  const commands=new MainZoomCommandService(options.binding,provider,sync,codec,coordinator,{publisher:options.publisher,now});
  const repository=new MainGraphRegistrationRepository(options.binding,codec,coordinator,now);
  const registration=new MainRegistrationService({...options.registration,binding:options.binding,coordinator,publisher:options.publisher,repository,provider,codec,now});
  const tasks=new MainZoomBackendTasks({binding:options.binding,...options.automation,...(runAutomation!==undefined?{runAutomation}:{}),sync,commands,grants,publisher:options.publisher,...(options.providerRegistry!==undefined&&runAutomation!==undefined?{registryAudit:()=>providerRegistry.audit(),registryRefresh:(sessionId:string)=>providerRegistry.audit(sessionId)}:{})});
  const reminderPolicies=new MainReminderPolicyStore(options.binding,coordinator,async(ctx,operation)=>{
    if(options.managementEnabled()!==true)throw new Error('Session management is disabled');
    await options.authorizeOrganizer(ctx,operation);
    if(options.managementEnabled()!==true)throw new Error('Session management is disabled');
  },options.managementEnabled);
  const organizer=new MainSessionOrganizerService({binding:options.binding,coordinator,managementEnabled:options.managementEnabled,authorizeOrganizer:options.authorizeOrganizer,publisher:options.publisher,
    provider,oauth,grants,commands,sync,worker:()=>({enabled:tasks.enabled,running:tasks.started}),preview:options.preview,reminderPolicies,providerRegistry,...(options.providerRegistry!==undefined?{occurrenceReminders:new OccurrenceReminderStore(options.binding,coordinator,options.providerRegistry.allSeriesRegistrants===true)}:{}),now});
  const webhook=new MainZoomWebhook(tasks,now);
  return {organizer,registration,grants,oauth,provider,sync,commands,tasks,webhook,coordinator,reminderPolicies,providerRegistry};
}
function configuredLocale(configuration:{locale:string}):string{
  let locale:string;
  try{locale=configuration.locale;}catch{throw new ProviderRegistrySetupRequiredError();}
  return locale;
}
function requiredRouting(routing:Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>):Pick<ProviderRegistryRouting,'ensure'|'ensureWithRepairReservation'>{
  if(typeof routing?.ensure!=='function')throw new ProviderRegistrySetupRequiredError();
  return routing;
}
