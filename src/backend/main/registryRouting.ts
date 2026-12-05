import {AsyncLocalStorage} from 'node:async_hooks';
import type {RuntimeContext} from '@linked.cm/notifications';
import type {ChannelRepositoryOptions, SimpleChannelRepository} from '@linked.cm/notifications/channels';
import {NotificationDestination} from '@linked.cm/notifications/models';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import {Session, SessionConnection, SessionOccurrence, SessionProviderRegistrant} from '../../shapes/models.js';
import {MainSessionStore, digest, identifier, mainScope, type MainSessionBinding} from './context.js';
import type {ProviderRegistryObservation} from './registry.js';

const PREFIX = 'urn:linked:sessions:provider-registry:';
const EMAIL_REFERENCE_PREFIX = PREFIX + 'email:v1:';
type FiniteRefusal =
  | 'Provider registry reference refused'
  | 'Provider registry private value unavailable'
  | 'Provider registry person refused'
  | 'Provider registry metadata refused'
  | 'Provider registry metadata unconfirmed'
  | 'Provider registry binding refused';
const fail: (message: FiniteRefusal) => never = message => { throw new Error(message); };
const permissions = ['granted', 'denied', 'unknown'] as const;
type DestinationPermission = (typeof permissions)[number];

export interface ProviderRegistryRoutingOptions {
  binding: MainSessionBinding;
  registerDestination: SimpleChannelRepository['registerDestination'];
  ordinaryAuthorizePerson: ChannelRepositoryOptions['authorizePerson'];
  ordinaryPrivateValue: ChannelRepositoryOptions['privateValue'];
  locale?: string;
  execution?: {
    authorizePerson: ChannelRepositoryOptions['authorizePerson'];
    privateValue: ChannelRepositoryOptions['privateValue'];
  };
}
export interface ProviderRegistryRouting {
  ensure(ctx: AuthorizedMainContext, observations: readonly ProviderRegistryObservation[], reauthorize: () => Promise<void>): Promise<void>;
  ensureWithRepairReservation?(ctx: AuthorizedMainContext, observations: readonly ProviderRegistryObservation[],
    reauthorize: () => Promise<void>, reserveRepair: (repair: () => Promise<void>) => Promise<void>): Promise<void>;
  authorizePerson: ChannelRepositoryOptions['authorizePerson'];
  privateValue: ChannelRepositoryOptions['privateValue'];
}
interface ObservationSnapshot {
  id: string; personId: string; aliasId: string; connectionId: string; sessionId: string; occurrenceId: string;
  providerRegistrantId: string; providerAccountId: string; revision: string; dataRevision: string; state: string;
  present: boolean | undefined; usable: boolean;
}
interface RegistrantSnapshot {
  id: string; organizationId: string; applicationId: string; environmentId: string; branchId: string;
  connectionId: string; sessionId: string; occurrenceId: string; providerRegistrantId: string; providerAccountId: string;
  personId: string; aliasId: string; revision: string; dataRevision: string; state: string; present: boolean | undefined;
}
interface SessionSnapshot {id: string; connectionId: string; organizationId: string; applicationId: string; environmentId: string; branchId: string}
interface OccurrenceSnapshot {id: string; sessionId: string; organizationId: string; applicationId: string; environmentId: string; branchId: string}
interface ConnectionSnapshot {id: string; providerKind: string; providerAccountId: string; health: string; grants: readonly string[]; organizationId: string; applicationId: string; environmentId: string; branchId: string}
interface DestinationSnapshot {
  id: string; organizationId: string; applicationId: string; environmentId: string; branchId: string; personId: string; channel: string;
  privateDestinationReference: string; verified: boolean; enabled: boolean; permission: DestinationPermission; locale: string; platform?: string; revokedAt?: Date;
}
interface SetupFrame {
  active: boolean;
  ctx: AuthorizedMainContext;
  personId: string;
  privateReference: string;
  observation: ObservationSnapshot;
  reauthorize: () => Promise<void>;
}

