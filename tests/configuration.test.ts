import {describe,expect,it} from 'vitest';
import {validateSessionConfiguration} from '../src/configuration.js';
import type {SessionRuntimeBinding,SessionStartupConfiguration} from '../src/configuration.js';

const runtime: SessionRuntimeBinding = {
  organizationId:'org-a',applicationId:'app-a',environmentId:'pilot',branchId:'main',
  datasetConnectionId:'dataset-a',automationActorId:'automation-a',
};
const secretNames = new Set(['ZOOM_CLIENT_SECRET','ZOOM_WEBHOOK_SECRET','SESSION_CREDENTIAL_KEY']);
function configuration(): SessionStartupConfiguration {
  return {
    publicBaseUrl:'https://pilot.example.test',
    registeredCallbacks:{
      oauthRedirect:['https://pilot.example.test/sessions/zoom/oauth/callback'],
      webhook:['https://pilot.example.test/sessions/zoom/webhook'],
      deauthorization:['https://pilot.example.test/sessions/zoom/deauthorization'],
    },
    zoom:{
      clientId:'synthetic-client-id',scopes:['meeting:read:list_meetings'],
      oauthRedirectUrl:'https://pilot.example.test/sessions/zoom/oauth/callback',
      webhookUrl:'https://pilot.example.test/sessions/zoom/webhook',
      deauthorizationUrl:'https://pilot.example.test/sessions/zoom/deauthorization',
      credentialRefs:{clientSecret:'ZOOM_CLIENT_SECRET',webhookSecret:'ZOOM_WEBHOOK_SECRET',credentialEncryptionKey:'SESSION_CREDENTIAL_KEY'},
    },
  };
}

