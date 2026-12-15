import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {createExecutionBoundary} from '../src/backend/host/boundary.js';
import type {SessionHostResource} from '../src/backend/host/types.js';
import {MainSessionStore} from '../src/backend/main/context.js';
import {ctx,hostFixture} from './fixtures/host.js';

async function setup() {
  const fixture = hostFixture();
  const binding = fixture.options.binding;
  if (!binding) throw Error('Expected a private graph binding');
  const boundary = createExecutionBoundary(binding,fixture.current,Date.now);
  const bodyBytes = new TextEncoder().encode('{}');
  const authority = await fixture.authenticate({
    method:'POST',url:fixture.request().url,bodyBytes:[...bodyBytes],
    bodySha256:createHash('sha256').update(bodyBytes).digest('hex'),
    operation:'organizer.createSession',resources:[],runtime:fixture.options.runtime,
    runtimeInstanceId:fixture.options.runtimeInstanceId,
  });
  const resources:readonly SessionHostResource[] = [{kind:'connection',id:'fixture-connection'}];
  const store = new MainSessionStore(boundary.binding);
  return {fixture,store,boundary,retained:{authority,resources,signal:new AbortController().signal}};
}

describe('owned main store admission',()=>{
  it('checks current write, read, private binding and organizer authority once each',async ()=>{
    const {fixture,store,boundary,retained} = await setup();
    await boundary.run(ctx,async ()=>{
      fixture.authorize.mockClear();
      fixture.privateAccess.mockClear();
      fixture.resource.mockClear();
      await store.admit(ctx,'write');
      expect(fixture.authorize.mock.calls).toEqual([[ctx,'write'],[ctx,'read']]);
      expect(fixture.privateAccess).toHaveBeenCalledExactlyOnceWith(ctx);
      expect(fixture.resource).toHaveBeenCalledExactlyOnceWith(retained.resources);
    },retained);
  });

  it.each(['read','write','private','organizer','runtime'] as const)(
    'refuses when %s authority changes after entry',async changed=>{
      const {fixture,store,boundary,retained} = await setup();
      await boundary.run(ctx,async ()=>{
        const originalAuthorize = fixture.authorize.getMockImplementation();
        if (changed === 'read' || changed === 'write') {
          fixture.authorize.mockImplementation(async (_context,operation)=>{
            if (operation === changed) throw Error('Authorization revoked');
          });
        }
        if (changed === 'private') fixture.privateAccess.mockRejectedValueOnce(Error('Private binding revoked'));
        if (changed === 'organizer') fixture.resource.mockRejectedValueOnce(Error('Organizer permission revoked'));
        if (changed === 'runtime') fixture.requestCurrent.mockReturnValueOnce(false);
        const before = fixture.ds.queries.length;
        try {
          await expect(store.admit(ctx,'write')).rejects.toThrow();
          expect(fixture.ds.queries).toHaveLength(before);
        } finally {
          if (originalAuthorize) fixture.authorize.mockImplementation(originalAuthorize);
        }
      },retained);
    }
  );
});
