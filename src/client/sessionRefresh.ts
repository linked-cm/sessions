/** Host lifecycle only; no account credentials, query results or provider URLs. */
export interface SessionRefreshEnvironment {
  isVisible(): boolean;
  isOnline(): boolean;
  subscribe(listener: () => void): () => void;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}


/** Call on the client only. Importing this module reads no browser globals. */
export function browserSessionRefreshEnvironment(): SessionRefreshEnvironment | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const browser = window;
  const page = document;
  return {
    isVisible: () => page.visibilityState !== 'hidden',
    isOnline: () => browser.navigator.onLine !== false,
    subscribe(listener) {
      page.addEventListener('visibilitychange', listener);
      for (const event of ['focus', 'pageshow', 'online', 'offline']) {
        browser.addEventListener(event, listener);
      }
      return () => {
        page.removeEventListener('visibilitychange', listener);
        for (const event of ['focus', 'pageshow', 'online', 'offline']) {
          browser.removeEventListener(event, listener);
        }
      };
    },
    setTimer: (callback, delayMs) => browser.setTimeout(callback, delayMs),
    clearTimer: handle => browser.clearTimeout(handle as number),
  };
}
