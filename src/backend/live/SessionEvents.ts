import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {parseSessionChange, type SessionChange, type SessionChangePublisher} from '../../contracts/events.js';

export interface SessionEventClock {
  now(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}
interface SessionEventSubscriptionBase {
  /** Server-resolved identity/scope, never browser-provided authority. */
  context: AuthorizedMainContext;
  /** Host's earliest grant/session/request deadline, in epoch milliseconds. */
  expiresAt: number;
  signal: AbortSignal;
  /** Recheck the retained authenticated request, current app/resource activation,
   * runtime binding and every selected session. In explicit collection mode an
   * empty list requires current main-app collection authority, never a wildcard.
   * Reject/false closes the stream.
   * This must not replay an already consumed DPoP verifier. */
  authorize(context: AuthorizedMainContext, sessionIds: readonly string[]): Promise<boolean>;
}
export type SessionEventSubscription = SessionEventSubscriptionBase & (
  | {mode?: 'sessions'; sessionIds: readonly string[]}
  | {
      /** Server-selected organizer collection, including an initially empty list. */
      mode: 'collection';
      sessionIds?: never;
      /** Recheck CURRENT app/session authority and actual ownership of this event
       * ID in the retained authenticated context, including runtime/resource bounds.
       * Reject/false drops that one event; the stream stays open (`authorize` still
       * guards the stream itself). */
      authorizeSession(context: AuthorizedMainContext, sessionId: string): Promise<boolean>;
    }
);
export interface SessionEventsOptions {
  clock: SessionEventClock;
  maxStreamDurationMs: number;
  authorizationIntervalMs: number;
}
interface Subscriber {
  context: AuthorizedMainContext;
  ids: ReadonlySet<string> | null;
  close(): void;
  offer(event: SessionChange): Promise<void>;
}
const positive = (value: number) => Number.isFinite(value) && value > 0;
function snapshotContext(value: AuthorizedMainContext): AuthorizedMainContext {
  const {organizationId, applicationId, environmentId, actorId, branchId} = value;
  if (branchId !== 'main' || ![organizationId, applicationId, environmentId, actorId].every(v => typeof v === 'string' && v.trim())) {
    throw new TypeError('A host-authorized main context is required');
  }
  return Object.freeze({organizationId, applicationId, environmentId, actorId, branchId});
}
function sameApp(a: AuthorizedMainContext, b: AuthorizedMainContext): boolean {
  return a.organizationId === b.organizationId && a.applicationId === b.applicationId &&
    a.environmentId === b.environmentId && a.branchId === b.branchId;
}

/** One explicitly composed app hub. No replay, durable cursor, or work on import. */
export class SessionEvents implements SessionChangePublisher {
  private readonly subscribers = new Set<Subscriber>();
  private disposed = false;
  private readonly closures = new Set<() => void>();
  constructor(private readonly options: SessionEventsOptions) {
    if (!positive(options.maxStreamDurationMs) || !positive(options.authorizationIntervalMs) ||
        typeof options.clock?.now !== 'function' || typeof options.clock.setTimer !== 'function' || typeof options.clock.clearTimer !== 'function') {
      throw new TypeError('Finite stream duration, authorization interval and a host clock are required');
    }
    // Caller mutation cannot silently relax configured bounds later.
    this.options = Object.freeze({...options});
  }

