import {describe,expect,expectTypeOf,it} from 'vitest';
import {identityRoutes} from '../src/index.js';
import type {RegistrationIdentityPolicy,RegistrationResult,SessionCommands,SessionProvider,ProviderOperation,ProviderSnapshot} from '../src/index.js';
import {nonZoomProvider,type StubSettings} from './fixtures/provider.js';
import {sessionContractFixtures} from './fixtures/session-contracts.js';

const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test-a',actorId:'actor-a',branchId:'main' as const};
function registrationState(r: RegistrationResult): string {
  switch(r.state) {
    case 'pending': case 'approved': case 'rejected': case 'cancelled': case 'waitlisted': return r.registrationId;
    case 'replacement-pending': case 'repair-required': case 'uncertain': return r.operationId;
    case 'identity_choice_required': return r.allowedRoutes.join(',');
    case 'identity_input_required': return r.route;
    default: {const impossible: never = r; return impossible;}
  }
}
describe('session contracts',()=>{
  it('three-routes includes generated addresses for email-bearing accounts without a fallback order',async()=>{
    const account=await sessionContractFixtures().accounts.current(ctx);
    expect(account.storedEmail).toBe('existing@example.test');
    expect(identityRoutes).toEqual(['webid-email','account-email','user-provided']);
    const policy: RegistrationIdentityPolicy={allowedRoutes:identityRoutes,defaultRoute:'webid-email'};
    expect(policy.defaultRoute).toBe('webid-email');
    type Input=Parameters<SessionCommands['register']>[1];
    const omitted: Input={scope:'occurrence',idempotencyKey:'op-1'};
    const supplied: Input={...omitted,identityRoute:'user-provided',registrationEmail:'another@example.test'};
    expect(omitted.identityRoute).toBeUndefined();
    expect(supplied.registrationEmail).toBe('another@example.test');
    // @ts-expect-error unsupported identity routes cannot be selected
    const invalid: Input={...omitted,identityRoute:'infer-from-login'};
    expect(invalid).toBeDefined();
  });
  it('uncertainResult and repair states cannot be silently treated as registered',()=>{
    expect(registrationState({state:'uncertain',operationId:'op-1'})).toBe('op-1');
    expect(registrationState({state:'repair-required',registrationId:'reg-1',operationId:'repair-1',code:'replacement-failed'})).toBe('repair-1');
    expectTypeOf<ProviderOperation<ProviderSnapshot>>().not.toBeAny();
  });
  it('foreignProvider implements the shared seam with no Zoom fields',async()=>{
    const provider=nonZoomProvider();
    expectTypeOf(provider).toMatchTypeOf<SessionProvider<StubSettings>>();
    expect(provider.kind).toBe('contract-stub');
    const result=await provider.create(ctx,{connectionId:'conn-a',common:{title:'Test',kind:'meeting',startUtc:'2026-11-01T18:00:00Z',endUtc:'2026-11-01T19:00:00Z',timezone:'Etc/UTC'},providerSettings:{roomLabel:'group'}});
    expect(result.state).toBe('confirmed');
    const page=await provider.listRegistrants(ctx,{connectionId:'conn-a',providerSessionId:'90071992547409931'});
    expect(page.items).toEqual([]);
  });
});