/** Metadata-only provider route. Reserved private values stay refused until a Phase 2 purpose exists. */
export function createProviderRegistryRouting(options: ProviderRegistryRoutingOptions): ProviderRegistryRouting {
  const binding = options.binding;
  const dataset = binding.dataset;
  const mainBranchId = binding.mainBranchId;
  const executionBranchId = binding.executionBranchId;
  const registerDestination = options.registerDestination;
  const ordinaryAuthorizePerson = options.ordinaryAuthorizePerson;
  const ordinaryPrivateValue = options.ordinaryPrivateValue;
  let suppliedLocale: unknown;
  try { suppliedLocale = options.locale; } catch { throw new TypeError('Canonical BCP 47 locale required'); }
  const locale = suppliedLocale === undefined ? undefined : canonicalLocale(suppliedLocale);
  if (typeof registerDestination !== 'function' || typeof ordinaryAuthorizePerson !== 'function' || typeof ordinaryPrivateValue !== 'function') {
    throw new TypeError('Provider registry routing ports required');
  }
  let executionAuthorize: ChannelRepositoryOptions['authorizePerson'] | undefined;
  let executionPrivate: ChannelRepositoryOptions['privateValue'] | undefined;
  try {
    const execution = options.execution;
    if (execution !== undefined) {
      const authorizePerson = execution.authorizePerson;
      const privateValue = execution.privateValue;
      if (typeof authorizePerson !== 'function' || typeof privateValue !== 'function') throw new TypeError('Provider registry routing ports required');
      executionAuthorize = authorizePerson.bind(execution);
      executionPrivate = privateValue.bind(execution);
    }
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Provider registry routing ports required') throw error;
    throw new TypeError('Provider registry routing ports required');
  }
  const store = new MainSessionStore(binding);
  const admit = (ctx: RuntimeContext, operation: 'read' | 'write'): Promise<AuthorizedMainContext> => store.admit(ctx, operation);
  const setup = new AsyncLocalStorage<SetupFrame>();
  const physical = (): void => {
    if (binding.dataset !== dataset || binding.mainBranchId !== mainBranchId || binding.executionBranchId !== executionBranchId || binding.executionBranchId !== binding.mainBranchId || binding.scope.branchId !== 'main') fail('Provider registry binding refused');
  };
  physical();

  const sessionRows = async (ctx: AuthorizedMainContext, personId: string): Promise<readonly unknown[]> => confirmedMany(
    SessionProviderRegistrant.selectAll().where(p => mainScope(p, ctx).and(p.personId.equals(personId))).exec(dataset));
  const destinationRows = async (ctx: AuthorizedMainContext, personId: string): Promise<readonly DestinationSnapshot[]> => {
    const listed = await confirmedMany(NotificationDestination.selectAll().where(p => mainScope(p, ctx).and(p.personId.equals(personId))).exec(dataset));
    const rows: DestinationSnapshot[] = [];
    for (let index = 0; index < listed.length; index += 1) {
      const item = listed[index];
      if (item === undefined) fail('Provider registry metadata unconfirmed');
      rows.push(readDestination(item, ctx));
    }
    return rows;
  };
  const destinationsByReference = async (ctx: AuthorizedMainContext, reference: string): Promise<readonly DestinationSnapshot[]> => {
    const listed = await confirmedMany(NotificationDestination.selectAll().where(p => mainScope(p, ctx).and(p.privateDestinationReference.equals(reference))).exec(dataset));
    const rows: DestinationSnapshot[] = [];
    for (let index = 0; index < listed.length; index += 1) {
      const item = listed[index];
      if (item === undefined) fail('Provider registry metadata unconfirmed');
      rows.push(readDestination(item, ctx));
    }
    return rows;
  };
  const personOwned = async (ctx: AuthorizedMainContext, personId: string): Promise<boolean> => {
    const sessions = await sessionRows(ctx, personId);
    if (sessions.length > 0) return true;
    const destinations = await destinationRows(ctx, personId);
    for (let index = 0; index < destinations.length; index += 1) {
      const row = destinations[index];
      if (row === undefined) fail('Provider registry metadata unconfirmed');
      if (row.privateDestinationReference.startsWith(PREFIX)) return true;
    }
    return false;
  };
  const prove = async (ctx: AuthorizedMainContext, observation: ObservationSnapshot, reauthorize: () => Promise<void>): Promise<void> => {
    await reauthorize();
    physical();
    const admitted = await admit(ctx, 'write');
    if (!sameContext(admitted, ctx)) fail('Provider registry metadata refused');
    const identity = derived(store, admitted, observation);
    if (identity.id !== observation.id || identity.personId !== observation.personId || identity.aliasId !== observation.aliasId) fail('Provider registry metadata refused');
    const row = await loadRegistrant(dataset, admitted, observation.id);
    if (row === null) fail('Provider registry metadata refused');
    matchRegistrant(store, row, observation, admitted);
    const session = await loadSession(dataset, admitted, observation.sessionId);
    const occurrence = await loadOccurrence(dataset, admitted, observation.occurrenceId);
    const connection = await loadConnection(dataset, admitted, observation.connectionId);
    if (!session || session.id !== observation.sessionId || session.connectionId !== observation.connectionId || !inScope(session, admitted)) fail('Provider registry metadata refused');
    if (!occurrence || occurrence.id !== observation.occurrenceId || occurrence.sessionId !== observation.sessionId || !inScope(occurrence, admitted)) fail('Provider registry metadata refused');
    if (!connection || connection.id !== observation.connectionId || connection.providerKind !== 'zoom' || connection.health !== 'connected' || connection.providerAccountId !== observation.providerAccountId || !connection.grants.includes(admitted.applicationId) || !inScope(connection, admitted)) fail('Provider registry metadata refused');
    await reauthorize();
    physical();
    const currentSession = await loadSession(dataset, admitted, observation.sessionId);
    const currentOccurrence = await loadOccurrence(dataset, admitted, observation.occurrenceId);
    const currentConnection = await loadConnection(dataset, admitted, observation.connectionId);
    if (!currentSession || currentSession.id !== observation.sessionId || currentSession.connectionId !== observation.connectionId || !inScope(currentSession, admitted)) fail('Provider registry metadata refused');
    if (!currentOccurrence || currentOccurrence.id !== observation.occurrenceId || currentOccurrence.sessionId !== observation.sessionId || !inScope(currentOccurrence, admitted)) fail('Provider registry metadata refused');
    if (!currentConnection || currentConnection.id !== observation.connectionId || currentConnection.providerKind !== 'zoom' || currentConnection.health !== 'connected' || currentConnection.providerAccountId !== observation.providerAccountId || !currentConnection.grants.includes(admitted.applicationId) || !inScope(currentConnection, admitted)) fail('Provider registry metadata refused');
    const current = await loadRegistrant(dataset, admitted, observation.id);
    if (current === null) fail('Provider registry metadata refused');
    matchRegistrant(store, current, observation, admitted);
    if (current.revision !== row.revision || current.dataRevision !== row.dataRevision || current.state !== row.state || current.present !== row.present) fail('Provider registry metadata refused');
  };

  const ensure = async (ctx: AuthorizedMainContext, observations: readonly ProviderRegistryObservation[], reauthorize: () => Promise<void>,
    reserveRepair?: (repair: () => Promise<void>) => Promise<void>): Promise<void> => {
    if (typeof reauthorize !== 'function') throw new TypeError('Provider registry reauthorize required');
    if (locale === undefined) fail('Provider registry metadata refused');
    const snapshot = copyContext(ctx);
    const copied = copyObservations(observations);
    const admitted = await admit(snapshot, 'write');
    if (!sameContext(admitted, snapshot)) fail('Provider registry metadata refused');
    physical();
    for (let index = 0; index < copied.length; index += 1) {
      const observation = copied[index];
      if (observation === undefined) fail('Provider registry metadata unconfirmed');
      if (observation.present !== true || observation.state !== 'approved' || observation.usable !== true) continue;
      const identity = derived(store, admitted, observation);
      if (identity.id !== observation.id || identity.personId !== observation.personId || identity.aliasId !== observation.aliasId) fail('Provider registry metadata refused');
      const privateReference = EMAIL_REFERENCE_PREFIX + identity.aliasId;
      if (!supportedEmailReference(privateReference)) fail('Provider registry reference refused');
      await prove(admitted, observation, reauthorize);
      const emails = (await destinationRows(admitted, identity.personId)).filter(row => row.channel === 'email');
      if (emails.length > 1) fail('Provider registry metadata refused');
      const existing = emails[0];
      if (emails.length === 1 && existing === undefined) fail('Provider registry metadata unconfirmed');
      if (existing) {
        if (existing.personId !== identity.personId || existing.channel !== 'email' || existing.privateDestinationReference !== privateReference) fail('Provider registry metadata refused');
        continue;
      }
      const repair = async (): Promise<void> => {
        if (reserveRepair) {
          await prove(admitted, observation, reauthorize);
          const current = (await destinationRows(admitted, identity.personId)).filter(row => row.channel === 'email');
          if (current.length) {
            if (current.length !== 1 || !await coherentEmail(dataset, admitted, identity.personId, privateReference))
              fail('Provider registry metadata refused');
            return;
          }
        }
        if ((await sessionRows(admitted, identity.personId)).length === 0) fail('Provider registry metadata refused');
        await prove(admitted, observation, reauthorize);
        const frame: SetupFrame = {active: true, ctx: admitted, personId: identity.personId, privateReference, observation, reauthorize};
        let createdId: string;
        try {
          const created = await setup.run(frame, async () => {
            try {
              return await registerDestination(admitted, {opaqueId: identity.aliasId, personId: identity.personId, channel: 'email', privateReference, verified: true, enabled: true, permission: 'granted', locale});
            } finally { frame.active = false; }
          });
          createdId = copyReturnedId(created);
        } catch {
          frame.active = false;
          const recovered = await coherentEmail(dataset, admitted, identity.personId, privateReference);
          if (recovered) return;
          fail('Provider registry metadata unconfirmed');
        }
        frame.active = false;
        const saved = await coherentEmail(dataset, admitted, identity.personId, privateReference);
        if (!saved || saved.id !== createdId) fail('Provider registry metadata unconfirmed');
      };
      if (reserveRepair) await reserveRepair(repair);
      else await repair();
    }
  };

  const authorizePerson: ChannelRepositoryOptions['authorizePerson'] = async (ctx, personId, operation) => {
    const admitted = await admit(ctx, operation);
    const owned = await personOwned(admitted, identifier(personId));
    const frame = setup.getStore();
    if (owned) {
      if (operation === 'write' && frame?.active === true && frame.personId === identifier(personId) && sameContext(frame.ctx, admitted) && frame.privateReference === EMAIL_REFERENCE_PREFIX + frame.observation.aliasId) {
        await prove(admitted, frame.observation, frame.reauthorize);
        if (frame.active !== true || frame.personId !== identifier(personId) || !sameContext(frame.ctx, admitted)) fail('Provider registry person refused');
        return;
      }
      if (operation === 'read' && executionAuthorize) {
        try { await executionAuthorize(admitted, identifier(personId), 'read'); }
        catch { fail('Provider registry person refused'); }
        return;
      }
      fail('Provider registry person refused');
    }
    await ordinaryAuthorizePerson(admitted, identifier(personId), operation);
  };

  const privateValue: ChannelRepositoryOptions['privateValue'] = async (ctx, reference) => {
    const admitted = await admit(ctx, 'read');
    if (typeof reference !== 'string' || !reference.trim()) fail('Provider registry reference refused');
    if (reference.startsWith(PREFIX)) {
      if (!supportedEmailReference(reference)) fail('Provider registry reference refused');
      if (!executionPrivate) fail('Provider registry private value unavailable');
      try { return await executionPrivate(admitted, reference); }
      catch { fail('Provider registry private value unavailable'); }
    }
    const matches = await destinationsByReference(admitted, reference);
    for (let index = 0; index < matches.length; index += 1) {
      const row = matches[index];
      if (!row) fail('Provider registry metadata unconfirmed');
      if (row.privateDestinationReference !== reference) fail('Provider registry metadata refused');
      if (await personOwned(admitted, row.personId)) fail('Provider registry person refused');
    }
    return ordinaryPrivateValue(admitted, reference);
  };

  return Object.freeze({ensure,ensureWithRepairReservation:ensure,authorizePerson,privateValue});
}

