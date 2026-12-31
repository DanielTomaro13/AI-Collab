import type { AgentMap, BuiltInId, ProviderId } from '../../shared/types.js';

/**
 * What a CLI needs to reach the internet behind a company proxy: where the proxy is, and which
 * certificates to trust. Left out on purpose are settings that weaken this, such as
 * NODE_TLS_REJECT_UNAUTHORIZED, and settings that load code into a program, such as NODE_OPTIONS.
 */
const NETWORK_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;

/** Of this only where the proxy is and whom to trust, for what the app itself loads. */
export const networkEnvOf = (env: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(NETWORK_KEYS.flatMap((key) => (env[key] ? [[key, env[key]]] : [])));

/** Each provider's own sign-in and certificate settings. No other provider's CLI may see them. */
const OWN_KEYS: AgentMap<readonly string[]> = {
  claude: [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_CLIENT_CERT',
    'CLAUDE_CODE_CLIENT_KEY',
    'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  ],
};

export type CliEnv = Readonly<Record<BuiltInId, Readonly<Record<string, string>>>>;

/**
 * Picks what each CLI gets besides PATH, HOME and the like. `env` includes the `.env` file, because
 * a server that macOS starts at login has none of the settings of the owner's terminal.
 */
export function readCliEnv(env: Readonly<Record<string, string | undefined>>): CliEnv {
  const pick = (provider: ProviderId): Record<string, string> =>
    Object.fromEntries(
      [...NETWORK_KEYS, ...(OWN_KEYS[provider] ?? [])].flatMap((key) => {
        const value = env[key]?.trim();
        return value ? [[key, value]] : [];
      }),
    );
  return {
    claude: pick('claude'),
    antigravity: pick('antigravity'),
    grok: pick('grok'),
    codex: pick('codex'),
  };
}
