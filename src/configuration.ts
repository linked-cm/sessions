/** Server startup configuration: explicit host input only, no environment reads on import. */
export {validateSessionConfiguration} from './backend/configuration.js';
export type {SessionRuntimeBinding,SessionCallbackKind,SessionStartupConfiguration,
  SessionConfigurationIssue,SessionConfigurationValidation} from './backend/configuration.js';