describe('explicit session startup configuration',()=>{
  it('acknowledges a valid series-wide audience without changing delivery activation',()=>{
    const config=configuration();
    config.providerRegistry={locale:'en',allSeriesRegistrants:true};
    expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({
      ok:true,registryAudience:'series',deliveryEnabled:false,
    });
    expect(validateSessionConfiguration(config,runtime,new Set()).registryAudience).toBeUndefined();
    Object.defineProperty(config.providerRegistry,'allSeriesRegistrants',{get(){throw new Error('private');}});
    expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({
      ok:false,issues:[{code:'invalid-activation',key:'providerRegistry.allSeriesRegistrants'}],
    });
  });

  it('missingSecret reports only the named reference, never a value or supplied object',()=>{
    const result=validateSessionConfiguration(configuration(),runtime,new Set(['ZOOM_WEBHOOK_SECRET','SESSION_CREDENTIAL_KEY']));
    expect(result).toEqual({ok:false,deliveryEnabled:false,maintenanceEnabled:false,managementEnabled:false,issues:[{code:'missing-secret',key:'ZOOM_CLIENT_SECRET'}]});
    const config=configuration();
    config.zoom.credentialRefs.clientSecret='accidentally-pasted-private-value';
    const invalid=validateSessionConfiguration(config,runtime,secretNames);
    expect(invalid.issues).toContainEqual({code:'invalid-secret-reference',key:'zoom.credentialRefs.clientSecret'});
    expect(JSON.stringify(invalid)).not.toContain('accidentally-pasted-private-value');
  });
  it('copiedEnvironment defaults to delivery disabled and refuses another binding activation',()=>{
    const config=configuration();
    expect(validateSessionConfiguration(config,runtime,secretNames)).toEqual({ok:true,deliveryEnabled:false,maintenanceEnabled:false,managementEnabled:false,issues:[]});
    config.deliveryActivation={runtime:{...runtime},enabled:true};
    expect(validateSessionConfiguration(config,runtime,secretNames).deliveryEnabled).toBe(true);
    for(const changed of [
      {environmentId:'staging'}, {organizationId:'org-b'}, {applicationId:'app-b'},
      {branchId:'preview'}, {datasetConnectionId:'dataset-copy'}, {automationActorId:'automation-b'},
    ]){
      const result=validateSessionConfiguration(config,{...runtime,...changed},secretNames);
      expect(result.deliveryEnabled).toBe(false);
      expect(result.issues).toContainEqual({code:'invalid-activation',key:'deliveryActivation'});
    }
  });
  it('invalidCallback rejects unregistered paths, foreign environments and credential-bearing URLs',()=>{
    for(const bad of [
      'https://pilot.example.test/unregistered',
      'https://production.example.test/sessions/zoom/oauth/callback',
      'https://secret:private@pilot.example.test/sessions/zoom/oauth/callback',
      'https://pilot.example.test/sessions/zoom/oauth/callback?token=private',
      'http://pilot.example.test/sessions/zoom/oauth/callback',
    ]){
      const config=configuration();config.zoom.oauthRedirectUrl=bad;
      const result=validateSessionConfiguration(config,runtime,secretNames);
      expect(result.issues).toContainEqual({code:'invalid-callback',key:'zoom.oauthRedirectUrl'});
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
  it('optional channel and generated-address configuration requires only the selected adapters secrets',()=>{
    const config=configuration();
    config.channels={email:{sender:'noreply@example.test',apiTokenRef:'EMAIL_API_TOKEN'}};
    expect(validateSessionConfiguration(config,runtime,secretNames).issues).toEqual([{code:'missing-secret',key:'EMAIL_API_TOKEN'}]);
    config.generatedAddresses={mappingServiceUrl:'https://mapping.example.test',receiverUrl:'https://mail.example.test/inbound',provisioningCredentialRef:'ADDRESS_PROVISIONING_TOKEN',inboundSecretRef:'ADDRESS_INBOUND_SECRET'};
    const available=new Set([...secretNames,'EMAIL_API_TOKEN','ADDRESS_PROVISIONING_TOKEN','ADDRESS_INBOUND_SECRET']);
    expect(validateSessionConfiguration(config,runtime,available).ok).toBe(true);
  });
  it('rejects malformed host bindings and incomplete explicit activations without starting anything',()=>{
    const config=configuration();
    config.deliveryActivation={runtime:{...runtime},enabled:true};
    const result=validateSessionConfiguration(config,{...runtime,automationActorId:''},secretNames);
    expect(result.deliveryEnabled).toBe(false);
    expect(result.issues).toContainEqual({code:'invalid-runtime',key:'runtime.automationActorId'});
    expect(result.issues).toContainEqual({code:'invalid-activation',key:'deliveryActivation'});
  });
  it('rejects epoch-only activation and malformed activation values without throwing',()=>{
    for (const activation of [null, false, {}, {enabled:true}, {enabled:true,runtime:null},
      {enabled:'true',runtime}, {runtime,ownerId:'legacy-owner',epoch:1}]) {
      const config=configuration();
      config.deliveryActivation=activation as unknown as NonNullable<SessionStartupConfiguration['deliveryActivation']>;
      const result=validateSessionConfiguration(config,runtime,secretNames);
      expect(result.deliveryEnabled).toBe(false);
      expect(result.issues).toContainEqual({code:'invalid-activation',key:'deliveryActivation'});
    }
    for (const invalid of [null,{},false,{...runtime,branchId:undefined},{...runtime,branchId:'https://host/main'}]) {
      expect(validateSessionConfiguration(configuration(),invalid,secretNames).ok).toBe(false);
    }
  });
  it('management resource activation is explicit and independent of delivery',()=>{
    const config=configuration();config.managementResource={enabled:true};
    expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,managementEnabled:true,deliveryEnabled:false});
    config.managementResource={enabled:false};config.deliveryActivation={runtime,enabled:true};
    expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,managementEnabled:false,deliveryEnabled:true});
  });
});

