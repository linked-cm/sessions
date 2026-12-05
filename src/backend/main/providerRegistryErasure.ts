import {DeliveryAttempt, NotificationDestination, NotificationReceipt} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {SessionProviderRegistrant} from '../../shapes/models.js';
import {mainScope, type MainSessionBinding, type MainSessionStore} from './context.js';
import {providerRegistrantIdentity, providerRegistryEmailReference} from './registryRouting.js';

const BATCH = 64;
function unconfirmed(): never { throw new Error('Provider registry erasure unconfirmed'); }
type Dataset = MainSessionBinding['dataset'];
type RegistrantPlan = {id: string; personId: string; reference?: string};
type DestinationPlan = {id: string; personId: string};
type AttemptPlan = {
  id: string; destinationId: string; operationId?: string; providerReceiptId?: string;
  providerKind?: string; providerAccountId?: string;
};
type ReceiptPlan = {
  id: string; attemptId?: string; operationId?: string; providerReceiptId?: string;
  providerKind?: string; providerAccountId?: string;
};
type ReceiptIdentifier = 'operationId' | 'providerReceiptId';

/** Deletes provider-registry rows for one disconnected Zoom connection. Intent and inbox rows stay: no object link proves them. */
export async function eraseConnectionProviderRegistry(store: MainSessionStore, ctx: AuthorizedMainContext, connectionId: string, accountId: string): Promise<void> {
  const dataset = store.binding.dataset;
  const registrants = await planRegistrants(store, dataset, ctx, connectionId, accountId);
  if (registrants.length === 0) return;
  const destinations = await planDestinations(dataset, ctx, registrants);
  const attempts = await planAttempts(dataset, ctx, destinations.map(destination => destination.id));
  const receipts = await planReceipts(dataset, ctx, attempts);
  await deleteReceipts(dataset, ctx, receipts);
  await absent(receipts.map(receipt => receipt.id), batch => NotificationReceipt.selectAll().where(p => mainScope(p, ctx).and(shapeIds(p, batch))).exec(dataset));
  if ((await planReceipts(dataset, ctx, attempts)).length > 0) unconfirmed();
  await deleteAttempts(dataset, ctx, attempts);
  await absent(attempts.map(attempt => attempt.id), batch => DeliveryAttempt.selectAll().where(p => mainScope(p, ctx).and(shapeIds(p, batch))).exec(dataset));
  if ((await planAttempts(dataset, ctx, destinations.map(destination => destination.id))).length > 0) unconfirmed();
  await deleteDestinations(dataset, ctx, destinations);
  await absent(destinations.map(destination => destination.id), batch => NotificationDestination.selectAll().where(p => mainScope(p, ctx).and(shapeIds(p, batch))).exec(dataset));
  if ((await planDestinations(dataset, ctx, registrants)).length > 0) unconfirmed();
  await deleteRegistrants(dataset, ctx, connectionId, accountId, registrants);
  await absent(registrants.map(registrant => registrant.id), batch => SessionProviderRegistrant.selectAll().where(p => mainScope(p, ctx).and(shapeIds(p, batch))).exec(dataset));
  if ((await planRegistrants(store, dataset, ctx, connectionId, accountId)).some(registrant => registrants.some(planned => planned.id === registrant.id))) unconfirmed();
}

