import {describe, expect, it, vi} from 'vitest';
import type {AuthorizedMainContext} from '../src/index.js';
import type {ProviderRegistration, ProviderSessionRef, SessionProvider} from '../src/contracts/provider.js';
import {ZoomConnector, ZoomHttp} from '../src/zoom.js';
import {identifier} from '../src/backend/main/context.js';
import {
  MainProviderRegistrantCollector,
  ProviderRegistrantCollectionError,
  type ProviderRegistrantCollectionRequest,
} from '../src/backend/main/collectProviderRegistrants.js';

const ctx = (): AuthorizedMainContext => ({
  organizationId: 'org-a', applicationId: 'app-a', environmentId: 'test', actorId: 'actor-a', branchId: 'main',
});
const ref = (providerOccurrenceId?: string): ProviderSessionRef => ({
  connectionId: 'connection-a', providerSessionId: 'meeting-a', ...(providerOccurrenceId ? {providerOccurrenceId} : {}),
});
const row = (id: string, email: string, state: ProviderRegistration['state'], joinUrl?: string, owner: ProviderSessionRef = ref('occ-provider')): ProviderRegistration => ({
  ref: {...owner, providerRegistrantId: id}, email, state, ...(joinUrl !== undefined ? {joinUrl} : {}),
});

/** Test-only cast for intentionally malformed runtime provider replies. */
function invalidPage(value: unknown): Awaited<ReturnType<SessionProvider['listRegistrants']>> {
  return value as Awaited<ReturnType<SessionProvider['listRegistrants']>>;
}
function collector(list: SessionProvider['listRegistrants']): {service: MainProviderRegistrantCollector; list: ReturnType<typeof vi.fn>} {
  const fn = vi.fn(list);
  const provider = {listRegistrants: fn};
  return {service: new MainProviderRegistrantCollector(provider), list: fn};
}