it('CN OAuth requires explicit canonical origin AND exact URL while other callbacks remain app-owned',()=>{
  const config=configuration(),callback='https://cn.example.test/sessions/oauth/callback';
  config.zoom.oauthRedirectUrl=callback;config.registeredCallbacks={...config.registeredCallbacks,oauthRedirect:[callback]};
  expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(false);
  config.oauthRedirectOrigins=['https://cn.example.test'];expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(true);
  for(const uri of ['https://cn.example.test/sibling','https://other.example.test/sessions/oauth/callback',callback+'?code=x',callback+'#x']){
    config.zoom.oauthRedirectUrl=uri;expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(false);
  }
  config.zoom.oauthRedirectUrl=callback;
  for(const origin of ['https://cn.example.test/','https://cn.example.test/path','http://cn.example.test','https://user@cn.example.test','https://cn.example.test?x=1']){
    config.oauthRedirectOrigins=[origin];expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(false);
  }
  config.oauthRedirectOrigins=['https://cn.example.test'];
  for(const kind of ['webhook','deauthorization'] as const){
    const field=kind==='webhook'?'webhookUrl':'deauthorizationUrl',old=config.zoom[field];
    config.zoom[field]='https://cn.example.test/sessions/zoom/'+kind;
    config.registeredCallbacks={...config.registeredCallbacks,[kind]:[config.zoom[field]]};
    expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(false);config.zoom[field]=old;
    config.registeredCallbacks={...config.registeredCallbacks,[kind]:[old]};
  }
  expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(true);
});


describe('operator qualified maintenance and registry locale',()=>{
 it('keeps maintenance separate from delivery and UI activation',()=>{const config=configuration();config.managementResource={enabled:true};expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,maintenanceEnabled:false,deliveryEnabled:false,managementEnabled:true});config.maintenanceActivation={runtime:{...runtime},enabled:true};expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,maintenanceEnabled:true,deliveryEnabled:false});delete config.maintenanceActivation;config.deliveryActivation={runtime:{...runtime},enabled:true};expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,maintenanceEnabled:true,deliveryEnabled:true});});
 it('refuses copied maintenance runtime or malformed activation without enabling delivery',()=>{for(const changed of [{organizationId:'foreign'},{applicationId:'foreign'},{environmentId:'foreign'},{datasetConnectionId:'foreign'},{automationActorId:'foreign'},{branchId:'draft'}]){const config=configuration();Reflect.set(config,'maintenanceActivation',{runtime:{...runtime,...changed},enabled:true});const result=validateSessionConfiguration(config,runtime,secretNames);expect(result).toMatchObject({ok:false,maintenanceEnabled:false,deliveryEnabled:false});expect(result.issues).toContainEqual({code:'invalid-activation',key:'maintenanceActivation'});}for(const value of [null,false,{}, {enabled:true},{enabled:'true',runtime}]){const config=configuration();Reflect.set(config,'maintenanceActivation',value);expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:false,maintenanceEnabled:false,deliveryEnabled:false});}});
 it('requires explicit canonical BCP47 locale only when registry is configured',()=>{for(const locale of ['en','en-US','hi','pt-BR']){const config=configuration();config.providerRegistry={locale};expect(validateSessionConfiguration(config,runtime,secretNames).ok).toBe(true);}for(const value of [null,false,{}, {locale:undefined},{locale:''},{locale:'en-us'},{locale:'private value?'}]){const config=configuration();Reflect.set(config,'providerRegistry',value);const result=validateSessionConfiguration(config,runtime,secretNames);expect(result).toMatchObject({ok:false,maintenanceEnabled:false,deliveryEnabled:false});expect(result.issues).toContainEqual({code:'missing-setting',key:'providerRegistry.locale'});expect(JSON.stringify(result)).not.toContain('private value?');}});
 it('handles failed locale reads finitely while preserving ordinary absent registry configuration',()=>{const config=configuration(),foreign=Object.assign(new Error('PRIVATE-LOCALE'),{cause:'PRIVATE-LOCALE'});config.providerRegistry={get locale():string{throw foreign;}};const result=validateSessionConfiguration(config,runtime,secretNames);expect(result.ok).toBe(false);expect(JSON.stringify(result)).not.toContain('PRIVATE-LOCALE');delete config.providerRegistry;expect(validateSessionConfiguration(config,runtime,secretNames)).toMatchObject({ok:true,maintenanceEnabled:false,deliveryEnabled:false});});
});
