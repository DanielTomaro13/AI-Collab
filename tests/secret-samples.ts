import type { SecretType } from '../src/server/hooks/secret-guard.js';

/** Put together from pieces, so that no scanner takes this file for a leak. */
export const join = (...parts: string[]) => parts.join('');
/** Random-looking text of any length that is the same in every run. */
const random = (chars: number, alphabet = 'a7Qx3kZp9LmT2vRb8NcY5wHd1GsJ4fUe6X') =>
  Array.from({ length: chars }, (_, i) => alphabet[(i * 7 + Math.floor(i / 5) * 3) % alphabet.length]).join('');
const HEX = '3f9a0c7be15d2846';
const PEM_BODY = [random(64), random(64), `${random(20)}==`].join('\n');
const pem = (name: string, body: string, end = true) =>
  join('-----BEG', 'IN ', name, '-----\n', body, end ? join('\n-----E', 'ND ', name, '-----') : '');

/** One made-up secret of every kind, and text that only starts like it. */
export const SAMPLES: Record<SecretType, { real: string[]; harmless: string[] }> = {
  anthropic_key: {
    real: [join('sk-', 'ant-api03-', random(40), '-', random(40), 'AA')],
    harmless: [join('sk-', 'ant-your-key-goes-here'), join('sk-', 'ant-api03-', 'x'.repeat(40))],
  },
  openai_project_key: {
    real: [join('sk-', 'proj-', random(48)), join('sk-', 'svcacct-', random(48))],
    harmless: [join('sk-', 'proj-name-of-the-new-project-folder')],
  },
  openai_key: {
    real: [join('sk-', random(48)), join('sk-', 'or-v1-', random(64, HEX))],
    harmless: ['sk-refactor-the-login-page-flow', 'sk-2024-12-31-release-notes-draft', 'task-sk-learn-pipeline-2-with-scaling'],
  },
  xai_key: { real: [join('xai-', random(80))], harmless: [join('xai', '-grok-api-client-for-node-18-and-up')] },
  google_api_key: {
    real: [join('AI', 'za', random(35))],
    harmless: [join('AI', 'za_your_google_key_goes_in_here_please')],
  },
  google_oauth_secret: { real: [join('GOC', 'SPX-', random(28))], harmless: ['GOCSPX is how these start'] },
  github_token: {
    real: ['p', 'o', 'u', 's', 'r'].map((kind) => join('gh', kind, '_', random(36))).concat(join('github', '_pat_', random(22), '_', random(59))),
    harmless: ['ghp_and_gho_are_the_two_token_prefixes', 'github_pat_name_of_the_setting_in_the_docs'],
  },
  gitlab_token: { real: [join('gl', 'pat-', random(20))], harmless: [join('gl', 'pat-your-token-goes-in-here-please')] },
  aws_access_key: {
    real: [join('AK', 'IA', random(16, 'Q7ZK2MX9')), join('AS', 'IA', random(16, 'Q7ZK2MX9'))],
    // The key that Amazon uses in its own documentation.
    harmless: [join('AK', 'IA', 'IOSFODNN7', 'EXAMPLE'), join('AK', 'IA', 'MARUANDTHEOTHERS')],
  },
  slack_token: {
    real: [join('xo', 'xb-', '123456789012-', random(24)), join('xa', 'pp-1-A0123456-', '9876543210-', random(24))],
    harmless: ['xoxb-your-bot-token'],
  },
  slack_webhook: {
    real: [join('https://hooks.', 'slack.com/services/', 'T01ABCDEF/', 'B02GHIJKL/', random(24))],
    harmless: ['https://hooks.slack.com/services/T000/B000/abc', 'https://api.slack.com/messaging/webhooks'],
  },
  stripe_key: {
    real: [join('sk', '_live_', random(24)), join('rk', '_test_', random(24))],
    harmless: ['sk_live_and_sk_test_are_the_two_modes'],
  },
  stripe_webhook_secret: { real: [join('wh', 'sec_', random(32))], harmless: ['whsec_name_of_your_secret_in_the_dashboard'] },
  npm_token: { real: [join('np', 'm_', random(36))], harmless: ['npm_config_registry and npm_lifecycle_event'] },
  tailscale_key: {
    real: [join('ts', 'key-auth-', random(12), 'CNTRL-', random(32))],
    harmless: ['tskey-auth-goes-into-the-settings'],
  },
  hugging_face_token: { real: [join('h', 'f_', random(34))], harmless: ['hf_hub_download(repo_id, filename)'] },
  groq_key: { real: [join('gs', 'k_', random(52))], harmless: ['gsk_name_of_the_variable_that_holds_the_key_for_groq'] },
  pypi_token: { real: [join('py', 'pi-', random(120))], harmless: ['pypi-publish-action'] },
  docker_token: { real: [join('dc', 'kr_pat_', random(27))], harmless: ['dckr_pat_ is the prefix'] },
  sendgrid_key: { real: [join('S', 'G.', random(22), '.', random(43))], harmless: ['SG.Region.Name'] },
  url_password: {
    real: [join('postgres://app:', 'v9!kTq2mZ', '@db.example.com:5432/app'), join('http://me:', 'Secre7Word', '@proxy.example.com:8080')],
    harmless: [
      'postgres://user:password@localhost:5432/db',
      'postgres://postgres:postgres@localhost/db',
      'https://user:${PASSWORD}@example.com',
      'https://user:<password>@example.com',
      'redis://localhost:6379/0 and mail me@example.com',
      'see https://example.com/a:something@2x.png',
      'git@github.com:owner/project.git',
    ],
  },
  named_secret: {
    real: [
      join('DB_PASSWORD=', random(24)),
      join('"client_secret": "', random(32), '"'),
      join('aws_secret_access_key = ', random(20), '/', random(19)),
      join('api-key: ', random(40, HEX)),
    ],
    harmless: [
      'TOKEN = getTokenFromTheKeychain()',
      join('const token = ', 'req.headers.authorizationV2;'),
      'PASSWORD=<your password>',
      join('PASSWORD=', 'change-me-before-you-go-live-2024'),
      join('secret: ', 'my-service-account-secret-v2'),
      join('token = ', 'sha256HashOfTheUserAndHost'),
      'TOKEN_FILE=/run/secrets/app1/token2/v3b4c5',
      join('max_tokens: 32000, tokenizer = ', 'llama3BpeTokenizerV2Fast'),
      'password: ********************************',
      join('Which coin is token: ', '0x', random(40, HEX), '?'),
    ],
  },
  bearer_token: {
    real: [join('Authorization: Bearer ', random(40))],
    harmless: ['Authorization: Bearer <your-access-token>', 'Bearer authentication-is-described-in-rfc-6750'],
  },
  pem_private_key: {
    real: [
      pem(join('RSA PRI', 'VATE KEY'), PEM_BODY),
      pem(join('PGP PRI', 'VATE KEY BLOCK'), `Version: GnuPG v2\n\n${PEM_BODY}\n=aB3x`),
      // As in the key file of a Google service account.
      join('{"private_key": "', pem(join('PRI', 'VATE KEY'), PEM_BODY).replaceAll('\n', '\\n'), '\\n"}'),
      // The end was not copied.
      pem(join('PRI', 'VATE KEY'), PEM_BODY, false),
    ],
    harmless: [
      `What does ${pem(join('PRI', 'VATE KEY'), '', false)} at the top of a file mean?`,
      pem(join('PRI', 'VATE KEY'), '...'),
      `${pem(join('PRI', 'VATE KEY'), '...')}\n${random(64)}`,
      pem('PUBLIC KEY', PEM_BODY),
      pem('CERTIFICATE', PEM_BODY),
    ],
  },
};
