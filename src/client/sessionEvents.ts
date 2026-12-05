import {parseSessionChange} from '../contracts/events.js';
import type {SessionViewRefresher} from '../contracts/events.js';
import type {SessionRefreshEnvironment} from './sessionRefresh.js';

export interface SessionScopedRefresher extends SessionViewRefresher {
  /** Abort owned reads and clear private view data; late results must be ignored. */
  clear(): void;
}
/** The host owns rendered state. This adapter owns only request/generation lifetime. */
export function createSessionDtoRefresher<T>(options: {
  read(signal: AbortSignal): Promise<T>;
  apply(value: T): void;
  clear(): void;
}): SessionScopedRefresher {
  let generation = 0;
  let running: {controller: AbortController; promise: Promise<void>} | undefined;
  return {
    refresh() {
      if (running) return running.promise;
      const current = generation, controller = new AbortController();
      const ticket = {controller, promise: Promise.resolve()};
      running = ticket;
      ticket.promise = Promise.resolve().then(() => {
        if (controller.signal.aborted) return;
        return options.read(controller.signal).then(value => {
          if (generation === current && !controller.signal.aborted) options.apply(value);
        });
      }).finally(() => { if (running === ticket) running = undefined; });
      return ticket.promise;
    },
    clear() {
      generation++;
      running?.controller.abort();
      running = undefined;
      options.clear();
    },
  };
}

export interface SessionEventScope {
  /** Includes principal/app/resource/runtime identity. Not an authorization claim. */
  key: string;
  /** Host authenticated fetch to its fixed endpoint. Fresh auth on every invocation;
   * no URL credentials, native EventSource, or shared proof reuse on reconnect. */
  connect(signal: AbortSignal): Promise<Response>;
  refreshers: readonly SessionScopedRefresher[];
}
export interface SessionEventClientOptions {
  environment: SessionRefreshEnvironment;
  reconnectDelayMs: number;
  /** Technical bound on one incomplete SSE frame, not a domain/participant limit. */
  maxFrameChars: number;
  onError?(error: unknown): void;
}
export interface SessionEventClient {
  setScope(scope: SessionEventScope | null): void;
  refreshNow(): void;
  dispose(): void;
}

