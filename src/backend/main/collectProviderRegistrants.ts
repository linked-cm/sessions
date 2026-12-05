import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {ProviderRegistration, ProviderRegistrationRef, ProviderSessionRef, RegistrationState, SessionProvider} from '../../contracts/provider.js';
import {identifier} from './context.js';

export interface ProviderRegistrantCollectionRequest {
  readonly occurrenceId: string;
  readonly ref: Readonly<ProviderSessionRef>;
}
export interface CollectedOccurrenceRegistrants {
  readonly occurrenceId: string;
  readonly ref: Readonly<ProviderSessionRef>;
  readonly registrants: readonly Readonly<ProviderRegistration>[];
}
export interface ProviderRegistrantCollection {
  readonly complete: true;
  readonly occurrences: readonly CollectedOccurrenceRegistrants[];
}

/** Finite incomplete collection. Message and code are constants; nothing from the provider is attached. */
export class ProviderRegistrantCollectionError extends Error {
  readonly code = 'incomplete-collection';
  constructor() {
    super('Provider registrant collection is incomplete');
    this.name = 'ProviderRegistrantCollectionError';
  }
}

const states = new Set<RegistrationState>(['pending', 'approved', 'rejected', 'cancelled', 'waitlisted']);

function incomplete(): never {
  throw new ProviderRegistrantCollectionError();
}

function guard<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new ProviderRegistrantCollectionError();
  }
}

/** Index snapshot. Caller iterators, map, and slice are not used. */
function ownElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) incomplete();
  const length = value.length;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) incomplete();
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!(index in value)) incomplete();
    copy.push(value[index]);
  }
  return copy;
}

/** Structural main copy for the provider call. This is not host authentication. */
function copyContext(value: AuthorizedMainContext): AuthorizedMainContext {
  return guard(() => {
    const branchId = value.branchId;
    const organizationId = value.organizationId;
    const applicationId = value.applicationId;
    const environmentId = value.environmentId;
    const actorId = value.actorId;
    if (branchId !== 'main') incomplete();
    return Object.freeze({
      organizationId: identifier(organizationId),
      applicationId: identifier(applicationId),
      environmentId: identifier(environmentId),
      actorId: identifier(actorId),
      branchId: 'main' as const,
    });
  });
}

function copySessionRef(value: ProviderSessionRef): Readonly<ProviderSessionRef> {
  return guard(() => {
    const connectionId = value.connectionId;
    const providerSessionId = value.providerSessionId;
    const providerOccurrenceId = value.providerOccurrenceId;
    const ref: ProviderSessionRef = {connectionId: identifier(connectionId), providerSessionId: identifier(providerSessionId)};
    if (providerOccurrenceId !== undefined) ref.providerOccurrenceId = identifier(providerOccurrenceId);
    return Object.freeze(ref);
  });
}

function sameSessionRef(left: ProviderSessionRef, right: ProviderSessionRef): boolean {
  return left.connectionId === right.connectionId
    && left.providerSessionId === right.providerSessionId
    && left.providerOccurrenceId === right.providerOccurrenceId;
}

function copyRegistrantRef(owner: Readonly<ProviderSessionRef>, value: ProviderRegistrationRef): Readonly<ProviderRegistrationRef> {
  return guard(() => {
    const connectionId = value.connectionId;
    const providerSessionId = value.providerSessionId;
    const providerRegistrantId = value.providerRegistrantId;
    const providerOccurrenceId = value.providerOccurrenceId;
    const copiedConnectionId = identifier(connectionId);
    const copiedProviderSessionId = identifier(providerSessionId);
    const copiedProviderRegistrantId = identifier(providerRegistrantId);
    const copiedProviderOccurrenceId = providerOccurrenceId === undefined ? undefined : identifier(providerOccurrenceId);
    if (copiedConnectionId !== owner.connectionId || copiedProviderSessionId !== owner.providerSessionId || copiedProviderOccurrenceId !== owner.providerOccurrenceId) incomplete();
    const ref: ProviderRegistrationRef = {
      connectionId: copiedConnectionId,
      providerSessionId: copiedProviderSessionId,
      providerRegistrantId: copiedProviderRegistrantId,
      ...(copiedProviderOccurrenceId !== undefined ? {providerOccurrenceId: copiedProviderOccurrenceId} : {}),
    };
    return Object.freeze(ref);
  });
}

