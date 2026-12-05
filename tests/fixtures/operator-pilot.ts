import {createSessionRuntime, type ReadySessionRuntime} from '../../src/backend/host/composition.js';
import type {SessionHostChannel, SessionRuntimeOptions} from '../../src/backend/host/types.js';
import {SessionMainAccessError, type MainSessionBinding} from '../../src/backend/main/context.js';
import type {AuthorizedMainContext} from '../../src/contracts/runtime.js';
import type {SessionOrganizerOperation} from '../../src/contracts/management.js';

/** Temporary refusal until a separately approved live intake exists. Not live proof. */
export const LIVE_PILOT_NOT_CONFIGURED = 'Live Zoom pilot is not configured';
export const OAUTH_CALLBACK_REFUSED = 'OAuth callback refused';
export const EMAIL_TRANSPORT_REFUSED = 'Email transport refused';

export type OperatorPilotStage = 'read' | 'send';
type MailChannel = Extract<SessionHostChannel, {kind: 'zeptomail'}>;

/** Caller-supplied SDK ports. Synthetic fakes stay in the test that builds these values. */
export interface OperatorPilotPorts {
  readonly options: SessionRuntimeOptions;
  readonly binding: MainSessionBinding;
  readonly operator: AuthorizedMainContext;
  readonly provider: typeof fetch;
  readonly transport: {authorization: MailChannel['options']['authorization']; http: MailChannel['options']['http']};
  readonly stage?: OperatorPilotStage;
  /** Explicit protected READ test monitor; never enables delivery. */
  readonly maintenanceOnly?: boolean;
  readonly allowedOperations: readonly SessionOrganizerOperation[];
}

export interface OperatorPilot {
  readonly stage: OperatorPilotStage;
  /** Explicit entry. Construction does not read config files, secrets, the environment, or the network. */
  open(): ReadySessionRuntime;
  begin(runtime: ReadySessionRuntime, connectionId: string): Promise<{connectionId: string; authorizationUrl: string}>;
  /** Trusted redirect must be the configured URL. Callback query values never enter the error text. */
  complete(runtime: ReadySessionRuntime, redirectUrl: string, callbackUrl: string): Promise<{connectionId: string}>;
  stop(runtime: ReadySessionRuntime): Promise<void>;
}

const SESSION_UNAVAILABLE = 'Session request unavailable';
const oauthErrorFields = ['error', 'error_description', 'error_uri'] as const;

export function parseOAuthCallback(redirectUrl: string, callbackUrl: string): {state: string; code: string} {
  let expected: URL, actual: URL;
  try {
    expected = new URL(redirectUrl);
    actual = new URL(callbackUrl);
  } catch {
    throw new Error(OAUTH_CALLBACK_REFUSED);
  }
  const state = actual.searchParams.get('state');
  const code = actual.searchParams.get('code');
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname || actual.username || actual.password || actual.hash ||
    oauthErrorFields.some(key => actual.searchParams.has(key)) ||
    actual.searchParams.getAll('state').length !== 1 || actual.searchParams.getAll('code').length !== 1 || !state || !code) {
    throw new Error(OAUTH_CALLBACK_REFUSED);
  }
  return {state, code};
}

/** Undefined and read are the closed default. Only a literal send arms email. */
function selectedStage(ports: OperatorPilotPorts): OperatorPilotStage {
  let stage: OperatorPilotStage | undefined;
  try {
    stage = ports.stage;
  } catch {
    throw new Error(SESSION_UNAVAILABLE);
  }
  if (stage === undefined || stage === 'read') return 'read';
  if (stage === 'send') return 'send';
  throw new Error(SESSION_UNAVAILABLE);
}

/**
 * Send arms email delivery and preserves an explicit maintenanceActivation.
 * Actual SDK start() can also start configured background sync when delivery or
 * maintenance qualifies. This stage is email arming, not a provider permission system.
 * Default read drops both inherited activations. Explicit maintenance-only read
 * preserves the native audit path and removes all delivery adapters.
 */
