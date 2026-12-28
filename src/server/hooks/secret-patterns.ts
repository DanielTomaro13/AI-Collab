/**
 * What pasted keys, tokens and passwords look like. Used by the secret guard and by the log, and
 * matched in `.githooks/pre-commit`. Every pattern takes linear time.
 */
export interface SecretFormat {
  type: string;
  /** What to call it in a message to the owner. */
  label: string;
  /** Marks the secret itself with the group `secret` when the match is longer than that. */
  regex: RegExp;
  /** Tells a real key from a word that merely starts like one. */
  looksReal?: (secret: string) => boolean;
}

/** Keys hold a long piece of random letters with digits in it. Names of branches and files do not. */
function hasRandomPart(minChars: number): (secret: string) => boolean {
  return (secret) =>
    secret.split(/[^A-Za-z0-9]+/).some((part) => part.length >= minChars && /\d/.test(part));
}

/** How often letters and digits follow each other directly: often in random text, rarely in names. */
function mixesLettersAndDigits(value: string): boolean {
  const changes = value.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0;
  return changes >= 4;
}

/** Words that documentation uses in place of a real value. A random value never holds one by chance. */
const SAMPLE_RE = /example|placeholder|change_?me|redacted|x{5}/i;
const SAMPLE_PASSWORD_RE =
  /^(?:(?:your|my|the|db|some)?[-_]?(?:pass(?:word|wd)?|passwort|pwd|pw|secret|token|key)|user(?:name)?|test(?:ing)?|admin|root|postgres|mysql|guest|foobar|hunter2|\.+|\*+)\d{0,3}$/i;

export function isSample(secret: string): boolean {
  return SAMPLE_RE.test(secret);
}

/** The public address of a coin or contract, which people do call a token. */
const PUBLIC_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;

const START = '(?<![A-Za-z0-9_-])';
const key = (pattern: string): RegExp => new RegExp(START + pattern, 'g');

