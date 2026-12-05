import {describe, expect, expectTypeOf, it, vi} from 'vitest';
import {admitSessionMainContext, admitSessionOrganizerContext, parseSessionChange} from '../src/index.js';
import type {AuthorizedMainContext, OrganizerZoomSettings, SessionOperationStatus, SessionOrganizerAPI, SessionMainAuthorizer,
  SessionProvider, RegistrationIdentityAdapter, GeneratedAddressService, RegistrationAccountAdapter} from '../src/index.js';
import {sessionContractFixtures} from './fixtures/session-contracts.js';
const context={organizationId:'org-a',applicationId:'app-a',environmentId:'test',actorId:'organizer-a',branchId:'main' as const};

describe('portable main-only contracts',()=>{
  it('main-context refuses draft, absent and merely main-looking branches before host/provider I/O',async()=>{
    const authorize=vi.fn(async()=>{});
    for (const branchId of ['draft','https://app/branches/main','draft-main-copy',undefined,null,true]) {
      expect(await admitSessionMainContext({...context,branchId},{authorize})).toEqual({ok:false,reason:'main-required'});
    }
    expect(authorize).not.toHaveBeenCalled();
    const admitted=await admitSessionMainContext(context,{authorize});
    expect(admitted).toEqual({ok:true,context});expect(authorize).toHaveBeenCalledOnce();
    if(admitted.ok){expectTypeOf(admitted.context).toMatchTypeOf<AuthorizedMainContext>();expect(Object.isFrozen(admitted.context)).toBe(true);}
  });
  it('requires explicit host permission and never treats browser flags as authentication',async()=>{
    const denied=vi.fn(async()=>{throw new Error('private-sentinel');});
    expect(await admitSessionMainContext({...context,isAuthorized:true},{authorize:denied})).toEqual({ok:false,reason:'access-denied'});
    expect(await admitSessionMainContext(context,undefined as unknown as SessionMainAuthorizer)).toEqual({ok:false,reason:'access-denied'});
    const authorize=vi.fn(async()=>{});
    for(const bad of [null,false,[],{...context,actorId:''},{...context,applicationId:22}]){
      expect((await admitSessionMainContext(bad,{authorize})).ok).toBe(false);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect((await admitSessionMainContext(context,{authorize})).ok).toBe(true);
  });
  it('resource defaults off; enabling still requires main/permission admission',async()=>{
    const authorize=vi.fn(async()=>{});
    expect(await admitSessionOrganizerContext(context,{authorize,managementEnabled:false})).toEqual({ok:false,reason:'resource-disabled'});
    expect(await admitSessionOrganizerContext({...context,branchId:'draft'},{authorize,managementEnabled:true})).toEqual({ok:false,reason:'main-required'});
    expect(authorize).not.toHaveBeenCalled();
    expect((await admitSessionOrganizerContext(context,{authorize,managementEnabled:true})).ok).toBe(true);
  });
  it('safe-event accepts only identifier hints and refuses nested private data',async()=>{
    const fixtures=sessionContractFixtures();
    const event=parseSessionChange({type:'session-updated',id:'occurrence-a',revision:'r2'});
    expect(event).toEqual({type:'session-updated',id:'occurrence-a',revision:'r2'});
    await fixtures.publisher.publish(context,event!);await fixtures.refresher.refresh();
    expect(fixtures.events).toEqual([event]);expect(fixtures.refreshes).toBe(1);
    for(const bad of [null,{type:'other',id:'a'},{type:'session-updated',id:''},
      {type:'session-updated',id:'a',revision:4}, {type:'session-updated',id:'a',private:{joinUrl:'private-sentinel'}}]) {
      expect(parseSessionChange(bad)).toBeNull();
    }
    expect(parseSessionChange({type:'session-updated',id:'a'})).toEqual({type:'session-updated',id:'a'});
  });
  it('resource disabled during pending authorization refuses admission; enabled control succeeds',async()=>{
    for (const enabledAfterAuthorization of [false,true]) {
      let complete!: () => void;
      const authorized=new Promise<void>(resolve=>{complete=resolve;});
      const host={managementEnabled:true,authorize:vi.fn(()=>authorized)};
      const admission=admitSessionOrganizerContext(context,host);
      expect(host.authorize).toHaveBeenCalledOnce();
      host.managementEnabled=enabledAfterAuthorization;
      complete();
      const result=await admission;
      expect(result).toEqual(enabledAfterAuthorization ? {ok:true,context} : {ok:false,reason:'resource-disabled'});
    }
  });
  it('safe-event snapshots getter values once and is independent of subsequent caller mutation',()=>{
    let idReads=0, revisionReads=0;
    const privateResult={token:'private-token',joinUrl:'private-link'};
    const input={type:'session-updated',
      get id(){return ++idReads===1 ? 'occurrence-a' : privateResult;},
      get revision(){return ++revisionReads===1 ? 'r1' : privateResult;}};
    const event=parseSessionChange(input);
    expect(event).toEqual({type:'session-updated',id:'occurrence-a',revision:'r1'});
    expect(idReads).toBe(1);expect(revisionReads).toBe(1);
    expect(JSON.stringify(event)).not.toContain('private');
    const normal={type:'session-updated',id:'occurrence-a',revision:'r1'};
    const snapshot=parseSessionChange(normal);
    normal.id='changed';normal.revision='r2';
    expect(snapshot).toEqual({type:'session-updated',id:'occurrence-a',revision:'r1'});
    expect(parseSessionChange({type:'session-updated',get id(){return privateResult;}})).toBeNull();
    expect(parseSessionChange({type:'session-updated',get id(){throw new Error('private');}})).toBeNull();
  });
  it('operation-status distinguishes attributed confirmed and uncertain results without provider output',()=>{
    const attribution={operationId:'op-a',actorId:'organizer-a',requestedAt:'2026-11-06T00:00:00Z'};
    const confirmed:SessionOperationStatus={...attribution,state:'confirmed',sessionId:'session-a',revision:'r2'};
    const uncertain:SessionOperationStatus={...attribution,state:'uncertain',reason:'provider-outcome-unknown'};
    const mapping:SessionOperationStatus={...attribution,state:'mapping-review',sessionId:'session-a',missingProviderOccurrenceIds:['occurrence-before-a']};
    expect(confirmed.state).toBe('confirmed');expect(uncertain.state).toBe('uncertain');
    expect(mapping.state).toBe('mapping-review');
    expect(mapping.missingProviderOccurrenceIds).toEqual(['occurrence-before-a']);
    expectTypeOf<SessionOperationStatus>().not.toHaveProperty('jobId');
    expectTypeOf<SessionOperationStatus>().not.toHaveProperty('lease');
    expectTypeOf<SessionOperationStatus>().not.toHaveProperty('value');
    expectTypeOf<OrganizerZoomSettings>().not.toHaveProperty('hostUserId');
    expectTypeOf<Awaited<ReturnType<SessionOrganizerAPI['createSession']>>>().toEqualTypeOf<SessionOperationStatus>();
    // @ts-expect-error provider output is not organizer operation status
    const invalid:SessionOperationStatus={...confirmed,value:{token:'private'}};
    expect(invalid).toBeDefined();
  });
  it('portable provider and identity ports require main context by default',()=>{
    // Compile-only calls: never execute rejected operations against even fixture providers.
    function calls(provider:SessionProvider, identities:RegistrationIdentityAdapter,
      generated:GeneratedAddressService, accounts:RegistrationAccountAdapter) {
      const {branchId:_,...missing}=context;
      const draft={...context,branchId:'draft'};
      const ref={connectionId:'conn-a',providerSessionId:'session-a'};
      const identity={personId:'person-a',route:'webid-email' as const};
      const person={personId:'person-a',accountId:'account-a'};
      void provider.read(context,ref);void identities.resolve(context,identity);
      void generated.ensure(context,person);void accounts.current(context);
      // @ts-expect-error draft provider read is not portable main execution
      void provider.read(draft,ref);
      // @ts-expect-error absent branch provider read is not portable main execution
      void provider.read(missing,ref);
      // @ts-expect-error draft identity resolution is not portable main execution
      void identities.resolve(draft,identity);
      // @ts-expect-error absent branch identity resolution is not portable main execution
      void identities.resolve(missing,identity);
      // @ts-expect-error draft address provisioning is not portable main execution
      void generated.ensure(draft,person);
      // @ts-expect-error absent branch address provisioning is not portable main execution
      void generated.ensure(missing,person);
      // @ts-expect-error draft account resolution is not portable main execution
      void accounts.current(draft);
      // @ts-expect-error absent branch account resolution is not portable main execution
      void accounts.current(missing);
    }
    expectTypeOf<Parameters<SessionProvider['read']>[0]>().toEqualTypeOf<AuthorizedMainContext>();
    expectTypeOf<Parameters<RegistrationIdentityAdapter['resolve']>[0]>().toEqualTypeOf<AuthorizedMainContext>();
    expectTypeOf<Parameters<GeneratedAddressService['ensure']>[0]>().toEqualTypeOf<AuthorizedMainContext>();
    expectTypeOf<Parameters<RegistrationAccountAdapter['current']>[0]>().toEqualTypeOf<AuthorizedMainContext>();
    expect(calls).toBeTypeOf('function');
  });
});