  async subscribe(input: SessionEventSubscription): Promise<Response> {
    const context = snapshotContext(input.context);
    const mode = input.mode ?? 'sessions';
    if (mode !== 'sessions' && mode !== 'collection') throw new TypeError('An explicit supported subscription mode is required');
    const authorizeSession = input.mode === 'collection' ? input.authorizeSession : undefined;
    if (mode === 'collection' && (input.sessionIds !== undefined || typeof authorizeSession !== 'function')) {
      throw new TypeError('Collection mode requires current per-session authority, without selected IDs');
    }
    const ids = Object.freeze(mode === 'collection' ? [] : Array.from(input.sessionIds ?? []));
    if ((mode === 'sessions' && !ids.length) || ids.some(id => typeof id !== 'string' || !id.trim()) || typeof input.authorize !== 'function' ||
        !Number.isFinite(input.expiresAt) || !input.signal) throw new TypeError('An authenticated bounded session subscription is required');
    const authorize = input.authorize;
    const signal = input.signal;
    const clock = this.options.clock;
    const startedAt = clock.now();
    const deadline = Math.min(input.expiresAt, startedAt + this.options.maxStreamDurationMs);
    if (!Number.isFinite(startedAt) || !Number.isFinite(deadline) || deadline <= startedAt || this.disposed || signal.aborted) {
      throw new Error('Session stream unavailable');
    }
    let closed = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let deadlineTimer: unknown;
    let checkTimer: unknown;
    let subscriber: Subscriber | undefined;
    let checking: Promise<void> | null = null;
    let checkingEvent: SessionChange | undefined;
    let coalescedDistinctHint = false;
    const pending = new Map<string, SessionChange>();
    let resolveClosed!: (value: false) => void;
    const closedResult = new Promise<false>(resolve => { resolveClosed = resolve; });
    const close = () => {
      if (closed) return;
      closed = true;
      resolveClosed(false);
      this.closures.delete(close);
      clock.clearTimer(deadlineTimer);
      clock.clearTimer(checkTimer);
      signal.removeEventListener('abort', close);
      if (subscriber) this.subscribers.delete(subscriber);
      pending.clear();
      try { controller?.close(); } catch { /* Reader cancellation already closed it. */ }
    };
    const active = () => !closed && !this.disposed && !signal.aborted && Number.isFinite(clock.now()) && clock.now() < deadline;
    const verify = async (authority: () => Promise<boolean>) => {
      if (!active()) { close(); return false; }
      let allowed = false;
      try { allowed = await Promise.race([Promise.resolve().then(() => active() ? authority() : false), closedResult]) === true; } catch { /* Fail closed. */ }
      if (!allowed || !active()) { close(); return false; }
      return true;
    };
    const check = () => verify(() => authorize(context, ids));
    // Deadline and abort ownership begin before the first asynchronous authority read.
    this.closures.add(close);
    signal.addEventListener('abort', close, {once: true});
    deadlineTimer = clock.setTimer(close, deadline - startedAt);
    if (!await check() || !active()) { close(); throw new Error('Session stream access denied'); }
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      cancel: close,
    });
    const scheduleCheck = () => {
      clock.clearTimer(checkTimer);
      if (active()) checkTimer = clock.setTimer(() => { void drain(); }, Math.min(this.options.authorizationIntervalMs, deadline - clock.now()));
    };
    const drain = (): Promise<void> => {
      if (checking) return checking;
      checking = (async () => {
        do {
          const entry = pending.entries().next().value;
          checkingEvent = entry?.[1];
          if (!await check() || !active()) { close(); return; }
          if (!entry) return;
          const [key, event] = entry;
          if (authorizeSession) {
            // One event this subscriber may not see is dropped, never a reason to end its stream:
            // the stream's own authority is rechecked by `check()` on every pass.
            let visible = false;
            try { visible = await Promise.race([Promise.resolve().then(() => active() ? authorizeSession(context, event.id) : false), closedResult]) === true; } catch { /* Fail closed: not delivered. */ }
            if (!active()) { close(); return; }
            if (!visible) {
              if (pending.get(key) === event) {
                // A denied replacement cannot refresh a change it displaced.
                if (coalescedDistinctHint) { close(); return; }
                pending.delete(key);
              }
              continue;
            }
            // The app permission may have changed while ownership was checked.
            if (!await check()) return;
          }
          // Every await adds a cancellation boundary, including successful authority.
          if (!active()) { close(); return; }
          if (pending.get(key) === event) {
            pending.delete(key);
            coalescedDistinctHint = false;
          }
          // Slow readers reconnect/refetch instead of accumulating an unbounded queue.
          if (!controller || (controller.desiredSize ?? 0) <= 0) { close(); return; }
          controller.enqueue(encoder.encode(`event: session-updated\ndata: ${JSON.stringify(event)}\n\n`));
        } while (pending.size && active());
      })().finally(() => { checkingEvent = undefined; checking = null; scheduleCheck(); });
      return checking;
    };
    subscriber = {context, ids: mode === 'collection' ? null : new Set(ids), close, offer(event) {
      if (!active()) { close(); return Promise.resolve(); }
      // Any collection hint causes a full authorized DTO read. Keep only its latest
      // pending hint, so newly created IDs cannot grow an unbounded backlog.
      const key = mode === 'collection' ? 'collection' : event.id;
      const queued = pending.get(key);
      if (mode === 'collection' && queued && queued !== checkingEvent && queued.id !== event.id) {
        coalescedDistinctHint = true;
      }
      pending.set(key, event);
      return drain();
    }};
    this.subscribers.add(subscriber);
    scheduleCheck();
    return new Response(stream, {headers: {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no'}});
  }

  async publish(value: AuthorizedMainContext, input: SessionChange): Promise<void> {
    const context = snapshotContext(value);
    const event = parseSessionChange(input);
    if (!event) throw new TypeError('Only identifier session change hints are permitted');
    if (this.disposed) return;
    await Promise.all([...this.subscribers].filter(s => sameApp(s.context, context) && (s.ids === null || s.ids.has(event.id))).map(s => s.offer(event)));
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const close of [...this.closures]) close();
  }
}
