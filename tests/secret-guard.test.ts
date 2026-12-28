import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '../src/server/index.js';
import {
  applySecretGuardToStoredText,
  redactSecrets,
  scanForSecrets,
  SECRET_LABELS,
  type SecretType,
} from '../src/server/hooks/secret-guard.js';
import { redactString } from '../src/server/logger.js';
import { AppError, ERROR_CODES } from '../src/shared/errors.js';
import { makeTempDir, removeTempDirs } from './adapters-harness.js';

afterEach(removeTempDirs);

/** Put together from pieces, so that no scanner takes this file for a leak. */
const join = (...parts: string[]) => parts.join('');
/** Random-looking text of any length that is the same in every run. */
const random = (chars: number, alphabet = 'a7Qx3kZp9LmT2vRb8NcY5wHd1GsJ4fUe6X') =>
  Array.from({ length: chars }, (_, i) => alphabet[(i * 7 + Math.floor(i / 5) * 3) % alphabet.length]).join('');
const HEX = '3f9a0c7be15d2846';
const PEM_BODY = [random(64), random(64), `${random(20)}==`].join('\n');
const pem = (name: string, body: string, end = true) =>
  join('-----BEG', 'IN ', name, '-----\n', body, end ? join('\n-----E', 'ND ', name, '-----') : '');