function copyRegistration(owner: Readonly<ProviderSessionRef>, value: ProviderRegistration): Readonly<ProviderRegistration> {
  return guard(() => {
    if (value === null || typeof value !== 'object') incomplete();
    const ref = value.ref;
    const email = value.email;
    const state = value.state;
    const joinUrl = value.joinUrl;
    if (typeof email !== 'string' || !states.has(state)) incomplete();
    const registration: ProviderRegistration = {ref: copyRegistrantRef(owner, ref), email, state};
    if (joinUrl !== undefined) {
      if (typeof joinUrl !== 'string') incomplete();
      registration.joinUrl = joinUrl;
    }
    return Object.freeze(registration);
  });
}

function sameRegistration(left: Readonly<ProviderRegistration>, right: Readonly<ProviderRegistration>): boolean {
  return left.email === right.email && left.state === right.state && left.joinUrl === right.joinUrl;
}

interface PreparedRequest {
  readonly occurrenceId: string;
  readonly ref: Readonly<ProviderSessionRef>;
}

function prepare(requests: readonly ProviderRegistrantCollectionRequest[]): PreparedRequest[] {
  return guard(() => {
    const listed = ownElements(requests);
    if (listed.length === 0) incomplete();
    const prepared: PreparedRequest[] = [];
    const byOccurrence = new Map<string, PreparedRequest>();
    for (let index = 0; index < listed.length; index += 1) {
      const request = listed[index];
      if (request === null || typeof request !== 'object') incomplete();
      const source = request as ProviderRegistrantCollectionRequest;
      const occurrenceId = source.occurrenceId;
      const ref = source.ref;
      const copiedOccurrenceId = identifier(occurrenceId);
      const copiedRef = copySessionRef(ref);
      const existing = byOccurrence.get(copiedOccurrenceId);
      if (existing) {
        if (!sameSessionRef(existing.ref, copiedRef)) incomplete();
        continue;
      }
      const job: PreparedRequest = Object.freeze({occurrenceId: copiedOccurrenceId, ref: copiedRef});
      byOccurrence.set(copiedOccurrenceId, job);
      prepared.push(job);
    }
    return prepared;
  });
}

function readPage(value: unknown): {items: readonly unknown[]; nextCursor?: string} {
  return guard(() => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) incomplete();
    const page = value as {items?: unknown; nextCursor?: unknown};
    const itemsValue = page.items;
    const items = ownElements(itemsValue);
    const nextCursor = page.nextCursor;
    if (nextCursor === undefined) return {items};
    return {items, nextCursor: identifier(nextCursor)};
  });
}

export class MainProviderRegistrantCollector {
  private readonly listRegistrants: SessionProvider['listRegistrants'];
  constructor(provider: Pick<SessionProvider, 'listRegistrants'>) {
    this.listRegistrants = provider.listRegistrants.bind(provider);
  }
  async collect(context: AuthorizedMainContext, requests: readonly ProviderRegistrantCollectionRequest[]): Promise<ProviderRegistrantCollection> {
    const ctx = copyContext(context);
    const jobs = prepare(requests);
    const occurrences: CollectedOccurrenceRegistrants[] = [];
    for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
      const job = jobs[jobIndex]!;
      const seen = new Set<string>();
      const rows = new Map<string, Readonly<ProviderRegistration>>();
      let cursor: string | undefined;
      for (;;) {
        let page: unknown;
        try {
          page = await this.listRegistrants(ctx, job.ref, cursor);
        } catch {
          incomplete();
        }
        const parsed = readPage(page);
        for (let itemIndex = 0; itemIndex < parsed.items.length; itemIndex += 1) {
          const row = copyRegistration(job.ref, parsed.items[itemIndex] as ProviderRegistration);
          const previous = rows.get(row.ref.providerRegistrantId);
          if (previous) {
            if (!sameRegistration(previous, row)) incomplete();
            continue;
          }
          rows.set(row.ref.providerRegistrantId, row);
        }
        if (parsed.nextCursor === undefined) break;
        if (seen.has(parsed.nextCursor)) incomplete();
        seen.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      }
      const registrants: Readonly<ProviderRegistration>[] = [];
      for (const row of rows.values()) registrants.push(row);
      occurrences.push(Object.freeze({
        occurrenceId: job.occurrenceId,
        ref: job.ref,
        registrants: Object.freeze(registrants),
      }));
    }
    return Object.freeze({complete: true as const, occurrences: Object.freeze(occurrences)});
  }
}