function canonicalLocale(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Canonical BCP 47 locale required');
  let locales: readonly string[];
  try { locales = Intl.getCanonicalLocales(value); } catch { throw new TypeError('Canonical BCP 47 locale required'); }
  if (locales.length !== 1 || locales[0] !== value) throw new TypeError('Canonical BCP 47 locale required');
  return value;
}
function supportedEmailReference(value: string): boolean {
  const suffix = value.startsWith(EMAIL_REFERENCE_PREFIX) ? value.slice(EMAIL_REFERENCE_PREFIX.length) : '';
  return suffix.length === 64 && /^[a-f0-9]{64}$/.test(suffix) && value === EMAIL_REFERENCE_PREFIX + suffix;
}
/** Same email route the registry writer stores. The alias must already be the derived digest. */
export function providerRegistryEmailReference(aliasId: string): string | undefined {
  if (typeof aliasId !== 'string') return undefined;
  const reference = EMAIL_REFERENCE_PREFIX + aliasId;
  return supportedEmailReference(reference) ? reference : undefined;
}
function copyContext(value: AuthorizedMainContext): AuthorizedMainContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Main schedule context required');
  let organizationId: unknown, applicationId: unknown, environmentId: unknown, actorId: unknown, branchId: unknown;
  try {
    organizationId = Reflect.get(value, 'organizationId');
    applicationId = Reflect.get(value, 'applicationId');
    environmentId = Reflect.get(value, 'environmentId');
    actorId = Reflect.get(value, 'actorId');
    branchId = Reflect.get(value, 'branchId');
  } catch { fail('Provider registry metadata unconfirmed'); }
  if (branchId !== 'main') throw new TypeError('Main schedule context required');
  return Object.freeze({organizationId: identifier(organizationId), applicationId: identifier(applicationId), environmentId: identifier(environmentId), actorId: identifier(actorId), branchId: 'main'});
}
function sameContext(left: AuthorizedMainContext, right: AuthorizedMainContext): boolean {
  return left.organizationId === right.organizationId && left.applicationId === right.applicationId && left.environmentId === right.environmentId && left.actorId === right.actorId && left.branchId === 'main' && right.branchId === 'main';
}
export function providerRegistrantIdentity(store: MainSessionStore, ctx: AuthorizedMainContext, placement: {connectionId: string; sessionId: string; occurrenceId: string; providerRegistrantId: string}): {id: string; personId: string; aliasId: string} {
  const material = [ctx.organizationId, ctx.applicationId, ctx.environmentId, 'main', placement.connectionId, placement.sessionId, placement.occurrenceId, placement.providerRegistrantId];
  return {personId: digest(JSON.stringify(['person', ...material])), aliasId: digest(JSON.stringify(['alias', ...material])), id: store.id(ctx, 'provider-registrant', JSON.stringify(material))};
}
function derived(store: MainSessionStore, ctx: AuthorizedMainContext, observation: ObservationSnapshot): {id: string; personId: string; aliasId: string} {
  return providerRegistrantIdentity(store, ctx, observation);
}