function stageOptions(ports: OperatorPilotPorts, stage: OperatorPilotStage): SessionRuntimeOptions {
  const maintenanceOnly = ports.maintenanceOnly;
  if ((maintenanceOnly !== undefined && typeof maintenanceOnly !== 'boolean') || (maintenanceOnly === true && stage !== 'read')) throw new Error(SESSION_UNAVAILABLE);
  const options = ports.options;
  const configuration = options.configuration ? structuredClone(options.configuration) : undefined;
  if (configuration && stage === 'send') configuration.deliveryActivation = {runtime: {...options.runtime}, enabled: true};
  if (configuration && stage === 'read') {
    delete configuration.deliveryActivation;
    if (maintenanceOnly) configuration.maintenanceActivation = {runtime: {...options.runtime}, enabled: true};
    else delete configuration.maintenanceActivation;
  }
  const transport = ports.transport;
  const authorizeTransport = transport.authorization.bind(transport);
  const sendTransport = transport.http.bind(transport);
  const fetchProvider = ports.provider.bind(ports);
  const authorizeSelectedOrganizer = options.authorizeOrganizer.bind(options);
  const adapters = (maintenanceOnly ? [] : options.channels.adapters).map(channel => {
    if (channel.kind !== 'zeptomail') return channel;
    const guarded: MailChannel = {...channel, options: {...channel.options,
      authorization: () => {
        if (stage !== 'send') throw new Error(EMAIL_TRANSPORT_REFUSED);
        return authorizeTransport();
      },
      http: request => {
        if (stage !== 'send') throw new Error(EMAIL_TRANSPORT_REFUSED);
        return sendTransport(request);
      },
    }};
    return guarded;
  });
  const allowed = new Set(ports.allowedOperations);
  const fetcher: typeof fetch = (input, init) => fetchProvider(input, init);
  const oauth = {...options.oauth, fetcher};
  const channels = {...options.channels, adapters};
  const authorizeOrganizer: SessionRuntimeOptions['authorizeOrganizer'] = async (ctx, operation) => {
    if (ctx.actorId === options.runtime.automationActorId || !allowed.has(operation)) throw new SessionMainAccessError();
    await authorizeSelectedOrganizer(ctx, operation);
  };
  const selected = {binding: ports.binding, oauth, channels, authorizeOrganizer};
  if (configuration) return {...options, ...selected, configuration};
  const {configuration: absent, ...present} = options;
  void absent;
  return {...present, ...selected};
}

function openedRedirect(runtime: ReadySessionRuntime): string {
  const redirectUri = runtime.configuration.zoom.oauthRedirectUrl;
  if (!redirectUri) throw new Error(OAUTH_CALLBACK_REFUSED);
  return redirectUri;
}

export function createOperatorPilot(ports: OperatorPilotPorts): OperatorPilot {
  return {
    get stage() { return selectedStage(ports); },
    open() {
      try {
        const stage = selectedStage(ports);
        const runtime = createSessionRuntime(stageOptions(ports, stage));
        if (runtime.status !== 'ready') throw new Error(SESSION_UNAVAILABLE);
        return runtime;
      } catch {
        throw new Error(SESSION_UNAVAILABLE);
      }
    },
    async begin(runtime, connectionId) {
      const redirectUri = openedRedirect(runtime);
      try {
        return await runtime.runNative(ports.operator, components => components.services.organizer.beginConnection(ports.operator, {connectionId, redirectUri}));
      } catch {
        throw new Error(OAUTH_CALLBACK_REFUSED);
      }
    },
    async complete(runtime, redirectUrl, callbackUrl) {
      const redirectUri = openedRedirect(runtime);
      if (redirectUrl !== redirectUri) throw new Error(OAUTH_CALLBACK_REFUSED);
      const {state, code} = parseOAuthCallback(redirectUrl, callbackUrl);
      try {
        return await runtime.runNative(ports.operator, components => components.services.organizer.completeConnection(ports.operator, {state, code}));
      } catch {
        throw new Error(OAUTH_CALLBACK_REFUSED);
      }
    },
    stop(runtime) {
      return runtime.stop();
    },
  };
}
