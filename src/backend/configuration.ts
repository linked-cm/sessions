import type {SessionRuntimeBinding} from '../contracts/runtime.js';
import {isSessionRecord} from '../contracts/runtime.js';
export type {SessionRuntimeBinding} from '../contracts/runtime.js';

export type ProviderRegistryConfiguration = {
  locale: string;
  /** Use the approved union of all dates in the same recurring Zoom series. */
  allSeriesRegistrants?: boolean;
};

export type SessionCallbackKind = 'oauthRedirect' | 'webhook' | 'deauthorization';

/** References name server-side secrets. Actual values must never enter this object. */
export interface SessionStartupConfiguration {
  publicBaseUrl: string;
  /** Exact server-owned origins; omitted means the app public origin only. */
  oauthRedirectOrigins?: readonly string[];
  registeredCallbacks: Readonly<Record<SessionCallbackKind, readonly string[]>>;
  zoom: {
    clientId: string;
    scopes: readonly string[];
    oauthRedirectUrl: string;
    webhookUrl: string;
    deauthorizationUrl: string;
    credentialRefs: {
      clientSecret: string;
      webhookSecret: string;
      credentialEncryptionKey: string;
    };
  };
  channels?: {
    email?: {sender: string; apiTokenRef: string};
    whatsapp?: {senderId: string; apiTokenRef: string; callbackSecretRef: string};
    push?: {apnsCredentialRef?: string; fcmCredentialRef?: string};
  };
  generatedAddresses?: {
    mappingServiceUrl: string;
    receiverUrl: string;
    provisioningCredentialRef: string;
    inboundSecretRef: string;
  };
  /** Absent by default. A copied environment cannot reuse another binding's activation. */
  deliveryActivation?: {
    runtime: SessionRuntimeBinding;
    enabled: true;
  };
  /** Absent by default. The same runtime identity as delivery; it does not enable sending. */
  maintenanceActivation?: {
    runtime: SessionRuntimeBinding;
    enabled: true;
  };
  /** Explicit registry locale. Absent preserves ordinary non-registry runtime. */
  providerRegistry?: ProviderRegistryConfiguration;
  /** Optional Create Now management resource; independent from connection and sending. */
  managementResource?: {enabled: boolean};
}

export interface SessionConfigurationIssue {
  code: 'missing-setting' | 'missing-secret' | 'invalid-secret-reference' |
    'invalid-callback' | 'invalid-url' | 'invalid-runtime' | 'invalid-activation';
  /** A known configuration path, or a validated secret name; never a supplied value. */
  key: string;
}

export interface SessionConfigurationValidation {
  ok: boolean;
  deliveryEnabled: boolean;
  maintenanceEnabled: boolean;
  managementEnabled: boolean;
  registryAudience?: 'series';
  issues: readonly SessionConfigurationIssue[];
}

const runtimeKeys = ['organizationId','applicationId','environmentId',
  'datasetConnectionId','automationActorId'] as const;
const callbackFields = {
  oauthRedirect:'oauthRedirectUrl', webhook:'webhookUrl', deauthorization:'deauthorizationUrl',
} as const;

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function secureUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return;
    return url;
  } catch { return; }
}

/**
 * Pure startup validation. It neither reads process.env nor fetches provider endpoints.
 * The host supplies only the names of secrets it successfully resolved, not their values.
 * This is configuration validation, not request authorization or proof of provider approval.
 */