/** One made-up secret of every kind, and text that only starts like it. */
const SAMPLES: Record<SecretType, { real: string[]; harmless: string[] }> = {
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
const TYPES = Object.keys(SAMPLES) as SecretType[];

describe('Secrets in pasted text', () => {
  it('has a sample for every format', () => {
    expect(TYPES.sort()).toEqual(Object.keys(SECRET_LABELS).sort());
  });

  it.each(TYPES)('finds: %s', (type) => {
    for (const real of SAMPLES[type].real) {
      const text = `Why does this fail?\n${real}\nThank you.`;
      const { scan, redactedText } = redactSecrets(text);
      expect(scan.types, real).toEqual([type]);
      expect(redactedText).toContain(`[REDACTED:${type}]`);
      expect(redactedText.startsWith('Why does this fail?\n')).toBe(true);
      expect(redactedText.endsWith('\nThank you.')).toBe(true);
      // Nothing of the random part stays behind.
      for (const part of real.match(/[A-Za-z0-9]{16,}/g) ?? []) expect(redactedText, real).not.toContain(part);
    }
  });

  it.each(TYPES)('leaves alone what only starts like it: %s', (type) => {
    for (const harmless of SAMPLES[type].harmless) expect(scanForSecrets(harmless).types, harmless).toEqual([]);
  });

  it('leaves everyday text alone', () => {
    const texts = [
      'Compare SQLite WAL with rollback journals. Which one is safer on a laptop?',
      'commit 9fceb02d0ae598e95dc970b74767f19372d61af8 changed src/server/hooks/registry.ts',
      'id 123e4567-e89b-12d3-a456-426614174000, build 20241231.4, sha256:9b74c9897bac770ffc029102a200c5de',
      'import { createHash } from "node:crypto"; const key = createHash("sha256").update(secret).digest("hex");',
      '"integrity": "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=="',
      'Das Passwort: Wie lang sollte es sein? The secret to good soup: patience and salt.',
      'Set ANTHROPIC_API_KEY, XAI_API_KEY and GEMINI_API_KEY in .env. A token is about four letters long.',
    ];
    for (const text of texts) expect(scanForSecrets(text).types, text).toEqual([]);
  });

  it('keeps the rest of an address and of a setting readable', () => {
    const [address] = SAMPLES.url_password.real;
    expect(redactSecrets(address!).redactedText).toBe('postgres://app:[REDACTED:url_password]@db.example.com:5432/app');
    expect(redactSecrets(SAMPLES.named_secret.real[0]!).redactedText).toBe('DB_PASSWORD=[REDACTED:named_secret]');
  });

  it('calls a key by its name when it stands in a setting, an address or a header', () => {
    const [gitHub] = SAMPLES.github_token.real;
    for (const text of [`GH_TOKEN=${gitHub}`, `https://me:${gitHub}@github.com/a/b.git`, `Authorization: Bearer ${gitHub}`]) {
      expect(scanForSecrets(text).types, text).toEqual(['github_token']);
    }
  });

  it('takes no longer for text that is made to be slow', () => {
    const header = join('-----BEG', 'IN PRIVATE KEY-----');
    const texts = ['token=', 'sk-', header, 'Bearer ', 'a://b:', 'token=a1b2c3d4e5f6g7h8i9j0(']
      .map((piece) => piece.repeat(Math.ceil(200_000 / piece.length)))
      .concat(`${header}${'a'.repeat(200_000)}`);
    for (const text of texts) {
      const startedAt = performance.now();
      scanForSecrets(text);
      expect(performance.now() - startedAt, text.slice(0, 30)).toBeLessThan(1_500);
    }
  });
});

describe('What happens with a secret', () => {
  const text = `Is ${SAMPLES.slack_token.real[0]} still valid?`;

  it('says in plain words what was found', () => {
    expect(() => applySecretGuardToStoredText(text, 'block')).toThrow(AppError);
    expect(() => applySecretGuardToStoredText(text, 'block')).toThrow(/seems to contain a secret \(Slack token\)/);
    expect(applySecretGuardToStoredText(text, 'redact')).toMatchObject({
      text: 'Is [REDACTED:slack_token] still valid?',
      notice: expect.stringContaining('Slack token'),
    });
    expect(applySecretGuardToStoredText(text, 'warn')).toMatchObject({ text, notice: expect.stringContaining('Slack token') });
    expect(applySecretGuardToStoredText(text, 'off')).toEqual({ text });
  });
});

describe('Text that is stored and sent along with every prompt', () => {
  const secret = SAMPLES.github_token.real[0]!;
  const start = async (mode: string) => {
    const root = makeTempDir();
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(root, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
        SECRET_GUARD_MODE: mode,
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
    });
    const send = async (method: string, url: string, body: unknown) => {
      const response = await fetch(`${server.baseUrl}${url}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const profile = (await send('POST', '/api/profiles', { name: 'Harmless', kind: 'project', contentMd: 'Be brief.' })).body.profile;
    const thread = (await send('POST', '/api/threads', { title: 'A thread' })).body.thread;
    const save = {
      'a new profile': () => send('POST', '/api/profiles', { name: 'New', kind: 'project', contentMd: `Use ${secret}` }),
      'a changed profile': () => send('PATCH', `/api/profiles/${profile.id}`, { contentMd: `Use ${secret}` }),
      'a changed brief': () => send('PATCH', `/api/threads/${thread.id}/brief`, { briefMd: `Use ${secret}` }),
    };
    const stored = () => JSON.stringify([server.repo.listProfiles(), server.repo.getThread(thread.id)]);
    return { server, save, stored };
  };

  it('is refused with a secret in it, and not stored', async () => {
    const { server, save, stored } = await start('block');
    try {
      for (const [what, request] of Object.entries(save)) {
        const { status, body } = await request();
        expect(status, what).toBe(422);
        expect(body.error, what).toMatchObject({ code: ERROR_CODES.SECRET_DETECTED });
        expect(JSON.stringify(body), what).not.toContain(secret);
      }
      expect(stored()).not.toContain(secret);
      expect(stored()).toContain('Be brief.');
    } finally {
      await server.shutdown();
    }
  });

  it('is stored without the secret in redact mode', async () => {
    const { server, save, stored } = await start('redact');
    try {
      for (const [what, request] of Object.entries(save)) expect((await request()).status, what).toBeLessThan(300);
      expect(stored()).not.toContain(secret);
      expect(stored().match(/\[REDACTED:github_token\]/g)).toHaveLength(3);
    } finally {
      await server.shutdown();
    }
  });
});

describe('The other places that know these formats', () => {
  const PREFIXED = TYPES.filter((type) => !['named_secret', 'bearer_token', 'url_password'].includes(type));

  it('are the log', () => {
    for (const type of TYPES) {
      for (const real of SAMPLES[type].real) {
        const logged = redactString(`failed with ${real}`);
        for (const part of real.match(/[A-Za-z0-9]{16,}/g) ?? []) expect(logged, type).not.toContain(part);
      }
    }
    expect(redactString(SAMPLES.url_password.real[1]!)).not.toContain('Secre7Word');
  });

  it('and the check before a commit', () => {
    const hook = fs.readFileSync(new URL('../.githooks/pre-commit', import.meta.url), 'utf8');
    const regex = /^secret_regex='(.+)'$/m.exec(hook)![1]!;
    const found = (line: string): boolean => {
      try {
        execFileSync('grep', ['-Eq', '--', regex], { input: `${line}\n` });
        return true;
      } catch {
        return false;
      }
    };
    for (const type of PREFIXED) expect(found(SAMPLES[type].real[0]!), type).toBe(true);
    expect(found('sk-refactor-the-login-page-flow')).toBe(false);
  });
});