async function planRegistrants(store: MainSessionStore, dataset: Dataset, ctx: AuthorizedMainContext, connectionId: string, accountId: string): Promise<RegistrantPlan[]> {
  const rows = await listed(SessionProviderRegistrant.selectAll().where(p => mainScope(p, ctx).and(p.connection.equals({id: connectionId})).and(p.providerAccountId.equals(accountId))).exec(dataset));
  const plans: RegistrantPlan[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const plan = readRegistrant(store, ctx, row, connectionId, accountId);
    if (!plan || seen.has(plan.id)) continue;
    seen.add(plan.id);
    plans.push(plan);
  }
  return plans;
}
function readRegistrant(store: MainSessionStore, ctx: AuthorizedMainContext, value: unknown, connectionId: string, accountId: string): RegistrantPlan | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) unconfirmed();
  if (!scopePresent(value)) unconfirmed();
  if (!scoped(value, ctx)) return undefined;
  const id = text(field(value, 'id'));
  const linkedConnection = relation(field(value, 'connection'));
  const sessionId = relation(field(value, 'session'));
  const occurrenceId = relation(field(value, 'occurrence'));
  const providerRegistrantId = text(field(value, 'providerRegistrantId'));
  const providerAccountId = text(field(value, 'providerAccountId'));
  const personId = text(field(value, 'personId'));
  const aliasId = text(field(value, 'aliasId'));
  if (linkedConnection !== connectionId || providerAccountId !== accountId) return undefined;
  if (!id || !sessionId || !occurrenceId || !providerRegistrantId || !personId || !aliasId) unconfirmed();
  const identity = providerRegistrantIdentity(store, ctx, {connectionId, sessionId, occurrenceId, providerRegistrantId});
  if (identity.id !== id || identity.personId !== personId || identity.aliasId !== aliasId) unconfirmed();
  const reference = providerRegistryEmailReference(identity.aliasId);
  const plan: RegistrantPlan = {id, personId};
  if (reference) plan.reference = reference;
  return plan;
}
async function planDestinations(dataset: Dataset, ctx: AuthorizedMainContext, registrants: readonly RegistrantPlan[]): Promise<DestinationPlan[]> {
  const byPerson = new Map<string, Set<string>>();
  for (const registrant of registrants) {
    if (!registrant.reference) continue;
    const references = byPerson.get(registrant.personId) ?? new Set<string>();
    references.add(registrant.reference);
    byPerson.set(registrant.personId, references);
  }
  const people = [...byPerson.keys()];
  if (people.length === 0) return [];
  const found = new Map<string, DestinationPlan>();
  for (const batch of chunk(people, BATCH)) {
    const rows = await listed(NotificationDestination.selectAll().where(p => {
      const scope = mainScope(p, ctx).and(p.channel.equals('email'));
      return scope.and(oneOrMany(id => p.personId.equals(id), ids => p.personId.oneOf(ids), batch));
    }).exec(dataset));
    for (const row of rows) {
      const destination = readDestination(row, ctx);
      if (destination === 'foreign') continue;
      const references = byPerson.get(destination.personId);
      if (destination.channel !== 'email' || !references?.has(destination.reference)) continue;
      found.set(destination.id, {id: destination.id, personId: destination.personId});
    }
  }
  return [...found.values()];
}
function readDestination(value: unknown, ctx: AuthorizedMainContext): DestinationPlan & {channel: string; reference: string} | 'foreign' {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !scopePresent(value)) unconfirmed();
  if (!scoped(value, ctx)) return 'foreign';
  const id = text(field(value, 'id'));
  const personId = text(field(value, 'personId'));
  const channel = text(field(value, 'channel'));
  const reference = text(field(value, 'privateDestinationReference'));
  if (!id || !personId || !channel || !reference) unconfirmed();
  return {id, personId, channel, reference};
}
async function planAttempts(dataset: Dataset, ctx: AuthorizedMainContext, destinationIds: readonly string[]): Promise<AttemptPlan[]> {
  const allowed = new Set(destinationIds);
  if (allowed.size === 0) return [];
  const found = new Map<string, AttemptPlan>();
  for (const batch of chunk([...allowed], BATCH)) {
    const rows = await listed(DeliveryAttempt.selectAll().where(p => mainScope(p, ctx).and(oneOrMany(id => p.destinationId.equals(id), ids => p.destinationId.oneOf(ids), batch))).exec(dataset));
    for (const row of rows) {
      const attempt = readAttempt(row, ctx);
      if (attempt === 'foreign' || !allowed.has(attempt.destinationId)) continue;
      found.set(attempt.id, attempt);
    }
  }
  return [...found.values()];
}
function readAttempt(value: unknown, ctx: AuthorizedMainContext): AttemptPlan | 'foreign' {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !scopePresent(value)) unconfirmed();
  if (!scoped(value, ctx)) return 'foreign';
  const id = text(field(value, 'id'));
  const destinationId = text(field(value, 'destinationId'));
  if (!id || !destinationId) unconfirmed();
  const attempt: AttemptPlan = {id, destinationId};
  const operationId = text(field(value, 'operationId'));
  const providerReceiptId = text(field(value, 'providerReceiptId'));
  const providerKind = text(field(value, 'providerKind'));
  const providerAccountId = text(field(value, 'providerAccountId'));
  if (operationId) attempt.operationId = operationId;
  if (providerReceiptId) attempt.providerReceiptId = providerReceiptId;
  if (providerKind) attempt.providerKind = providerKind;
  if (providerAccountId) attempt.providerAccountId = providerAccountId;
  return attempt;
}
async function planReceipts(dataset: Dataset, ctx: AuthorizedMainContext, attempts: readonly AttemptPlan[]): Promise<ReceiptPlan[]> {
  const byId = new Map(attempts.map(attempt => [attempt.id, attempt]));
  const chosen = new Map<string, ReceiptPlan>();
  for (const batch of chunk([...byId.keys()], BATCH)) {
    const rows = await listed(NotificationReceipt.selectAll().where(p => mainScope(p, ctx).and(
      oneOrMany(id => p.attempt.equals({id}), ids => p.attempt.oneOf(ids.map(id => ({id}))), batch),
    )).exec(dataset));
    for (const row of rows) {
      const receipt = readReceipt(row, ctx);
      if (receipt === 'foreign' || !receipt.attemptId) continue;
      const attempt = byId.get(receipt.attemptId);
      if (attempt && !providersDisagree(attempt, receipt) && !contradictsIdentifier(attempt, receipt)) chosen.set(receipt.id, receipt);
    }
  }
  const byProvider = new Map<string, {kind: string; account: string; attempts: AttemptPlan[]}>();
  for (const attempt of attempts) {
    if (!attempt.providerKind || !attempt.providerAccountId) continue;
    const kind = attempt.providerKind, account = attempt.providerAccountId;
    const key = JSON.stringify([kind, account]);
    const group = byProvider.get(key) ?? {kind, account, attempts: []};
    group.attempts.push(attempt);
    byProvider.set(key, group);
  }
  for (const {kind, account, attempts: providerAttempts} of byProvider.values()) {
    const candidates = new Map<string, ReceiptPlan>();
    const ownerIndexes = {
      operationId: new Map<string, Set<string>>(),
      providerReceiptId: new Map<string, Set<string>>(),
    };
    for (const field of ['operationId', 'providerReceiptId'] as const) {
      const values = providerAttempts.flatMap(attempt => attempt[field] ? [attempt[field]] : []);
      for (const batch of chunk(distinct(values), BATCH)) {
        const rows = await listed(NotificationReceipt.selectAll().where(p => mainScope(p, ctx)
          .and(p.providerKind.equals(kind)).and(p.providerAccountId.equals(account))
          .and(receiptIdentifier(p, field, batch))).exec(dataset));
        for (const row of rows) {
          const receipt = readReceipt(row, ctx);
          if (receipt === 'foreign' || receipt.attemptId || receipt.providerKind !== kind || receipt.providerAccountId !== account) continue;
          const id = receipt[field];
          if (id && batch.includes(id)) candidates.set(receipt.id, receipt);
        }
      }
    }
    for (const field of ['operationId', 'providerReceiptId'] as const) {
      const values = [...candidates.values()].flatMap(receipt => receipt[field] ? [receipt[field]] : []);
      for (const batch of chunk(distinct(values), BATCH)) {
        const bindings = await listed(DeliveryAttempt.selectAll().where(p => mainScope(p, ctx)
          .and(p.providerKind.equals(kind)).and(p.providerAccountId.equals(account))
          .and(receiptIdentifier(p, field, batch))).exec(dataset));
        for (const row of bindings) {
          const attempt = readAttempt(row, ctx);
          if (attempt === 'foreign' || attempt.providerKind !== kind || attempt.providerAccountId !== account) continue;
          const id = attempt[field];
          if (!id || !batch.includes(id)) continue;
          const owners = ownerIndexes[field].get(id) ?? new Set<string>();
          owners.add(attempt.id);
          ownerIndexes[field].set(id, owners);
        }
      }
    }
    for (const receipt of candidates.values()) {
      const operationOwners = receipt.operationId ? ownerIndexes.operationId.get(receipt.operationId) : undefined;
      const messageOwners = receipt.providerReceiptId ? ownerIndexes.providerReceiptId.get(receipt.providerReceiptId) : undefined;
      if (receipt.operationId && operationOwners?.size !== 1) continue;
      const owners = new Set([...(operationOwners ?? []), ...(messageOwners ?? [])]);
      if (owners.size !== 1) continue;
      const [owner] = owners;
      const attempt = owner === undefined ? undefined : byId.get(owner);
      if (attempt && !contradictsIdentifier(attempt, receipt)) chosen.set(receipt.id, receipt);
    }
  }
  return [...chosen.values()];
}
function receiptIdentifier<E>(
  query: Record<ReceiptIdentifier, {equals(id: string): E; oneOf(ids: string[]): E}>,
  field: ReceiptIdentifier, ids: readonly string[],
): E {
  return oneOrMany(id => query[field].equals(id), values => query[field].oneOf(values), ids);
}
function readReceipt(value: unknown, ctx: AuthorizedMainContext): ReceiptPlan | 'foreign' {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !scopePresent(value)) unconfirmed();
  if (!scoped(value, ctx)) return 'foreign';
  const id = text(field(value, 'id'));
  if (!id) unconfirmed();
  const receipt: ReceiptPlan = {id};
  const attemptId = relation(field(value, 'attempt'));
  const operationId = text(field(value, 'operationId'));
  const providerReceiptId = text(field(value, 'providerReceiptId'));
  const providerKind = text(field(value, 'providerKind'));
  const providerAccountId = text(field(value, 'providerAccountId'));
  if (attemptId) receipt.attemptId = attemptId;
  if (operationId) receipt.operationId = operationId;
  if (providerReceiptId) receipt.providerReceiptId = providerReceiptId;
  if (providerKind) receipt.providerKind = providerKind;
  if (providerAccountId) receipt.providerAccountId = providerAccountId;
  return receipt;
}
function contradictsIdentifier(attempt: AttemptPlan, receipt: ReceiptPlan): boolean {
  return Boolean((receipt.operationId && attempt.operationId && receipt.operationId !== attempt.operationId)
    || (receipt.providerReceiptId && attempt.providerReceiptId && receipt.providerReceiptId !== attempt.providerReceiptId));
}
function providersDisagree(attempt: AttemptPlan, receipt: ReceiptPlan): boolean {
  if (!attempt.providerKind || !attempt.providerAccountId || !receipt.providerKind || !receipt.providerAccountId) return false;
  return attempt.providerKind !== receipt.providerKind || attempt.providerAccountId !== receipt.providerAccountId;
}
async function deleteReceipts(dataset: Dataset, ctx: AuthorizedMainContext, receipts: readonly ReceiptPlan[]): Promise<void> {
  const byProvider = new Map<string, ReceiptPlan[]>();
  const byAttempt = new Map<string, string[]>();
  for (const receipt of receipts) {
    if (receipt.providerKind && receipt.providerAccountId) {
      const key = JSON.stringify([receipt.providerKind, receipt.providerAccountId]);
      const group = byProvider.get(key) ?? [];
      group.push(receipt);
      byProvider.set(key, group);
    } else if (receipt.attemptId) {
      const group = byAttempt.get(receipt.attemptId) ?? [];
      group.push(receipt.id);
      byAttempt.set(receipt.attemptId, group);
    } else unconfirmed();
  }
  for (const [key, group] of byProvider) {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 2) unconfirmed();
    const kind = parsed[0];
    const account = parsed[1];
    if (typeof kind !== 'string' || typeof account !== 'string' || !kind || !account) unconfirmed();
    await deleteIds(group.map(receipt => receipt.id), batch => NotificationReceipt.deleteWhere(p => mainScope(p, ctx).and(shapeIds(p, batch)).and(p.providerKind.equals(kind)).and(p.providerAccountId.equals(account))).exec(dataset));
  }
  for (const [attemptId, ids] of byAttempt) {
    await deleteIds(ids, batch => NotificationReceipt.deleteWhere(p => mainScope(p, ctx).and(shapeIds(p, batch)).and(p.attempt.equals({id: attemptId}))).exec(dataset));
  }
}
async function deleteAttempts(dataset: Dataset, ctx: AuthorizedMainContext, attempts: readonly AttemptPlan[]): Promise<void> {
  const byId = new Map(attempts.map(attempt => [attempt.id, attempt]));
  await deleteIds(attempts.map(attempt => attempt.id), batch => {
    const destinationIds = distinct(batch.map(id => byId.get(id)?.destinationId).filter((id): id is string => typeof id === 'string'));
    if (destinationIds.length === 0) unconfirmed();
    return DeliveryAttempt.deleteWhere(p => mainScope(p, ctx).and(shapeIds(p, batch)).and(oneOrMany(id => p.destinationId.equals(id), ids => p.destinationId.oneOf(ids), destinationIds))).exec(dataset);
  });
}
async function deleteDestinations(dataset: Dataset, ctx: AuthorizedMainContext, destinations: readonly DestinationPlan[]): Promise<void> {
  const byId = new Map(destinations.map(destination => [destination.id, destination]));
  await deleteIds(destinations.map(destination => destination.id), batch => {
    const personIds = distinct(batch.map(id => byId.get(id)?.personId).filter((id): id is string => typeof id === 'string'));
    if (personIds.length === 0) unconfirmed();
    return NotificationDestination.deleteWhere(p => mainScope(p, ctx).and(shapeIds(p, batch)).and(p.channel.equals('email')).and(oneOrMany(id => p.personId.equals(id), ids => p.personId.oneOf(ids), personIds))).exec(dataset);
  });
}
async function deleteRegistrants(dataset: Dataset, ctx: AuthorizedMainContext, connectionId: string, accountId: string, registrants: readonly RegistrantPlan[]): Promise<void> {
  await deleteIds(registrants.map(registrant => registrant.id), batch => SessionProviderRegistrant.deleteWhere(p => mainScope(p, ctx).and(shapeIds(p, batch)).and(p.connection.equals({id: connectionId})).and(p.providerAccountId.equals(accountId))).exec(dataset));
}
async function deleteIds(ids: readonly string[], run: (ids: readonly string[]) => Promise<unknown>): Promise<void> {
  for (const batch of chunk(distinct(ids), BATCH)) if (batch.length > 0) await run(batch);
}
async function absent(ids: readonly string[], load: (ids: readonly string[]) => Promise<unknown>): Promise<void> {
  for (const batch of chunk(distinct(ids), BATCH)) {
    if (batch.length === 0) continue;
    const rows = await listed(load(batch));
    if (rows.length > 0) unconfirmed();
  }
}
function shapeIds<E>(p: {equals(value: {id: string}): E; oneOf(values: {id: string}[]): E}, ids: readonly string[]): E {
  if (ids.length === 1) {
    const id = ids[0];
    if (id === undefined) unconfirmed();
    return p.equals({id});
  }
  return p.oneOf(ids.map(id => ({id})));
}
function oneOrMany<E>(single: (value: string) => E, many: (values: string[]) => E, values: readonly string[]): E {
  if (values.length === 1) {
    const only = values[0];
    if (only === undefined) unconfirmed();
    return single(only);
  }
  return many([...values]);
}
function chunk<T>(values: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < values.length; index += size) batches.push(values.slice(index, index + size));
  return batches;
}
function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}
async function listed(query: Promise<unknown>): Promise<readonly unknown[]> {
  const value = await query;
  if (!Array.isArray(value) || typeof value.length !== 'number' || !Number.isSafeInteger(value.length) || value.length < 0) unconfirmed();
  for (let index = 0; index < value.length; index += 1) if (!(index in value)) unconfirmed();
  return value;
}
function scopePresent(value: object): boolean {
  return Boolean(text(field(value, 'organizationId')) && text(field(value, 'applicationId')) && text(field(value, 'environmentId')) && text(field(value, 'branchId')));
}
function scoped(value: object, ctx: AuthorizedMainContext): boolean {
  return text(field(value, 'organizationId')) === ctx.organizationId && text(field(value, 'applicationId')) === ctx.applicationId && text(field(value, 'environmentId')) === ctx.environmentId && text(field(value, 'branchId')) === 'main' && ctx.branchId === 'main';
}
function field(value: object, key: string): unknown {
  try { return Reflect.get(value, key); } catch { return undefined; }
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
function relation(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return text(field(value, 'id'));
}
