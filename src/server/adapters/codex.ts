import { ERROR_CODES } from '../../shared/errors.js';
import type {
  AdapterEvent,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
} from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';

/** ChatGPT through the official Codex CLI. */
export class CodexCliAdapter implements ProviderAdapter {
  readonly id = 'codex' as const;
  readonly transport = 'cli-oneshot' as const;
  readonly capabilities: ProviderCapabilities;

  constructor(config: AppConfig, _logger?: Logger) {
    this.capabilities = {
      supportsImages: false,
      supportsJsonSchema: false,
      access: { web: true, files: true },
      models: { fast: config.providers.codex.models.fast, deep: config.providers.codex.models.deep },
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    return {
      provider: 'codex',
      enabled: true,
      transport: this.transport,
      ready: false,
      authStatus: 'unknown',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: false,
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
      lastErrorCode: ERROR_CODES.CLI_NOT_FOUND,
    };
  }

  async *streamTurn(): AsyncGenerator<AdapterEvent, void, void> {
    yield {
      type: 'error',
      code: ERROR_CODES.CLI_NOT_FOUND,
      message: 'The Codex CLI is not set up.',
      retryable: false,
    };
  }
}
