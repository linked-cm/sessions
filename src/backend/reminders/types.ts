import type {DeliveryHistoryPort,DeliveryInput,DeliveryRecord,DeliverySuppression,Destination,RuntimeContext,RuntimeScope} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from '../../index.js';
import type {SessionCalendarOccurrence,SessionJoinRoutes} from '../../calendar/toCalendarEvent.js';
import type {ReminderPolicy} from '../../contracts/management.js';
export type {ReminderPolicy} from '../../contracts/management.js';

export interface ReminderOccurrence extends SessionCalendarOccurrence {sessionId:string;connectionId:string;providerSessionId:string}
export interface ReminderRegistration {
  id:string;personId:string;revision:string;state:string;operationState:string;
  coverageScope:string;coveredOccurrenceIds:readonly string[];
}
export interface ReminderDestination extends Destination {verified:boolean;revokedAt?:string}
export interface RegistryReminderAudience {
  source:'provider-registry';
  member?:{id:string;personId:string;aliasId:string;revision:string;dataRevision:string;completedObservationRevision:string};
  currentEligible:boolean;cancellationEligible:boolean;selectionRevision:string;
  coverageRevision?:string;health?:string;
}
export interface ReminderSnapshot {
  occurrence:ReminderOccurrence;policy?:ReminderPolicy;registrations:readonly ReminderRegistration[];
  destinations:readonly ReminderDestination[];personId:string;
  /** False while a graph projection is incomplete; occurrence facts use the last complete observation when available. */
  scheduleComplete?:boolean;
  /** Absent for an ordinary account audience. A present value is never read as an account registration. */
  registry?:RegistryReminderAudience;
}
export interface ReminderScheduleFacts {startUtc:string;endUtc:string;timezone:string;state:string;title:string}
/** Business schedule observation, never desired work. at is observation time, not provider mutation time. */
export interface ReminderScheduleObservation extends ReminderScheduleFacts {
  occurrenceId:string;revision:string;scheduleFingerprint:string;
  change?:{id:string;at:string;previous:ReminderScheduleFacts};
}
export interface ReminderBatch {
  snapshots:readonly ReminderSnapshot[];observations:readonly ReminderScheduleObservation[];
  /** Includes incomplete occurrences with no complete schedule available to project. */
  staleOccurrenceIds?:readonly string[];
}
export interface ReminderDomainReader {
  /** Authenticate exact private main binding before any graph read. */
  admit(ctx:RuntimeContext):Promise<AuthorizedMainContext>;
  read(ctx:AuthorizedMainContext,occurrenceIds?:readonly string[]):Promise<ReminderBatch>;
  readForPlanning?(ctx:AuthorizedMainContext):Promise<ReminderBatch>;
  saveObservation(ctx:AuthorizedMainContext,value:ReminderScheduleObservation):Promise<void>;
  trySaveObservation?(ctx:AuthorizedMainContext,value:ReminderScheduleObservation):Promise<boolean>;
}
export interface ReminderProjectionOptions {routes:SessionJoinRoutes;now:string}
export interface SessionReminderWorkSourceOptions {
  scope:RuntimeScope & {branchId:'main'};
  reader:ReminderDomainReader;
  history:Pick<DeliveryHistoryPort,'read'>&{readMany?(ctx:RuntimeContext,keys:readonly string[]):Promise<readonly DeliveryRecord[]>};
  /** Bound to the actual N3 dispatcher; retains its process-local safe-retry decision without duplicating policy. */
  previewHistoryEligibility(ctx:RuntimeContext,input:DeliveryInput):Promise<DeliverySuppression|null>;
  /** Share the S3 coordinator in the one designated process. */
  coordinator:{run<T>(key:string,operation:()=>Promise<T>):Promise<T>};
  routes:SessionJoinRoutes;clock?:()=>Date;
}
export type ReminderHistory = readonly DeliveryRecord[];
export type ReminderWork = readonly DeliveryInput[];
