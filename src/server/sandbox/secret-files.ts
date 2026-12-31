import fs from 'node:fs';
import path from 'node:path';

/**
 * Files in a project folder that no agent may read, even when it may read the rest of the folder.
 * `*` stands for any characters except `/`. `cli-chat.sb` repeats the list for the macOS sandbox,
 * and a test keeps the two in step.
 */
export const SECRET_FILE_NAMES = [
  '.env',
  '.env.*',
  '.env-*',
  '.env_*',
  '.env~',
  '*.env',
  '.envrc',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.p8',
  '*.ppk',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  'id_rsa*',
  'id_dsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  '.git-credentials',
  '.credentials',
  '.credentials.*',
  'credentials',
  'credentials.json',
  'credentials.yml',
  'credentials.yaml',
  'credentials.toml',
  'secrets.json',
  'secrets.yml',
  'secrets.yaml',
  'secrets.toml',
  '*.tfstate',
  '*.tfstate.*',
  '.my.cnf',
  '.s3cfg',
  '.boto',
  '.dockercfg',
  '.vault-token',
  '.vault_pass',
  '*.tfvars',
  '*.tfvars.json',
  'kubeconfig',
  'client_secret*.json',
  'service-account*.json',
  'service_account*.json',
  'serviceaccount*.json',
  // The usual spelling once more, because the macOS sandbox may tell small letters from capital ones.
  'serviceAccount*.json',
  '*firebase-adminsdk*.json',
  '*credentials.json',
  '*credentials.json.bak',
  '*credentials.json.old',
  'aws_credentials',
  'gcp_credentials',
  'google_credentials',
  'credentials.csv',
  'credentials.txt',
  'password.txt',
  'passwords.txt',
  'passwords.csv',
  'passwords.json',
  'wp-config.php',
  '.bash_history',
  '.zsh_history',
  '.python_history',
  '.psql_history',
  '.mysql_history',
  // Editors keep the login of a server in these.
  '.ftpconfig',
  '.ftppass',
  'sftp.json',
  'sftp-config.json',
  '.remote-sync.json',
  '.git/config',
] as const;

/** Folders in a project that are closed with everything in them. */
export const SECRET_FOLDER_NAMES = ['.ssh', '.aws', '.gnupg', '.docker', '.kube'] as const;

const asPattern = (name: string): string =>
  name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');

/** One regular expression per name, in the subset that JavaScript and the macOS sandbox share. */
export const SECRET_PATH_PATTERNS: readonly string[] = [
  ...SECRET_FILE_NAMES.map((name) => `/${asPattern(name)}$`),
  ...SECRET_FOLDER_NAMES.map((name) => `/${asPattern(name)}(/|$)`),
];

const inAnyCase = (pattern: string): string => pattern.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

/** The same for a sandbox that tells `Passwords.csv` from `passwords.csv`. `connection.sb` repeats these. */
export const SECRET_PATH_PATTERNS_ANY_CASE: readonly string[] = SECRET_PATH_PATTERNS.map(inAnyCase);

/** The list as globs that match at any depth, for the CLIs' own deny rules. */
export const SECRET_GLOBS: readonly string[] = [
  ...SECRET_FILE_NAMES.map((name) => `**/${name}`),
  ...SECRET_FOLDER_NAMES.map((name) => `**/${name}/**`),
];

/** The same globs for a CLI that tells `.env` from `.ENV`: `.[eE][nN][vV]`. */
export const SECRET_GLOBS_ANY_CASE: readonly string[] = SECRET_GLOBS.map(inAnyCase);

// Mac file systems usually ignore case, so `.ENV` opens `.env`.
const SECRET_PATH_RE = new RegExp(SECRET_PATH_PATTERNS.join('|'), 'i');

export function isSecretPath(relativePath: string): boolean {
  return SECRET_PATH_RE.test(`/${relativePath.split(path.sep).join('/')}`);
}

/**
 * Where `target` really is inside `folder`, as a relative path ('' for the folder itself), or null
 * when it leads outside, does not exist, or is one of the files above. Links are followed first.
 */
export function readablePathInside(folder: string, target: string): string | null {
  if (!path.isAbsolute(target)) return null;
  let root: string;
  let real: string;
  try {
    root = fs.realpathSync.native(folder);
    real = fs.realpathSync.native(target);
  } catch {
    return null;
  }
  const inside = path.relative(root, real);
  if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return null;
  // A link with an ordinary name can point at a secret file, and the other way round.
  return isSecretPath(inside) || isSecretPath(path.relative(folder, path.resolve(target))) ? null : inside;
}