/** Incremental UTF-8/SSE parser. Incomplete EOF frames are discarded, never replayed. */
export async function consumeSessionEventStream(
  body: ReadableStream<Uint8Array>, signal: AbortSignal, maxFrameChars: number, hint: () => void,
): Promise<void> {
  if (!Number.isSafeInteger(maxFrameChars) || maxFrameChars <= 0) throw new RangeError('A positive frame bound is required');
  const reader = body.getReader(), decoder = new TextDecoder('utf-8', {fatal: true});
  let line = '', data: string[] = [], event = '', chars = 0, skipLF = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  const acceptLine = () => {
    if (!line) {
      if (data.length && (!event || event === 'session-updated')) {
        try { if (parseSessionChange(JSON.parse(data.join('\n')))) hint(); } catch { /* Invalid hint is ignored. */ }
      }
      data = []; event = ''; chars = 0;
    } else if (!line.startsWith(':')) {
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      if (field === 'event') event = value;
      // id/retry/unknown fields convey no replay, authority or retry configuration.
    }
    line = '';
  };
  try {
    if (signal.aborted) return;
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted || chunk.done) break;
      for (const char of decoder.decode(chunk.value, {stream: true})) {
        if (skipLF) { skipLF = false; if (char === '\n') continue; }
        if (++chars > maxFrameChars) throw new RangeError('Session event frame exceeds configured bound');
        if (char === '\r' || char === '\n') { acceptLine(); skipLF = char === '\r'; }
        else line += char;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Owns transport/lifecycle only. Existing Core handles and safe DTOs own their data. */
export function createSessionEventClient(options: SessionEventClientOptions): SessionEventClient {
  if (!Number.isFinite(options.reconnectDelayMs) || options.reconnectDelayMs <= 0 ||
      !Number.isSafeInteger(options.maxFrameChars) || options.maxFrameChars <= 0) throw new RangeError('Finite reconnect delay and frame bound are required');
  const environment = options.environment;
  const reconnectDelayMs = options.reconnectDelayMs, maxFrameChars = options.maxFrameChars;
  let scope: SessionEventScope | null = null, generation = 0, disposed = false;
  let connection: AbortController | null = null, timer: {handle: unknown} | null = null;
  let unsubscribe: (() => void) | null = null;
  let batch: object | null = null, queued = false, scheduled = false, refreshGeneration = 0;
  const report = (error: unknown) => { try { options.onError?.(error); } catch { /* Isolate host telemetry. */ } };
  const active = () => !disposed && scope !== null && environment.isOnline() && environment.isVisible();
  const clearTimer = () => { if (timer) { environment.clearTimer(timer.handle); timer = null; } };
  const clearViews = () => { refreshGeneration++; batch = null; queued = false; scheduled = false; for (const view of scope?.refreshers ?? []) { try { view.clear(); } catch (error) { report(error); } } };
  const refreshNow = () => {
    if (!active()) return;
    if (batch) { queued = true; return; }
    if (scheduled) return;
    scheduled = true;
    const current = generation, currentRefresh = refreshGeneration;
    queueMicrotask(() => {
      if (current !== generation || currentRefresh !== refreshGeneration) return;
      scheduled = false;
      if (!active()) return;
      const ticket = {}; batch = ticket;
      const refreshers = scope!.refreshers;
      void Promise.all(refreshers.map(async view => {
        if (current !== generation || currentRefresh !== refreshGeneration || !active()) return;
        try { await view.refresh(); } catch (error) { if (current === generation && currentRefresh === refreshGeneration) report(error); }
      })).finally(() => {
        if (current !== generation || currentRefresh !== refreshGeneration || batch !== ticket) return;
        batch = null;
        if (queued) { queued = false; refreshNow(); }
      });
    });
  };
  const scheduleReconnect = () => {
    clearTimer();
    if (!active()) return;
    const current = generation, ticket = {handle: undefined as unknown}; timer = ticket;
    ticket.handle = environment.setTimer(() => {
      if (timer !== ticket) return;
      timer = null;
      if (current === generation) connect();
    }, reconnectDelayMs);
  };
  const connect = () => {
    if (!active() || connection) return;
    clearTimer();
    const controller = new AbortController(), current = generation, selected = scope!;
    connection = controller;
    void (async () => {
      try {
        const response = await selected.connect(controller.signal);
        if (controller.signal.aborted || current !== generation) { await response.body?.cancel(); return; }
        if (!response.ok || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream' || !response.body) {
          await response.body?.cancel();
          throw new Error('Authenticated session stream unavailable');
        }
        // Refetch only after stream admission, including reconnect without replay.
        refreshNow();
        await consumeSessionEventStream(response.body, controller.signal, maxFrameChars, refreshNow);
      } catch (error) {
        if (!controller.signal.aborted && current === generation) { clearViews(); report(error); }
      } finally {
        if (connection === controller) { clearViews(); connection = null; scheduleReconnect(); }
      }
    })();
  };
  const lifecycle = () => {
    if (!active()) {
      clearTimer();
      connection?.abort(); connection = null;
      clearViews();
      return;
    }
    refreshNow(); connect();
  };
  const reset = () => {
    generation++;
    clearTimer(); connection?.abort(); connection = null;
    unsubscribe?.(); unsubscribe = null;
    batch = null; queued = false; scheduled = false;
    clearViews();
  };
  return {
    setScope(next) {
      if (disposed) return;
      if (next && (typeof next.key !== 'string' || !next.key.trim() || typeof next.connect !== 'function' ||
          !Array.isArray(next.refreshers) || next.refreshers.some(view => typeof view.refresh !== 'function' || typeof view.clear !== 'function'))) {
        throw new TypeError('An authenticated stream scope with scoped refreshers is required');
      }
      // Even the same key may carry a replaced host/credential closure.
      reset();
      scope = next ? {...next, refreshers: [...next.refreshers]} : null;
      if (scope) { unsubscribe = environment.subscribe(lifecycle); connect(); }
    },
    refreshNow,
    dispose() { if (disposed) return; disposed = true; reset(); scope = null; },
  };
}
