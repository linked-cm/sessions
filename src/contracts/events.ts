import type {AuthorizedMainContext} from './runtime.js';
import {isSessionRecord} from './runtime.js';

/** An invalidation hint only. Reads must reauthorize; this is not a mutation acknowledgement. */
export interface SessionChange { type: 'session-updated'; id: string; revision?: string }
export interface SessionChangePublisher {
  /** Publish after domain commit. Publication failure does not undo the write. */
  publish(context: AuthorizedMainContext, event: SessionChange): Promise<void>;
}
export interface SessionViewRefresher { refresh(): Promise<void> }

/** Refuse extra fields rather than accidentally carrying private provider data to SSE. */
export function parseSessionChange(value: unknown): SessionChange | null {
  if (!isSessionRecord(value)) return null;
  try {
    if (Object.keys(value).some(key => !['type','id','revision'].includes(key))) return null;
    const hasRevision = 'revision' in value;
    const {type, id, revision} = value;
    if (type !== 'session-updated' || typeof id !== 'string' || !id.trim() ||
        (hasRevision && (typeof revision !== 'string' || !revision.trim()))) return null;
    return {type:'session-updated',id,...(typeof revision === 'string' ? {revision} : {})};
  } catch { return null; }
}