export function validateSessionConfiguration(
  configuration: SessionStartupConfiguration,
  runtime: unknown,
  availableSecretNames: ReadonlySet<string>,
): SessionConfigurationValidation {
  const issues: SessionConfigurationIssue[] = [];
  const issue = (code: SessionConfigurationIssue['code'], key: string) => { issues.push({code,key}); };
  const requireSetting = (value: unknown, key: string) => {
    if (!nonempty(value)) issue('missing-setting',key);
  };
  const requireSecret = (reference: unknown, key: string) => {
    if (typeof reference !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(reference)) {
      issue('invalid-secret-reference',key);
    } else if (!availableSecretNames.has(reference)) {
      issue('missing-secret',reference);
    }
  };
  const binding = isSessionRecord(runtime) ? runtime : {};
  for (const key of runtimeKeys) {
    if (!nonempty(binding[key])) issue('invalid-runtime','runtime.'+key);
  }
  if (binding.branchId !== 'main') issue('invalid-runtime','runtime.branchId');
  const base = secureUrl(configuration.publicBaseUrl);
  if (!base) issue('invalid-url','publicBaseUrl');
  requireSetting(configuration.zoom.clientId,'zoom.clientId');
  if (!configuration.zoom.scopes.length || configuration.zoom.scopes.some(scope => !nonempty(scope))) {
    issue('missing-setting','zoom.scopes');
  }
  const oauthOrigins=configuration.oauthRedirectOrigins===undefined?(base?[base.origin]:[]):configuration.oauthRedirectOrigins;
  if(!Array.isArray(oauthOrigins)||oauthOrigins.some(origin=>{const url=secureUrl(origin);return !url||url.origin!==origin;})) {
    issue('invalid-url','oauthRedirectOrigins');
  }
  for (const kind of Object.keys(callbackFields) as SessionCallbackKind[]) {
    const field = callbackFields[kind];
    const value = configuration.zoom[field];
    const url = secureUrl(value);
    if (!url || !base || !(kind==='oauthRedirect'?Array.isArray(oauthOrigins)&&oauthOrigins.includes(url.origin):url.origin===base.origin) || !configuration.registeredCallbacks[kind].includes(value)) {
      issue('invalid-callback','zoom.'+field);
    }
  }
  for (const key of ['clientSecret','webhookSecret','credentialEncryptionKey'] as const) {
    requireSecret(configuration.zoom.credentialRefs[key],'zoom.credentialRefs.'+key);
  }
  const channels = configuration.channels;
  if (channels?.email) {
    requireSetting(channels.email.sender,'channels.email.sender');
    requireSecret(channels.email.apiTokenRef,'channels.email.apiTokenRef');
  }
  if (channels?.whatsapp) {
    requireSetting(channels.whatsapp.senderId,'channels.whatsapp.senderId');
    requireSecret(channels.whatsapp.apiTokenRef,'channels.whatsapp.apiTokenRef');
    requireSecret(channels.whatsapp.callbackSecretRef,'channels.whatsapp.callbackSecretRef');
  }
  if (channels?.push) {
    if (!channels.push.apnsCredentialRef && !channels.push.fcmCredentialRef) issue('missing-setting','channels.push');
    if (channels.push.apnsCredentialRef !== undefined) requireSecret(channels.push.apnsCredentialRef,'channels.push.apnsCredentialRef');
    if (channels.push.fcmCredentialRef !== undefined) requireSecret(channels.push.fcmCredentialRef,'channels.push.fcmCredentialRef');
  }
  if (configuration.generatedAddresses) {
    for (const key of ['mappingServiceUrl','receiverUrl'] as const) {
      if (!secureUrl(configuration.generatedAddresses[key])) issue('invalid-url','generatedAddresses.'+key);
    }
    for (const key of ['provisioningCredentialRef','inboundSecretRef'] as const) {
      requireSecret(configuration.generatedAddresses[key],'generatedAddresses.'+key);
    }
  }
  const qualifiedActivation = (value: unknown): boolean => {
    if (value === undefined) return false;
    const selected = isSessionRecord(value) && isSessionRecord(value.runtime) ? value.runtime : undefined;
    return !!selected && runtimeKeys.every(key => nonempty(selected[key]) && selected[key] === binding[key]) &&
      selected.branchId === 'main' && binding.branchId === 'main' && isSessionRecord(value) && value.enabled === true;
  };
  const delivery = configuration.deliveryActivation;
  const maintenance = configuration.maintenanceActivation;
  if (delivery !== undefined && !qualifiedActivation(delivery)) issue('invalid-activation','deliveryActivation');
  if (maintenance !== undefined && !qualifiedActivation(maintenance)) issue('invalid-activation','maintenanceActivation');
  const registry: unknown = configuration.providerRegistry;
  let allSeriesRegistrants = false;
  if (registry !== undefined) {
    let locale: unknown;
    if (!isSessionRecord(registry)) locale = undefined;
    else { try { locale = registry.locale; } catch { locale = undefined; } }
    if (!canonicalLocale(locale)) issue('missing-setting','providerRegistry.locale');
    let series: unknown;
    try { series = isSessionRecord(registry) ? registry.allSeriesRegistrants : undefined; }
    catch { issue('invalid-activation','providerRegistry.allSeriesRegistrants'); }
    if (series !== undefined && typeof series !== 'boolean') issue('invalid-activation','providerRegistry.allSeriesRegistrants');
    allSeriesRegistrants = series === true;
  }
  const resource: unknown = configuration.managementResource;
  if (resource !== undefined && (!isSessionRecord(resource) || typeof resource.enabled !== 'boolean')) {
    issue('invalid-activation','managementResource');
  }
  const ok = issues.length === 0;
  const deliveryQualified = qualifiedActivation(delivery);
  const maintenanceQualified = qualifiedActivation(maintenance);
  return {ok,deliveryEnabled:deliveryQualified && ok,maintenanceEnabled:(maintenanceQualified || deliveryQualified) && ok,
    managementEnabled:isSessionRecord(resource) && resource.enabled === true && ok,
    ...(ok&&allSeriesRegistrants?{registryAudience:'series' as const}:{}),issues};
}

function canonicalLocale(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const locales = Intl.getCanonicalLocales(value);
    return locales.length === 1 && locales[0] === value;
  } catch { return false; }
}