/** From specific to general, so that a key is called what it is. */
export const SECRET_FORMATS = [
  { type: 'anthropic_key', label: 'Anthropic key', regex: key('sk-ant-[A-Za-z0-9_-]{10,}'), looksReal: hasRandomPart(10) },
  {
    type: 'openai_project_key',
    label: 'OpenAI key',
    regex: key('sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}'),
    looksReal: hasRandomPart(10),
  },
  {
    // Many other services copied this format.
    type: 'openai_key',
    label: 'OpenAI key',
    regex: key('sk-(?!ant-)[A-Za-z0-9_-]{20,}'),
    looksReal: hasRandomPart(16),
  },
  {
    type: 'xai_key',
    label: 'xAI key',
    regex: key('xai-[A-Za-z0-9_-]{20,}'),
    looksReal: hasRandomPart(16),
  },
  { type: 'google_api_key', label: 'Google key', regex: key('AIza[0-9A-Za-z_-]{20,}'), looksReal: hasRandomPart(8) },
  { type: 'google_oauth_secret', label: 'Google client secret', regex: key('GOCSPX-[A-Za-z0-9_-]{20,}') },
  {
    type: 'github_token',
    label: 'GitHub token',
    regex: key('(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}'),
    looksReal: hasRandomPart(16),
  },
  {
    type: 'gitlab_token',
    label: 'GitLab token',
    regex: key('gl(?:pat|ptt|dt|rt|cbt|ft|soat|oas)-[A-Za-z0-9_.-]{20,}'),
    looksReal: hasRandomPart(6),
  },
  {
    type: 'aws_access_key',
    label: 'AWS key',
    regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    looksReal: hasRandomPart(20),
  },
  {
    type: 'slack_token',
    label: 'Slack token',
    regex: key('(?:xox[abeoprs]-|xapp-)[A-Za-z0-9-]{10,}'),
    looksReal: (secret) => /\d{5}/.test(secret),
  },
  {
    type: 'slack_webhook',
    label: 'Slack webhook address',
    regex: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/T[A-Z0-9]{6,}\/[A-Za-z0-9]{6,}\/[A-Za-z0-9/]{16,}/g,
  },
  { type: 'stripe_key', label: 'Stripe key', regex: key('(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}') },
  { type: 'stripe_webhook_secret', label: 'Stripe webhook secret', regex: key('whsec_[A-Za-z0-9+/]{24,}') },
  { type: 'npm_token', label: 'npm token', regex: key('npm_[A-Za-z0-9]{30,}') },
  {
    type: 'tailscale_key',
    label: 'Tailscale key',
    regex: key('tskey-[a-z]+-[A-Za-z0-9-]{10,}'),
    looksReal: hasRandomPart(8),
  },
  { type: 'hugging_face_token', label: 'Hugging Face token', regex: key('hf_[A-Za-z0-9]{30,}') },
  { type: 'groq_key', label: 'Groq key', regex: key('gsk_[A-Za-z0-9]{40,}') },
  { type: 'pypi_token', label: 'PyPI token', regex: key('pypi-[A-Za-z0-9_-]{50,}') },
  { type: 'docker_token', label: 'Docker token', regex: key('dckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}') },
  { type: 'sendgrid_key', label: 'SendGrid key', regex: key('SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}') },
  {
    // Only the password is taken out, so that the rest of the address stays readable.
    type: 'url_password',
    label: 'password in an address',
    regex: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/?#:@"'`<>]{0,100}:(?<secret>[^\s/?#:@"'`<>(){}[\]$%*]{6,200})@[A-Za-z0-9[]/gi,
    looksReal: (secret) => !SAMPLE_PASSWORD_RE.test(secret),
  },
  {
    // Code and documentation are full of `TOKEN = getToken()`, so only a random value counts.
    type: 'named_secret',
    label: 'password or token',
    regex:
      /(?:passw(?:or[dt]|d)|secret|token|(?:api|access|secret|private|auth)[_-]?key)["']?\s{0,3}[:=]\s{0,3}["']?(?<secret>[A-Za-z0-9][A-Za-z0-9+/_~=-]{19,2000})(?!\.\w|[A-Za-z0-9([])/gi,
    looksReal: (secret) => mixesLettersAndDigits(secret) && !PUBLIC_ADDRESS_RE.test(secret),
  },
  {
    type: 'bearer_token',
    label: 'sign-in token',
    regex: /\bBearer\s{1,3}(?<secret>[A-Za-z0-9][A-Za-z0-9._~+/=-]{19,2000})/gi,
    looksReal: mixesLettersAndDigits,
  },
] as const satisfies readonly SecretFormat[];

const PEM_BEGIN = '-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----';
const PEM_END = '-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----';
/** Lines of a key, with real line breaks or the `\n` of a JSON file. */
const KEY_LINES_RE = /[A-Za-z0-9+/=]{24,}(?:(?:\s|\\[nr])+[A-Za-z0-9+/]{24,}={0,2})*(?:(?:\s|\\[nr])+[A-Za-z0-9+/]{1,23}={1,2}(?![A-Za-z0-9]))?/g;
/** Header lines of an encrypted or a PGP key can stand before the key itself. */
const MAX_PEM_HEADER_CHARS = 400;

/**
 * Finds private keys in PEM form, also when the end was not copied. A header without a key, as in a
 * question about the format, does not count.
 */
export function findPemKeys(text: string): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  const begins = [...text.matchAll(new RegExp(PEM_BEGIN, 'g'))];
  const endRe = new RegExp(PEM_END, 'g');
  for (const [i, begin] of begins.entries()) {
    const start = begin.index;
    const bodyStart = start + begin[0].length;
    const until = text.slice(0, begins[i + 1]?.index);
    endRe.lastIndex = bodyStart;
    const close = endRe.exec(until);
    KEY_LINES_RE.lastIndex = bodyStart;
    const body = KEY_LINES_RE.exec(until);
    if (!body || body.index - bodyStart > MAX_PEM_HEADER_CHARS) continue;
    if (close && close.index < body.index) continue;
    found.push({ start, end: close ? close.index + close[0].length : body.index + body[0].length });
  }
  return found;
}