describe('provider registrant collection', () => {
  it('drains every page for each request, keeps every status, and preserves optional join strings', async () => {
    const pages = new Map<string, {items: ProviderRegistration[]; nextCursor?: string}>([
      ['occ-1\u0000', {items: [row('r-pending', ' Pending@Example.test ', 'pending'), row('r-approved', 'approved@example.test', 'approved', 'https://join.example.test/approved')], nextCursor: 'page-2'}],
      ['occ-1\u0000page-2', {items: [row('r-rejected', 'rejected@example.test', 'rejected'), row('r-approved', 'approved@example.test', 'approved', 'https://join.example.test/approved'), row('r-wait', 'wait@example.test', 'waitlisted', '')]}],
      ['occ-2\u0000', {items: [row('r-cancel', 'cancel@example.test', 'cancelled', 'https://join.example.test/cancel', ref('occ-provider-2'))], extra: 'raw-payload'} as {items: ProviderRegistration[]; nextCursor?: string}],
    ]);
    const seen: AuthorizedMainContext[] = [];
    const {service, list} = collector(async (passed, target, cursor) => {
      seen.push(passed);
      const key = (target.providerOccurrenceId === 'occ-provider' ? 'occ-1' : 'occ-2') + '\u0000' + (cursor ?? '');
      const page = pages.get(key);
      if (!page) throw new Error('unexpected page');
      return page;
    });
    const requests: ProviderRegistrantCollectionRequest[] = [
      {occurrenceId: 'occ-1', ref: ref('occ-provider')},
      {occurrenceId: 'occ-2', ref: ref('occ-provider-2')},
    ];
    const result = await service.collect(ctx(), requests);
    expect(list).toHaveBeenCalledTimes(3);
    expect(seen.every(value => value.organizationId === 'org-a' && value.branchId === 'main')).toBe(true);
    expect(result).toEqual({
      complete: true,
      occurrences: [
        {occurrenceId: 'occ-1', ref: ref('occ-provider'), registrants: [
          row('r-pending', ' Pending@Example.test ', 'pending'),
          row('r-approved', 'approved@example.test', 'approved', 'https://join.example.test/approved'),
          row('r-rejected', 'rejected@example.test', 'rejected'),
          row('r-wait', 'wait@example.test', 'waitlisted', ''),
        ]},
        {occurrenceId: 'occ-2', ref: ref('occ-provider-2'), registrants: [
          row('r-cancel', 'cancel@example.test', 'cancelled', 'https://join.example.test/cancel', ref('occ-provider-2')),
        ]},
      ],
    });
    expect(JSON.stringify(result)).not.toContain('raw-payload');
    expect(result.occurrences[0]?.registrants[1]?.joinUrl).toBe('https://join.example.test/approved');
    expect(result.occurrences[0]?.registrants[0]).not.toHaveProperty('joinUrl');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.occurrences[0]?.registrants[1])).toBe(true);
  });

  it('completes a legitimate empty registrant group', async () => {
    const {service, list} = collector(async () => ({items: []}));
    const result = await service.collect(ctx(), [{occurrenceId: 'occ-empty', ref: ref()}]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(result).toEqual({complete: true, occurrences: [{occurrenceId: 'occ-empty', ref: ref(), registrants: []}]});
  });

  it('coalesces identical occurrence requests and refuses a different ref for the same occurrence', async () => {
    const {service, list} = collector(async () => ({items: [row('r-1', 'a@example.test', 'approved')]}));
    const request = {occurrenceId: 'occ-1', ref: ref('occ-provider')};
    const result = await service.collect(ctx(), [request, {occurrenceId: 'occ-1', ref: {...ref('occ-provider')}}]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.occurrences).toHaveLength(1);
    expect(result.occurrences[0]?.registrants).toHaveLength(1);
    await expect(service.collect(ctx(), [request, {occurrenceId: 'occ-1', ref: ref('other-provider')}])).rejects.toMatchObject({
      name: 'ProviderRegistrantCollectionError', code: 'incomplete-collection',
    });
  });

  it('keeps copied context, request, and page values after aliases change during awaits', async () => {
    const context = ctx();
    const request = {occurrenceId: 'occ-1', ref: ref('occ-provider')};
    const live = row('r-1', 'kept@example.test', 'approved', 'https://join.example.test/kept');
    let calls = 0;
    const {service} = collector(async (passed, target) => {
      calls += 1;
      context.organizationId = 'mutated-org';
      request.occurrenceId = 'mutated-occ';
      request.ref.connectionId = 'mutated-connection';
      if (calls === 1) {
        expect(passed.organizationId).toBe('org-a');
        expect(Object.isFrozen(passed)).toBe(true);
        expect(target).toEqual(ref('occ-provider'));
        return {items: [live], nextCursor: 'next-a'};
      }
      live.email = 'changed@example.test';
      live.state = 'rejected';
      live.joinUrl = 'https://join.example.test/changed';
      expect(passed.actorId).toBe('actor-a');
      return {items: []};
    });
    const result = await service.collect(context, [request]);
    expect(result.occurrences[0]?.occurrenceId).toBe('occ-1');
    expect(result.occurrences[0]?.ref).toEqual(ref('occ-provider'));
    expect(result.occurrences[0]?.registrants[0]).toEqual(row('r-1', 'kept@example.test', 'approved', 'https://join.example.test/kept'));
    expect(Object.isFrozen(request)).toBe(false);
    expect(Object.isFrozen(context)).toBe(false);
  });

  it('rejects foreign, malformed, cyclic, and conflicting rows with one finite error', async () => {
    const secret = 'secret-person@example.test https://join.example.test/secret';
    const cases: Array<() => Promise<unknown>> = [];
    const base = {occurrenceId: 'occ-1', ref: ref('occ-provider')};
    const run = (list: SessionProvider['listRegistrants'], requests: readonly ProviderRegistrantCollectionRequest[] = [base]) =>
      cases.push(() => collector(list).service.collect(ctx(), requests));
    run(async () => { throw new Error(secret); });
    run(async () => ({items: [row('r-1', 'a@example.test', 'approved', undefined, ref('foreign'))]}));
    run(async () => invalidPage({items: 'nope'}));
    run(async () => invalidPage({nextCursor: 4}));
    run(async () => ({items: [row('r-1', 'a@example.test', 'approved')], nextCursor: 'loop'}));
    const looping = collector(async (_ctx, _ref, cursor) => cursor ? {items: [], nextCursor: 'loop'} : {items: [row('r-1', 'a@example.test', 'pending')], nextCursor: 'loop'});
    cases.push(() => looping.service.collect(ctx(), [base]));
    run(async () => ({items: [row('r-1', 'a@example.test', 'approved'), row('r-1', 'other@example.test', 'approved')]}));
    run(async () => ({items: [row('r-1', 'a@example.test', 'approved', 'https://join.example.test/a'), {ref: {...ref('occ-provider'), providerRegistrantId: 'r-1'}, email: 'a@example.test', state: 'approved'}]}));
    run(async () => invalidPage({items: [{ref: {...ref('occ-provider'), providerRegistrantId: 'r-1'}, email: 'a@example.test', state: 'invited'}]}));
    run(async () => ({items: []}), []);
    run(async () => ({items: []}), [{occurrenceId: 'occ-1', ref: {connectionId: ' ', providerSessionId: 'meeting-a'}}]);
    cases.push(() => collector(async () => ({items: []})).service.collect({...ctx(), branchId: 'draft' as 'main'}, [base]));
    for (const attempt of cases) {
      try {
        await attempt();
        throw new Error('collection succeeded');
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderRegistrantCollectionError);
        expect(error).toMatchObject({code: 'incomplete-collection', message: 'Provider registrant collection is incomplete'});
        expect((error as {cause?: unknown}).cause).toBeUndefined();
        expect(String(error)).not.toContain(secret);
        expect(String(error)).not.toContain('example.test');
      }
    }
  });

  it('keeps the same provider registrant id on separate occurrences and rejects a late page failure', async () => {
    const {service} = collector(async (_ctx, target) => ({items: [row('same-id', target.providerOccurrenceId + '@example.test', 'approved', undefined, target)]}));
    const result = await service.collect(ctx(), [
      {occurrenceId: 'occ-1', ref: ref('left')},
      {occurrenceId: 'occ-2', ref: ref('right')},
    ]);
    expect(result.occurrences.map(group => group.registrants[0]?.ref.providerRegistrantId)).toEqual(['same-id', 'same-id']);
    expect(result.occurrences[0]?.registrants[0]?.email).toBe('left@example.test');
    expect(result.occurrences[1]?.registrants[0]?.email).toBe('right@example.test');
    const secretEmail = 'late@example.test';
    const secretJoin = 'https://join.example.test/late';
    const failing = collector(async (_ctx, _ref, cursor) => {
      if (!cursor) return {items: [row('r-1', secretEmail, 'approved', secretJoin)], nextCursor: 'later'};
      throw new Error(secretEmail + ' ' + secretJoin);
    });
    let error: unknown;
    try {
      await failing.service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ProviderRegistrantCollectionError);
    expect(error).toMatchObject({name: 'ProviderRegistrantCollectionError', code: 'incomplete-collection', message: 'Provider registrant collection is incomplete'});
    expect(error).not.toHaveProperty('cause');
    expect(String(error)).not.toContain(secretEmail);
    expect(String(error)).not.toContain(secretJoin);
  });

  it('uses the method captured at construction and does not call it while constructing', () => {
    let calls = 0;
    const provider: Pick<SessionProvider, 'listRegistrants'> = {
      listRegistrants: () => {
        calls += 1;
        return Promise.resolve({items: []});
      },
    };
    const service = new MainProviderRegistrantCollector(provider);
    expect(calls).toBe(0);
    provider.listRegistrants = () => Promise.resolve({items: [row('r-swapped', 'swapped@example.test', 'rejected')]});
    return service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref()}]).then(result => {
      expect(calls).toBe(1);
      expect(result.occurrences[0]?.registrants).toEqual([]);
      expect(identifier('occ-1')).toBe('occ-1');
    });
  });

  it('follows a Zoom connector cursor across approved, pending, and denied pages', async () => {
    const json = (value: unknown) => new Response(JSON.stringify(value), {status: 200, headers: {'content-type': 'application/json'}});
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const status = url.searchParams.get('status');
      const token = url.searchParams.get('next_page_token');
      if (status === 'approved' && !token) return json({registrants: [
        {registrant_id: 'approved-1', email: 'Approved <a@example.test>', status: 'approved'},
        {id: 'approved-2', email: 'b@example.test', status: 'approved', join_url: 'https://join.example.test/b'},
      ], next_page_token: 'approved-rest'});
      if (status === 'approved') return json({registrants: [
        {registrant_id: 'approved-1', email: 'Approved <a@example.test>', status: 'approved'},
      ]});
      if (status === 'pending') return json({registrants: [{registrant_id: 'pending-1', email: 'c@example.test', status: 'pending', join_url: 'https://join.example.test/c'}]});
      if (status === 'denied') return json({registrants: [{registrant_id: 'denied-1', email: 'd@example.test', status: 'denied'}]});
      return json({registrants: []});
    });
    const access = {token: async () => ({accessToken: 'synthetic-private-token', hostUserId: 'host-a', accountId: 'account-a'})};
    const zoom = new ZoomConnector(new ZoomHttp(access, fetcher as typeof fetch));
    const service = new MainProviderRegistrantCollector(zoom);
    const result = await service.collect(ctx(), [{occurrenceId: 'occ-zoom', ref: {connectionId: 'connection-a', providerSessionId: '90071992547409931234'}}]);
    expect(result.complete).toBe(true);
    expect(result.occurrences[0]?.registrants.map(value => [value.ref.providerRegistrantId, value.state, value.email, value.joinUrl ?? null])).toEqual([
      ['approved-1', 'approved', 'Approved <a@example.test>', null],
      ['approved-2', 'approved', 'b@example.test', 'https://join.example.test/b'],
      ['pending-1', 'pending', 'c@example.test', 'https://join.example.test/c'],
      ['denied-1', 'rejected', 'd@example.test', null],
    ]);
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).searchParams.get('status'))).toEqual(['approved', 'approved', 'pending', 'denied']);
    expect(JSON.stringify(result)).not.toContain('synthetic-private-token');
  });

  it('copies the first read of email, state, and joinUrl and does not reread a later invalid value', async () => {
    const fields = ['email', 'state', 'joinUrl'] as const;
    const first = {email: 'kept@example.test', state: 'approved', joinUrl: 'https://join.example.test/kept'} as const;
    const later = {email: 7, state: 'invented', joinUrl: 7} as const;
    for (const field of fields) {
      let reads = 0;
      const changing = row('r-change', 'seed@example.test', 'pending', 'https://join.example.test/seed');
      Object.defineProperty(changing, field, {enumerable: true, get() {reads += 1; return reads === 1 ? first[field] : later[field];}});
      const neighbor = row('r-neighbor', 'neighbor@example.test', 'waitlisted');
      const {service} = collector(async () => ({items: [changing, neighbor]}));
      const result = await service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}]);
      expect(reads).toBe(1);
      expect(result.occurrences[0]?.registrants[0]).toMatchObject({[field]: first[field]});
      expect(result.occurrences[0]?.registrants[1]).toEqual(neighbor);
      expect(result.occurrences[0]?.registrants[1]).not.toHaveProperty('joinUrl');
      expect(Object.isFrozen(result.occurrences[0]?.registrants[0])).toBe(true);
      expect(Object.isFrozen(result.occurrences[0]?.registrants[0]?.ref)).toBe(true);
      let invalidReads = 0;
      const healing = row('r-heal', 'seed@example.test', 'pending', 'https://join.example.test/seed');
      Object.defineProperty(healing, field, {enumerable: true, get() {invalidReads += 1; return invalidReads === 1 ? later[field] : first[field];}});
      await expect(collector(async () => ({items: [healing, neighbor]})).service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}])).rejects.toMatchObject({
        name: 'ProviderRegistrantCollectionError', code: 'incomplete-collection', message: 'Provider registrant collection is incomplete',
      });
      expect(invalidReads).toBe(1);
    }
  });

  it('snapshots request and page indexes when iterator or slice would yield nothing', async () => {
    const kept = row('r-kept', 'kept@example.test', 'approved', 'https://join.example.test/kept');
    let itemReads = 0;
    const realItems = [kept];
    const page = Object.defineProperty({}, 'items', {enumerable: true, get() {
      itemReads += 1;
      return itemReads === 1 ? realItems : {slice: () => []};
    }});
    const switched = collector(async () => invalidPage(page));
    const switchedResult = await switched.service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}]);
    expect(itemReads).toBe(1);
    expect(switched.list).toHaveBeenCalledTimes(1);
    expect(switchedResult.occurrences[0]?.registrants).toEqual([kept]);
    const hostileItems = [kept];
    Object.defineProperty(hostileItems, 'slice', {value: () => []});
    Object.defineProperty(hostileItems, Symbol.iterator, {value: function* () { /* yield nothing */ }});
    const indexed = collector(async () => ({items: hostileItems}));
    const indexedResult = await indexed.service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}]);
    expect(indexedResult.occurrences[0]?.registrants).toEqual([kept]);
    const requests = [{occurrenceId: 'occ-requests', ref: ref('occ-provider')}];
    Object.defineProperty(requests, Symbol.iterator, {value: function* () { /* yield nothing */ }});
    const requested = collector(async () => ({items: [kept]}));
    const requestedResult = await requested.service.collect(ctx(), requests);
    expect(requested.list).toHaveBeenCalledTimes(1);
    expect(requestedResult.occurrences).toEqual([{occurrenceId: 'occ-requests', ref: ref('occ-provider'), registrants: [kept]}]);
    const control = collector(async () => ({items: []}));
    const empty = await control.service.collect(ctx(), [{occurrenceId: 'occ-empty', ref: ref()}]);
    expect(empty).toEqual({complete: true, occurrences: [{occurrenceId: 'occ-empty', ref: ref(), registrants: []}]});
    const sparse = [kept];
    delete sparse[0];
    await expect(collector(async () => ({items: sparse})).service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}])).rejects.toMatchObject({
      name: 'ProviderRegistrantCollectionError', code: 'incomplete-collection', message: 'Provider registrant collection is incomplete',
    });
  });

  it('keeps items snapshotted before a nextCursor getter clears the source array', async () => {
    const kept = row('r-kept', 'kept@example.test', 'approved');
    const plain = collector(async () => ({items: [kept]}));
    await expect(plain.service.collect(ctx(), [{occurrenceId: 'occ-plain', ref: ref('occ-provider')}])).resolves.toMatchObject({
      complete: true, occurrences: [{registrants: [kept]}],
    });
    const source = [kept];
    let itemReads = 0;
    let cursorReads = 0;
    const page = {};
    Object.defineProperty(page, 'items', {enumerable: true, get() {itemReads += 1; return source;}});
    Object.defineProperty(page, 'nextCursor', {enumerable: true, get() {cursorReads += 1; source.length = 0; return undefined;}});
    const cleared = collector(async () => invalidPage(page));
    const result = await cleared.service.collect(ctx(), [{occurrenceId: 'occ-cleared', ref: ref('occ-provider')}]);
    expect(itemReads).toBe(1);
    expect(cursorReads).toBe(1);
    expect(result).toEqual({complete: true, occurrences: [{occurrenceId: 'occ-cleared', ref: ref('occ-provider'), registrants: [kept]}]});
  });

  it('replaces a thrown collection error from a field getter with a fresh constant error', async () => {
    const planted = new ProviderRegistrantCollectionError();
    planted.message = 'private-registrant-payload';
    Object.defineProperty(planted, 'cause', {value: new Error('private-cause'), enumerable: true});
    Object.defineProperty(planted, 'extra', {value: 'private-extra', enumerable: true});
    const poisoned = row('r-poison', 'poison@example.test', 'approved');
    Object.defineProperty(poisoned, 'email', {enumerable: true, get() {throw planted;}});
    const neighbor = row('r-neighbor', 'neighbor@example.test', 'approved', 'https://join.example.test/neighbor');
    const ordinary = row('r-ordinary', 'ordinary@example.test', 'pending');
    Object.defineProperty(ordinary, 'state', {enumerable: true, get() {throw new Error('ordinary-getter-failure');}});
    for (const item of [poisoned, ordinary]) {
      let error: unknown;
      try {
        await collector(async () => ({items: [neighbor, item]})).service.collect(ctx(), [{occurrenceId: 'occ-1', ref: ref('occ-provider')}]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ProviderRegistrantCollectionError);
      expect(error).not.toBe(planted);
      expect(error).toMatchObject({name: 'ProviderRegistrantCollectionError', code: 'incomplete-collection', message: 'Provider registrant collection is incomplete'});
      expect(error).not.toHaveProperty('cause');
      expect(error).not.toHaveProperty('extra');
      expect(String(error)).not.toContain('private-registrant-payload');
      expect(String(error)).not.toContain('private-cause');
      expect(String(error)).not.toContain('ordinary-getter-failure');
      expect(String(error)).not.toContain('neighbor@example.test');
    }
  });
});
