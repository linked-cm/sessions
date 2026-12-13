import type {AuthorizedMainContext} from '../../index.js';
import {validateSessionConfiguration} from '../configuration.js';
import {createMainZoomServices} from '../main/composition.js';
import {createProviderRegistryRouting} from '../main/registryRouting.js';
import {createProviderRegistryExecution} from '../main/registryExecution.js';
import {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import {SessionEvents} from '../live/SessionEvents.js';
import {GraphSessionReminderReader} from '../reminders/GraphSessionReminderReader.js';
import {SessionReminderWorkSource} from '../reminders/SessionReminderWorkSource.js';
import type {DeliveryInput,RuntimeContext} from '@linked.cm/notifications';
import {GraphDeliveryHistory,GraphDeliveryReceiptStore,SimpleReceiptLedger,SimpleNotificationDispatcher,SimpleNotificationWorker} from '@linked.cm/notifications/runtime';
import {SimpleChannelRepository,SimpleChannelRouter,SimpleInboxAdapter,NotificationTemplates,LinkedEmailAdapter,ZeptoMailAdapter,WhatsAppUtilityAdapter,PushAdapter,type RoutedChannelAdapter} from '@linked.cm/notifications/channels';
import {freezeDto} from './dto.js';
import {createExecutionBoundary,sameContext} from './boundary.js';
import {SessionHostAccessError,type SessionRuntimeOptions,type SessionHostRequest,type VerifiedSessionHostRequest} from './types.js';

/** Inert, explicit construction. No environment, secret, graph or provider reads. */
export function createSessionRuntime(input:SessionRuntimeOptions){
  let diagnostic:SessionRuntimeOptions['onProviderRegistryDiagnostic'];
  try{const candidate=input.onProviderRegistryDiagnostic;if(typeof candidate==='function')diagnostic=candidate.bind(input);}catch{/* Optional observer cannot affect construction. */}
  const configuration=input.configuration?structuredClone(input.configuration):undefined;
  const runtime=Object.freeze({...input.runtime}),limits=Object.freeze({...input.limits}),clock=Object.freeze({...input.clock});
  const setup=()=>({status:'setup-required' as const});
  if(!configuration||!input.binding)return setup();
  const validation=validateSessionConfiguration(configuration,runtime,new Set(input.availableSecretNames));
  if(!validation.ok)return setup();
  const deliveryConcurrency=input.automation.deliveryConcurrency===undefined?1:input.automation.deliveryConcurrency;
  if(!Number.isSafeInteger(deliveryConcurrency)||deliveryConcurrency<1||
    deliveryConcurrency>1&&Reflect.get(SimpleNotificationWorker,'supportsConcurrency')!==true)return setup();
  if(typeof input.isCurrent!=='function'||typeof input.verifier?.authenticate!=='function'||typeof input.verifier.webhook!=='function'||
    !input.runtimeInstanceId?.trim()||Object.values(limits).some(value=>!Number.isSafeInteger(value)||value<=0||value>2147483647)||
    runtime.branchId!=='main'||runtime.automationActorId!==input.binding.automationActorId||
    ['organizationId','applicationId','environmentId'].some(key=>runtime[key as keyof typeof runtime]!==input.binding!.scope[key as keyof typeof input.binding.scope]))return setup();
  const literal=typeof input.oauth.clientSecret==='string'&&input.oauth.clientSecret.trim().length>0&&input.oauth.resolveClientSecret===undefined;
  const resolver=input.oauth.clientSecret===undefined&&typeof input.oauth.resolveClientSecret==='function';
  if(!literal&&!resolver)return setup();
  const physical=Object.freeze({...input.binding,scope:Object.freeze({...input.binding.scope})});
  const boundary=createExecutionBoundary(physical,input.isCurrent,clock.now),binding=boundary.binding,now=()=>new Date(clock.now());
  const context:AuthorizedMainContext=Object.freeze({...binding.scope,actorId:runtime.automationActorId});
  const events=new SessionEvents({clock,maxStreamDurationMs:limits.streamMs,authorizationIntervalMs:limits.authorizationIntervalMs});
  const wrap=<A extends unknown[],T>(port:(...args:A)=>Promise<T>)=>(...args:A)=>boundary.around(()=>port(...args));
  const readKey=input.keyring.readKey.bind(input.keyring);
  const keyring=Object.freeze({activeKeyId:input.keyring.activeKeyId,readKey:(id:string)=>{boundary.sync();const value=readKey(id);boundary.sync();return value;}});
  const transport=input.oauth.fetcher??globalThis.fetch;
  const fetcher:typeof fetch=(...args)=>boundary.around(()=>transport(...args));
  let registryExecution:ReturnType<typeof createProviderRegistryExecution>|undefined;
  let dispatcher!:SimpleNotificationDispatcher;
  let source!:SessionReminderWorkSource;
  const reportAutomation=input.automation.onError.bind(input.automation);
  const reportMaintenance=():void=>{try{reportAutomation(Object.freeze({operation:'session-maintenance',code:'failed'}));}catch{/* observer errors do not stop reconciliation */}};
  const reportReminders=():void=>{try{reportAutomation(Object.freeze({operation:'session-reminders',code:'failed'}));}catch{/* observer errors do not stop reconciliation */}};
  const oauthSecret=input.oauth.resolveClientSecret?{resolveClientSecret:wrap(input.oauth.resolveClientSecret)}:{clientSecret:input.oauth.clientSecret!};
  const automationLifetime=new AbortController();
  const runAutomation=<T>(work:()=>Promise<T>):Promise<T>=>boundary.run(context,work,undefined,automationLifetime.signal);
  const channelOwner=input.channels.repository;
  const ordinaryAuthorizePerson=wrap(channelOwner.authorizePerson.bind(channelOwner));
  const ordinaryPrivateValue=wrap(channelOwner.privateValue.bind(channelOwner));
  let routingAuthorize:typeof ordinaryAuthorizePerson=async()=>{throw new SessionHostAccessError();};
  let routingPrivate:typeof ordinaryPrivateValue=async()=>{throw new SessionHostAccessError();};
  const channels=new SimpleChannelRepository({...channelOwner,binding,clock:now,
    authorizePerson:(...args)=>routingAuthorize(...args),privateValue:(...args)=>routingPrivate(...args)});
  const configuredRegistry=configuration.providerRegistry;
  const routing=createProviderRegistryRouting({binding,registerDestination:channels.registerDestination.bind(channels),ordinaryAuthorizePerson,ordinaryPrivateValue,...(configuredRegistry!==undefined?{locale:configuredRegistry.locale}:{}),
    execution:{
      authorizePerson:(ctx,personId,operation)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.authorizePerson(ctx,personId,operation);},
      privateValue:(ctx,reference)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.privateValue(ctx,reference);},
    }});
  routingAuthorize=routing.authorizePerson.bind(routing);
  routingPrivate=routing.privateValue.bind(routing);
  const registryRouting={ensure:routing.ensure.bind(routing),
    ...(routing.ensureWithRepairReservation?{ensureWithRepairReservation:routing.ensureWithRepairReservation.bind(routing)}:{})};
  const serviceBase={...(diagnostic?{onProviderRegistryDiagnostic:diagnostic}:{}),binding,keyring,oauth:{stateLifetimeMs:input.oauth.stateLifetimeMs,...oauthSecret,clientId:configuration.zoom.clientId,
    registeredRedirectUris:[configuration.zoom.oauthRedirectUrl],fetcher,now},publisher:events,
    managementEnabled:()=>validation.managementEnabled,
    authorizeOrganizer:wrap(input.authorizeOrganizer),authorizeProvider:wrap(input.authorizeProvider),
    preview:(ctx:AuthorizedMainContext,id:string)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.preview(ctx,{occurrenceId:id});},
    registration:{...input.registration,accounts:{current:wrap(input.registration.accounts.current.bind(input.registration.accounts))},
      generatedAddresses:{ensure:wrap(input.registration.generatedAddresses.ensure.bind(input.registration.generatedAddresses))},
      audience:{authorize:wrap(input.registration.audience.authorize.bind(input.registration.audience))}},
    automation:{context,...(validation.maintenanceEnabled?{enabled:true as const}:{}),auditLoopMs:input.automation.auditLoopMs,onError:()=>reportMaintenance(),runAutomation},clock:now};
  const services=configuredRegistry===undefined?createMainZoomServices({...serviceBase,registryRouting}):createMainZoomServices({...serviceBase,providerRegistry:configuredRegistry,registryRouting});
  const history=new GraphDeliveryHistory(binding),receipts=new GraphDeliveryReceiptStore(binding);
  const authorize=wrap(input.authorizeNotification);
  const ledger=new SimpleReceiptLedger({scope:binding.scope,history,receipts,authorize});
  const templates=new NotificationTemplates(input.channels.templates);
  const adapters:RoutedChannelAdapter[]=input.channels.adapters.map(channel=>{
    const base={context,templates,destinations:channels,clock:now,providerAccountId:channel.options.providerAccountId};
    switch(channel.kind){
      case 'linked-email':return new LinkedEmailAdapter({...channel.options,...base,sendEmail:wrap(channel.options.sendEmail)});
      case 'zeptomail':return new ZeptoMailAdapter({...channel.options,...base,authorization:wrap(channel.options.authorization),http:wrap(channel.options.http)});
      case 'whatsapp':return new WhatsAppUtilityAdapter({...channel.options,...base,apiKey:wrap(channel.options.apiKey),http:wrap(channel.options.http)});
      case 'push':return new PushAdapter({...channel.options,...base,transport:wrap(channel.options.transport)});
      case 'in-app':return new SimpleInboxAdapter({...channel.options,...base,repository:channels,bodies:{
        put:wrap(channel.options.bodies.put.bind(channel.options.bodies))}});
    }
  });
  const router=new SimpleChannelRouter({context,adapters});
  const reader=new GraphSessionReminderReader(binding,{coordinator:services.coordinator,...(input.reminders?.staleData?{staleData:input.reminders.staleData}:{})});
  const routes=input.reminders?.routes??{baseUrl:configuration.publicBaseUrl};
  const ordinarySource=new SessionReminderWorkSource({scope:binding.scope,reader,history,coordinator:services.coordinator,
    previewHistoryEligibility:(ctx,value)=>{if(!dispatcher)throw new SessionHostAccessError();return dispatcher.checkHistoryEligibility(ctx,value);},
    routes,clock:now});
  const currentAndDestination=async(ctx:RuntimeContext,value:DeliveryInput)=>{
    if(!registryExecution)throw new SessionHostAccessError();
    return registryExecution.currentAndDestination(ctx,value);
  };
  dispatcher=new SimpleNotificationDispatcher({scope:binding.scope,enabled:validation.deliveryEnabled,history,authorize,
    current:(ctx,value)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.current(ctx,value);},
    resolveDestination:(ctx,value)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.resolveDestination(ctx,value);},
    // Older Notifications builds continue to use the separate resolvers.
    ...{currentAndDestination},
    provider:destination=>router.provider(destination),attemptId:(ctx,id)=>history.attemptId(ctx,id),
    deliver:(ctx,request)=>{if(!registryExecution)throw new SessionHostAccessError();return registryExecution.deliver(ctx,request);},clock:now,
    afterObservation:async(ctx,record)=>{await ledger.reconcilePending(ctx,{kind:record.providerKind,accountId:record.providerAccountId});}});
  registryExecution=createProviderRegistryExecution({binding,coordinator:services.coordinator,codec:new ZoomPrivateCodec(keyring),ordinaryReader:reader,ordinarySource,dispatcher,router,routes,clock:now,parallelHandoffs:deliveryConcurrency>1,ownsCollection:services.providerRegistry.ownsCollection,
    ...(configuredRegistry!==undefined?{configuration:configuredRegistry}:{}),...(input.reminders?.staleData?{staleData:input.reminders.staleData}:{})});
  source=new SessionReminderWorkSource({scope:binding.scope,reader:registryExecution.reader,history,coordinator:services.coordinator,
    previewHistoryEligibility:dispatcher.checkHistoryEligibility.bind(dispatcher),routes,clock:now});
  const boundSourceRead=source.read.bind(source);
  const boundFixedDispatch=registryExecution.dispatch.bind(registryExecution);
  // Older Notifications packages have no in-process history repair to run.
  const recoverableDispatcher=dispatcher as SimpleNotificationDispatcher & {
    repairNoSendHistory?(ctx:RuntimeContext):Promise<void>;
  };
  const repairNoSendHistory=recoverableDispatcher.repairNoSendHistory?.bind(dispatcher);
  const workerOptions:ConstructorParameters<typeof SimpleNotificationWorker>[0]&{concurrency:number}={
    context,enabled:validation.deliveryEnabled,pollMs:input.automation.pollMs,concurrency:deliveryConcurrency,
    source:{read:(ctx:RuntimeContext,instant:string)=>{
      if(!sameContext(ctx,context))throw new SessionHostAccessError();
      return runAutomation(async()=>{
        try { await repairNoSendHistory?.(context); }
        catch { reportReminders(); }
        return boundSourceRead(context,instant,'due-only');
      });
    }},
    dispatcher:{dispatch:(ctx:RuntimeContext,input:DeliveryInput,signal?:AbortSignal)=>{if(!sameContext(ctx,context))throw new SessionHostAccessError();return runAutomation(()=>boundFixedDispatch(context,input,signal));}},
    clock:now,onError:()=>reportReminders()};
  const worker=new SimpleNotificationWorker(workerOptions);
  const components=Object.freeze({binding,events,services,reader,source,history,receipts,ledger,channels,router,dispatcher,worker});
  type Components=typeof components;
  const requests=new Set<AbortController>(),pending=new Set<Promise<unknown>>();
  let starting:Promise<void>|undefined,stopping:Promise<void>|undefined,stopped=false,drainFailed=false;
  const track=<T>(work:Promise<T>)=>{pending.add(work);void work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
  const runNative=<T>(ctx:AuthorizedMainContext,operation:(components:Components)=>Promise<T>)=>boundary.run(ctx,()=>operation(components));
  async function stop(){
    if(stopping)return stopping;
    stopped=true;automationLifetime.abort();boundary.beginStop();events.dispose();for(const request of requests)request.abort();
    stopping=(async()=>{
      await starting?.catch(()=>{});
      const results=await Promise.allSettled([services.tasks.stop(),worker.stop()]);
      while(pending.size)await Promise.allSettled([...pending]);await boundary.drain();
      // Own revocation can reject the final automation assertion after an otherwise
      // settled pass. Classify it only here, after every task and boundary has drained.
      const failed=results.filter((result):result is PromiseRejectedResult=>result.status==='rejected'&&!boundary.isStopCancellation(result.reason));
      if(failed.length||drainFailed){drainFailed=true;throw new AggregateError(failed.map(result=>result.reason),'Session runtime drain failed');}
      boundary.release();
    })();return stopping;
  }
  return {
    status:'ready' as const,runtime,runtimeInstanceId:input.runtimeInstanceId,configuration:freezeDto(configuration),limits,clock,
    verifier:Object.freeze({authenticate:input.verifier.authenticate.bind(input.verifier),webhook:input.verifier.webhook.bind(input.verifier)}),components,runNative,
    track,
    requestController(){if(stopped)throw new SessionHostAccessError();const controller=new AbortController();requests.add(controller);return {controller,release:()=>requests.delete(controller)};},
    runRequest<T>(request:SessionHostRequest,authority:VerifiedSessionHostRequest,signal:AbortSignal,operation:(components:Components)=>Promise<T>){
      return boundary.run(authority.context,()=>operation(components),{authority,resources:request.resources,signal});
    },
    async start(){
      if(stopped)throw new SessionHostAccessError();if(starting)return starting;if(!validation.maintenanceEnabled&&!validation.deliveryEnabled)return;
      starting=boundary.run(context,async()=>{
        try{await services.tasks.start();if(stopped)throw new SessionHostAccessError();if(validation.deliveryEnabled)await worker.start();}
        catch(error){
          // Close both partially started loops. Failure never releases ownership.
          stopped=true;automationLifetime.abort();boundary.beginStop();events.dispose();for(const request of requests)request.abort();
          const result=await Promise.allSettled([services.tasks.stop(),worker.stop()]);
          if(result.some(item=>item.status==='rejected')){drainFailed=true;throw new AggregateError([error,...result.filter((item):item is PromiseRejectedResult=>item.status==='rejected').map(item=>item.reason)],'Session runtime partial start failed to drain');}
          throw error;
        }
      },undefined,automationLifetime.signal);return starting;
    },stop,
  };
}
export type SessionRuntime=ReturnType<typeof createSessionRuntime>;
export type ReadySessionRuntime=Extract<SessionRuntime,{status:'ready'}>;