function copyObservations(value: readonly ProviderRegistryObservation[]): readonly ObservationSnapshot[] {
  const listed = confirmedIndexed(value);
  const copied: ObservationSnapshot[] = [];
  for (let index = 0; index < listed.length; index += 1) {
    const item = listed[index];
    if (item === undefined || typeof item !== 'object' || item === null || Array.isArray(item)) fail('Provider registry metadata unconfirmed');
    let id: unknown, personId: unknown, aliasId: unknown, connectionId: unknown, sessionId: unknown, occurrenceId: unknown, providerRegistrantId: unknown, providerAccountId: unknown, revision: unknown, dataRevision: unknown, state: unknown, present: unknown, usable: unknown;
    try {
      id = Reflect.get(item, 'id'); personId = Reflect.get(item, 'personId'); aliasId = Reflect.get(item, 'aliasId'); connectionId = Reflect.get(item, 'connectionId');
      sessionId = Reflect.get(item, 'sessionId'); occurrenceId = Reflect.get(item, 'occurrenceId'); providerRegistrantId = Reflect.get(item, 'providerRegistrantId'); providerAccountId = Reflect.get(item, 'providerAccountId');
      revision = Reflect.get(item, 'revision'); dataRevision = Reflect.get(item, 'dataRevision'); state = Reflect.get(item, 'state'); present = Reflect.get(item, 'present'); usable = Reflect.get(item, 'usable');
    } catch { fail('Provider registry metadata unconfirmed'); }
    if ((present !== undefined && typeof present !== 'boolean') || typeof usable !== 'boolean') fail('Provider registry metadata unconfirmed');
    copied.push(Object.freeze({
      id: identifier(id), personId: identifier(personId), aliasId: identifier(aliasId), connectionId: identifier(connectionId),
      sessionId: identifier(sessionId), occurrenceId: identifier(occurrenceId), providerRegistrantId: identifier(providerRegistrantId),
      providerAccountId: identifier(providerAccountId), revision: identifier(revision), dataRevision: identifier(dataRevision), state: identifier(state),
      present: typeof present === 'boolean' ? present : undefined, usable,
    }));
  }
  return copied;
}
function confirmedIndexed(value: unknown): readonly unknown[] {
  try {
    if (!Array.isArray(value)) fail('Provider registry metadata unconfirmed');
    const length = value.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) fail('Provider registry metadata unconfirmed');
    const copy: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      if (!(index in value)) fail('Provider registry metadata unconfirmed');
      copy.push(value[index]);
    }
    return copy;
  } catch { fail('Provider registry metadata unconfirmed'); }
}
async function confirmedMany(query: Promise<unknown>): Promise<readonly unknown[]> {
  return confirmedIndexed(await query);
}
function field(value: object, key: string): unknown {
  try { return Reflect.get(value, key) as unknown; } catch { fail('Provider registry metadata unconfirmed'); }
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) fail('Provider registry metadata unconfirmed');
  return value;
}
function relation(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('Provider registry metadata unconfirmed');
  return text(field(value, 'id'));
}
function inScope(row: {organizationId: string; applicationId: string; environmentId: string; branchId: string}, ctx: AuthorizedMainContext): boolean {
  return row.organizationId === ctx.organizationId && row.applicationId === ctx.applicationId && row.environmentId === ctx.environmentId && row.branchId === 'main';
}
function scopeOf(value: object): {organizationId: string; applicationId: string; environmentId: string; branchId: string} {
  const branchId = text(field(value, 'branchId'));
  if (branchId !== 'main') fail('Provider registry metadata unconfirmed');
  return {organizationId: text(field(value, 'organizationId')), applicationId: text(field(value, 'applicationId')), environmentId: text(field(value, 'environmentId')), branchId: 'main'};
}
async function loadRegistrant(dataset: MainSessionBinding['dataset'], ctx: AuthorizedMainContext, id: string): Promise<RegistrantSnapshot | null> {
  const value = await SessionProviderRegistrant.selectAll().where(p => p.equals({id}).and(mainScope(p, ctx))).one().exec(dataset);
  if (value === undefined) fail('Provider registry metadata unconfirmed');
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) fail('Provider registry metadata unconfirmed');
  const present = field(value, 'present') ?? undefined;
  if (present !== undefined && typeof present !== 'boolean') fail('Provider registry metadata unconfirmed');
  const row: RegistrantSnapshot = {...scopeOf(value), id: text(field(value, 'id')), connectionId: relation(field(value, 'connection')), sessionId: relation(field(value, 'session')), occurrenceId: relation(field(value, 'occurrence')),
    providerRegistrantId: text(field(value, 'providerRegistrantId')), providerAccountId: text(field(value, 'providerAccountId')), personId: text(field(value, 'personId')), aliasId: text(field(value, 'aliasId')),
    revision: text(field(value, 'revision')), dataRevision: text(field(value, 'dataRevision')), state: text(field(value, 'state')), present: typeof present === 'boolean' ? present : undefined};
  return row;
}
function matchRegistrant(store: MainSessionStore, row: RegistrantSnapshot, observation: ObservationSnapshot, ctx: AuthorizedMainContext): void {
  const identity = providerRegistrantIdentity(store, ctx, observation);
  if (!inScope(row, ctx) || row.id !== observation.id || row.id !== identity.id || row.personId !== observation.personId || row.aliasId !== observation.aliasId || row.personId !== identity.personId || row.aliasId !== identity.aliasId ||
    row.connectionId !== observation.connectionId || row.sessionId !== observation.sessionId || row.occurrenceId !== observation.occurrenceId || row.providerRegistrantId !== observation.providerRegistrantId ||
    row.providerAccountId !== observation.providerAccountId || row.revision !== observation.revision || row.dataRevision !== observation.dataRevision || row.state !== observation.state || row.present !== true || observation.state !== 'approved') fail('Provider registry metadata refused');
}
async function loadSession(dataset: MainSessionBinding['dataset'], ctx: AuthorizedMainContext, id: string): Promise<SessionSnapshot | null> {
  const value = await oneObject(Session.selectAll().where(p => p.equals({id}).and(mainScope(p, ctx))).one().exec(dataset));
  if (value === null) return null;
  return {...scopeOf(value), id: text(field(value, 'id')), connectionId: relation(field(value, 'connection'))};
}
async function loadOccurrence(dataset: MainSessionBinding['dataset'], ctx: AuthorizedMainContext, id: string): Promise<OccurrenceSnapshot | null> {
  const value = await oneObject(SessionOccurrence.selectAll().where(p => p.equals({id}).and(mainScope(p, ctx))).one().exec(dataset));
  if (value === null) return null;
  return {...scopeOf(value), id: text(field(value, 'id')), sessionId: relation(field(value, 'session'))};
}
async function loadConnection(dataset: MainSessionBinding['dataset'], ctx: AuthorizedMainContext, id: string): Promise<ConnectionSnapshot | null> {
  const value = await oneObject(SessionConnection.selectAll().where(p => p.equals({id}).and(mainScope(p, ctx))).one().exec(dataset));
  if (value === null) return null;
  return {...scopeOf(value), id: text(field(value, 'id')), providerKind: text(field(value, 'providerKind')), providerAccountId: text(field(value, 'providerAccountId')), health: text(field(value, 'health')), grants: copyGrants(field(value, 'grantedApplicationIds'))};
}
async function oneObject(query: Promise<unknown>): Promise<object | null> {
  const value = await query;
  if (value === undefined) fail('Provider registry metadata unconfirmed');
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) fail('Provider registry metadata unconfirmed');
  return value;
}
function copyGrants(value: unknown): readonly string[] {
  const listed = confirmedIndexed(value);
  const grants: string[] = [];
  for (let index = 0; index < listed.length; index += 1) {
    const grant = listed[index];
    if (grant === undefined) fail('Provider registry metadata unconfirmed');
    grants.push(text(grant));
  }
  return grants;
}
function readDestination(value: unknown, ctx: AuthorizedMainContext): DestinationSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('Provider registry metadata unconfirmed');
  const permission = field(value, 'permission');
  const known = permissions.find(item => item === permission);
  const verified = field(value, 'verified');
  const enabled = field(value, 'enabled');
  const platform = field(value, 'platform') ?? undefined;
  const revokedAt = field(value, 'revokedAt') ?? undefined;
  if (!known || typeof verified !== 'boolean' || typeof enabled !== 'boolean' || (platform !== undefined && typeof platform !== 'string') || (revokedAt !== undefined && !(revokedAt instanceof Date))) fail('Provider registry metadata unconfirmed');
  let revoked: Date | undefined;
  if (revokedAt !== undefined) {
    let epoch: number;
    try {
      if (!(revokedAt instanceof Date)) fail('Provider registry metadata unconfirmed');
      epoch = revokedAt.getTime();
    } catch { fail('Provider registry metadata unconfirmed'); }
    if (typeof epoch !== 'number' || !Number.isFinite(epoch)) fail('Provider registry metadata unconfirmed');
    revoked = new Date(epoch);
  }
  const row: DestinationSnapshot = {...scopeOf(value), id: text(field(value, 'id')), personId: text(field(value, 'personId')), channel: text(field(value, 'channel')), privateDestinationReference: text(field(value, 'privateDestinationReference')),
    verified, enabled, permission: known, locale: text(field(value, 'locale')), ...(typeof platform === 'string' ? {platform} : {}), ...(revoked ? {revokedAt: revoked} : {})};
  if (!inScope(row, ctx)) fail('Provider registry metadata unconfirmed');
  return row;
}
async function coherentEmail(dataset: MainSessionBinding['dataset'], ctx: AuthorizedMainContext, personId: string, privateReference: string): Promise<DestinationSnapshot | undefined> {
  const listed = await confirmedMany(NotificationDestination.selectAll().where(p => mainScope(p, ctx).and(p.personId.equals(personId))).exec(dataset));
  const emails: DestinationSnapshot[] = [];
  for (let index = 0; index < listed.length; index += 1) {
    const item = listed[index];
    if (item === undefined) fail('Provider registry metadata unconfirmed');
    const row = readDestination(item, ctx);
    if (row.channel === 'email') emails.push(row);
  }
  if (emails.length !== 1) return undefined;
  const row = emails[0];
  if (row === undefined) fail('Provider registry metadata unconfirmed');
  if (row.personId !== personId || row.channel !== 'email' || row.privateDestinationReference !== privateReference) return undefined;
  return row;
}
function copyReturnedId(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('Provider registry metadata unconfirmed');
  return text(field(value, 'id'));
}
