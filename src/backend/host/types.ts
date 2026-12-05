import type {RuntimeContext} from '@linked.cm/notifications';
import type {ChannelAdapterOptions,ChannelRepositoryOptions,LinkedEmailOptions,ZeptoMailOptions,WhatsAppOptions,PushOptions,InboxBodyStore,NotificationTemplateDefinition} from '@linked.cm/notifications/channels';
import type {AuthorizedMainContext,SessionOrganizerOperation} from '../../index.js';
import type {SessionRuntimeBinding,SessionStartupConfiguration} from '../configuration.js';
import type {MainZoomServicesOptions} from '../main/composition.js';
import type {MainSessionBinding} from '../main/context.js';
import type {SessionEventClock} from '../live/SessionEvents.js';
import type {GraphSessionReminderReaderOptions} from '../reminders/GraphSessionReminderReader.js';
import type {SessionJoinRoutes} from '../../calendar/toCalendarEvent.js';
import type {ZoomWebhookBinding} from '../providers/zoom/ZoomWebhookVerification.js';

export type SessionHostOperation=`organizer.${SessionOrganizerOperation}` |
  `registration.${'register'|'previewIdentityChange'|'confirmIdentityChange'|'cancelRegistration'|'resolveJoin'}` |
  'events'|'webhook'|'deauthorization';
export type SessionHostResource={readonly kind:'connection'|'occurrence'|'registration'|'preview'|'operation'|'session';readonly id:string}|
  {readonly kind:'collection'};
/** Correlation material, NOT a proof or an authentication result. */
export interface SessionHostRequest {
  readonly operation:SessionHostOperation;readonly method:'POST';readonly url:string;
  readonly bodyBytes:readonly number[];readonly bodySha256:string;
  readonly resources:readonly SessionHostResource[];
  readonly runtime:Readonly<SessionRuntimeBinding>;readonly runtimeInstanceId:string;
}
/** Returned only by the host's actual authenticated, retained proof/session verifier.
 * Structural fields and a matching digest alone never establish authority. */
export interface VerifiedSessionHostRequest {
  readonly context:AuthorizedMainContext;
  readonly method:'POST';readonly url:string;readonly bodySha256:string;
  readonly runtime:Readonly<SessionRuntimeBinding>;readonly runtimeInstanceId:string;
  readonly expiresAt:number;
  /** Recheck current session/grant, operation, resource ownership and runtime. */
  authorize(resources:readonly SessionHostResource[]):Promise<void>;
  /** Synchronous retained binding/deadline check after the final owned await. */
  isCurrent():boolean;
  /** Idempotently close the original correlation, including aborted requests. */
  close():void;
}
export interface SessionHostVerifier {
  authenticate(request:SessionHostRequest,headers:Readonly<Record<string,string>>,signal:AbortSignal):Promise<VerifiedSessionHostRequest>;
  /** Verified provider account/connection selection and server-side secret resolution.
   * Zoom's raw-body signature is additionally verified by MainZoomWebhook. */
  webhook(request:SessionHostRequest,context:AuthorizedMainContext,headers:Readonly<Record<string,string>>,signal:AbortSignal):Promise<ZoomWebhookBinding & {context:AuthorizedMainContext}>;
}
type AdapterInput<T>=Omit<T,keyof ChannelAdapterOptions> & Pick<ChannelAdapterOptions,'providerAccountId'>;
export type SessionHostChannel=
  | {kind:'linked-email';options:AdapterInput<LinkedEmailOptions>}
  | {kind:'zeptomail';options:AdapterInput<ZeptoMailOptions>}
  | {kind:'whatsapp';options:AdapterInput<WhatsAppOptions>}
  | {kind:'push';options:AdapterInput<PushOptions>}
  | {kind:'in-app';options:{providerAccountId:string;bodies:InboxBodyStore}};
export interface SessionRuntimeOptions {
  /** Optional backend-only finite registry failure observation; never awaited. */
  onProviderRegistryDiagnostic?:MainZoomServicesOptions['onProviderRegistryDiagnostic'];
  configuration?:SessionStartupConfiguration;
  binding?:MainSessionBinding;
  runtime:SessionRuntimeBinding;runtimeInstanceId:string;
  /** Current physical/process binding; construction does not invoke this port. */
  isCurrent():boolean;
  /** Available references only; construction never resolves values. */
  availableSecretNames:ReadonlySet<string>;
  verifier:SessionHostVerifier;
  clock:SessionEventClock;
  limits:{requestMs:number;streamMs:number;authorizationIntervalMs:number;maxBodyBytes:number};
  keyring:MainZoomServicesOptions['keyring'];
  oauth:{stateLifetimeMs:number;fetcher?:typeof fetch} & ({clientSecret:string;resolveClientSecret?:never}|{clientSecret?:never;resolveClientSecret:()=>Promise<string>});
  authorizeOrganizer:MainZoomServicesOptions['authorizeOrganizer'];
  authorizeProvider:MainZoomServicesOptions['authorizeProvider'];
  registration:MainZoomServicesOptions['registration'];
  /** Separate current host policy for automation/native backend and receipt calls. */
  authorizeNotification(ctx:RuntimeContext):Promise<void>;
  channels:{repository:Omit<ChannelRepositoryOptions,'binding'|'clock'>;templates:readonly NotificationTemplateDefinition[];adapters:readonly SessionHostChannel[]};
  reminders?:{staleData?:GraphSessionReminderReaderOptions['staleData'];routes?:SessionJoinRoutes};
  automation:{auditLoopMs:number;pollMs:number;deliveryConcurrency?:number;onError(error:unknown):void};
}
export class SessionHostAccessError extends Error {
  readonly code='access-denied';constructor(){super('Session request unavailable');this.name='SessionHostAccessError';}
}
