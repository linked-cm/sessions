import type {DeliveryInput, NotificationDispatcher, NotificationWorkerControl} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from './runtime.js';

/** Rebuild computed inputs from current main domain facts and explicit host policy. No saved queue. */
export interface SessionReminderWorkSource {
  read(ctx: AuthorizedMainContext, now: string): Promise<readonly DeliveryInput[]>;
}
/** Injected notification ports only. Sessions never receives channel credentials. */
export interface SessionNotificationPorts {
  source: SessionReminderWorkSource;
  dispatcher: NotificationDispatcher;
  worker: NotificationWorkerControl;
}
