import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { KNOWN_SERVICES, type KnownService } from '../../shared/known-services.js';
import { APP_NAME, GREETING, isObject } from './json-rpc.js';
import { keysOf } from './keys.js';
import { checkAddress, readText, refuse, safeFetch } from './safe-fetch.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type JsonObject } from './types.js';

const NO_PLACE = 'This service does not say where to sign in.';
const ONLY_KNOWN_APPS = 'This service lets in only apps that it knows. This app is not one of them.';
/** There is no way to sign in here, but nothing is wrong either: a key may still do. */
export const wantsKeyInstead = (error: unknown): boolean =>
  error instanceof ServiceError && [NO_PLACE, ONLY_KNOWN_APPS].includes(error.message);

/** One request on the way to a sign-in. Shorter than the time after which a lock on the keys is void. */
const STEP_MS = 15_000;
const MAX_ANSWER_BYTES = 200_000;
/** How long the owner may take on the page of the service. */
const SIGN_IN_MS = 15 * 60_000;
const MAX_BEGUN = 20;
/** A key is renewed this long before its end, so that it does not end on the way. */
const RENEW_BEFORE_MS = 60_000;
/** With these reasons a key may come later. Services have many words for every other one. */
const ONLY_NOT_NOW = new Set(['temporarily_unavailable', 'server_error', 'slow_down']);

/** The addresses at which one service signs people in, checked. */
interface SignInPlace {
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  registerUrl: string | null;
  /** The service promises to name itself when the owner comes back. */
  namesItself: boolean;
  takesSecretInForm: boolean;
  resource: string;
  scope: string;
}

interface Client {
  id: string;
  secret?: string;
  /** The secret goes into a header and not into the form. */
  basic?: true;
}

interface Begun {
  connection: ConnectionRecord;
  place: SignInPlace;
  client: Client;
  verifier: string;
  back: string;
  until: number;
}

export interface SignIns {
  /**
   * `url` is where the browser goes, `state` comes back with it. For the sentence before the owner leaves:
   * `signInAt` is the host of the page that asks for the sign-in, `keyGoesTo` the host that gets the key at every call.
   */
  beginSignIn(connection: ConnectionRecord, back: string): Promise<{ url: string; state: string; signInAt: string; keyGoesTo: string }>;
  /**
   * Takes what the browser brought back, once, and stores the keys. Resolves to the id of the connection. The owner may
   * have removed it meanwhile: when `isThere` says so, nothing is stored.
   */
  finishSignIn(params: URLSearchParams, isThere: (connectionId: string) => boolean): Promise<string>;
  /** The key for the next request, renewed when it is about to end or when `refused` is the one that no longer works. */
  currentKey(connection: ConnectionRecord, refused?: string): Promise<string | null>;
}

/** Where a connection over the web goes, and whether that is in the home of the owner. */
export function webAddress(connection: ConnectionRecord, keys: ConnectionKeys): { url: string; home?: string } {
  if (!('url' in connection.target)) throw new ServiceError('refused', 'This connection has no address.');
  const { url, atHome, restInKeys } = connection.target;
  // As after a backup was restored. Nothing goes to an address of which a part is missing.
  if (restInKeys && !keys.url) throw new ServiceError('sign_in', 'The key of this connection is not on this Mac any more.');
  return { url: keys.url ?? url, ...(atHome ? { home: new URL(url).origin } : {}) };
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
const random = (): string => randomBytes(32).toString('base64url');
const withoutSlash = (address: string): string => address.replace(/\/$/, '');
const pathOf = (url: URL): string => withoutSlash(url.pathname);

/** Below these, every name can belong to somebody else. */
const RENTED_ENDINGS = new Set([
  'workers.dev', 'pages.dev', 'vercel.app', 'netlify.app', 'github.io', 'gitlab.io', 'herokuapp.com', 'fly.dev', 'onrender.com',
  'railway.app', 'replit.app', 'deno.dev', 'web.app', 'firebaseapp.com', 'run.app', 'appspot.com', 'cloudfront.net', 'amazonaws.com',
  'amazoncognito.com', 'azurewebsites.net', 'azurefd.net', 'windows.net', 'supabase.co', 'ngrok.io', 'ngrok.app', 'ngrok.dev',
  'ngrok-free.app', 'trycloudflare.com', 'auth0.com', 'okta.com', 'authkit.app', 'stytch.com', 'accounts.dev', 'gradio.live', 'hf.space',
  'on.aws', 'awsapprunner.com', 'elasticbeanstalk.com', 'azurecontainerapps.io', 'azure-api.net', 'cloudfunctions.net', 'hosted.app',
  'cloudflareaccess.com', 'modal.run', 'koyeb.app', 'lovable.app', 'val.run', 'glitch.me', 'zeabur.app', 'northflank.app', 'kinde.com',
]);
/** In front of the sign of a country these are no names of their own, as in `co.uk`. */
const COUNTRY_ENDINGS = new Set(['co', 'com', 'org', 'net', 'edu', 'gov', 'ac', 'or', 'ne', 'go', 'gob', 'gouv', 'ltd', 'plc', 'web', 'nom', 'id', 'sch']);

/** True for `auth.example.com` and `api.example.com`, false where only the open end of the name is the same. */
export function isSameSite(a: string, b: string): boolean {
  if (a === b) return true;
  if ([a, b].some((name) => net.isIP(name.replace(/^\[|\]$/g, '')) || name.split('.').includes(''))) return false;
  const [left, right] = [a.split('.').reverse(), b.split('.').reverse()];
  const [land = '', second = ''] = left;
  if (RENTED_ENDINGS.has(`${second}.${land}`)) return false;
  const needed = land.length === 2 && COUNTRY_ENDINGS.has(second) ? 3 : 2;
  return left.slice(0, needed).length === needed && left.slice(0, needed).every((part, i) => part === right[i]);
}

const belongsTo = (host: string, service: KnownService): boolean =>
  [new URL(service.url).hostname, ...service.hosts].some((own) => host === own || host.endsWith(`.${own}`));

async function askJson(
  address: string,
  o: { home?: string; form?: URLSearchParams; json?: JsonObject; headers?: Record<string, string> } = {},
): Promise<{ ok: boolean; status: number; body: JsonObject }> {
  const sends = o.form ? 'application/x-www-form-urlencoded' : o.json ? 'application/json' : null;
  const response = await safeFetch(address, {
    method: sends ? 'POST' : 'GET',
    home: o.home,
    signal: AbortSignal.timeout(STEP_MS),
    headers: { accept: 'application/json', ...(sends ? { 'content-type': sends } : {}), ...o.headers },
    ...(sends ? { body: o.form?.toString() ?? JSON.stringify(o.json) } : {}),
  });
  const text = await readText(response, MAX_ANSWER_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // A page for people, or nothing at all.
  }
  return { ok: response.status >= 200 && response.status < 300, status: response.status, body: isObject(body) ? body : {} };
}

/** Looks at an address that the app only guessed. A page for people, or a way to elsewhere, says as much as nothing. */
async function askGuess(address: string, home?: string): Promise<JsonObject> {
  try {
    const { ok, body } = await askJson(address, { home });
    return ok ? body : {};
  } catch (error) {
    if (error instanceof ServiceError && error.kind !== 'away') return {};
    throw error;
  }
}

/** `Bearer resource_metadata="…", scope="read write"`, as a service answers whoever has no key. */
export function readChallenge(header: string | undefined): Record<string, string> {
  const parts = (header ?? '').matchAll(/([a-z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/gi);
  return Object.fromEntries([...parts].map(([, name, quoted, plain]) => [name!.toLowerCase(), quoted?.replace(/\\(.)/g, '$1') ?? plain ?? '']));
}

/** Asks the service without a key, because its refusal says where to sign in. */
async function challengeOf(url: string, home?: string): Promise<Record<string, string>> {
  const response = await safeFetch(url, {
    method: 'POST',
    home,
    signal: AbortSignal.timeout(STEP_MS),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: GREETING }),
  });
  response.body.destroy();
  return response.status === 401 ? readChallenge(response.headers['www-authenticate']) : {};
}

/** What the service says about itself: who signs people in for it, and by which name it wants its keys. */
async function aboutService(url: URL, challenge: Record<string, string>, home?: string): Promise<JsonObject | null> {
  const wellKnown = `${url.origin}/.well-known/oauth-protected-resource`;
  const told = challenge.resource_metadata;
  for (const place of new Set([told, `${wellKnown}${pathOf(url)}`, wellKnown])) {
    if (!place) continue;
    const body = place === told ? (await askJson(place, { home })).body : await askGuess(place, home);
    if (textsOf(body.authorization_servers).length === 0) continue;
    const resource = textOf(body.resource);
    if (!resource) return body;
    const named = URL.canParse(resource) ? new URL(resource) : null;
    const isOurs = named?.origin === url.origin && `${pathOf(url)}/`.startsWith(`${pathOf(named)}/`);
    return isOurs ? body : refuse('The service names another address than the one that you entered.');
  }
  return null;
}

async function aboutIssuer(issuer: string, home?: string): Promise<JsonObject> {
  const { origin } = checkAddress(issuer, home);
  const path = pathOf(new URL(issuer));
  const places = [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ];
  for (const place of places) {
    const body = await askGuess(place, home);
    if (!textOf(body.authorization_endpoint)) continue;
    // Some services write the same address once with a slash at its end and once without.
    if (withoutSlash(textOf(body.issuer)) !== withoutSlash(issuer)) refuse('The sign-in of this service names somebody else.');
    return body;
  }
  return refuse(NO_PLACE);
}

/** A key must only go to the service that gave it, so everything about a sign-in has to lie in one hand. */
function checkIssuer(issuer: URL, connection: ConnectionRecord, address: URL): void {
  const known = KNOWN_SERVICES.find((s) => s.key === connection.service);
  if (known) {
    const right = known.issuer ? withoutSlash(known.issuer) === withoutSlash(issuer.href) : belongsTo(issuer.hostname, known);
    if (!right) refuse(`${known.name} sends you to a sign-in that is not its own. The app stopped here.`);
    return;
  }
  const other = KNOWN_SERVICES.find((s) => belongsTo(issuer.hostname, s) || (s.issuer && new URL(s.issuer).hostname === issuer.hostname));
  if (other && !belongsTo(address.hostname, other)) {
    refuse(`This address sends you to the sign-in of ${other.name}, but it is not ${other.name}. The app stopped here.`);
  }
}

async function findSignIn(connection: ConnectionRecord, address: { url: string; home?: string }): Promise<SignInPlace> {
  const url = checkAddress(address.url, address.home);
  const known = KNOWN_SERVICES.find((s) => s.key === connection.service);
  const challenge = await challengeOf(url.href, address.home);
  const service = await aboutService(url, challenge, address.home);
  // Services from before 2025-06 sign people in themselves and do not say so.
  const named = service ? textsOf(service.authorization_servers) : [url.origin];
  const wanted = named.find((issuer) => known?.issuer && withoutSlash(issuer) === withoutSlash(known.issuer)) ?? named[0]!;
  checkIssuer(checkAddress(wanted, address.home), connection, url);

  const about = await aboutIssuer(wanted, address.home);
  const issuerHost = new URL(wanted).hostname;
  const step = (name: string): string => {
    const step = textOf(about[name]);
    if (!step) return '';
    const { hostname, href } = checkAddress(step, address.home);
    const together = isSameSite(hostname, issuerHost) || known?.alsoSignsInAt?.includes(hostname);
    return together ? href : refuse(`This service signs people in at ${issuerHost} and at ${hostname}. That can be a trick, so the app stopped here.`);
  };
  const [authorizeUrl, tokenUrl, registerUrl] = [step('authorization_endpoint'), step('token_endpoint'), step('registration_endpoint')];
  if (!tokenUrl) refuse(NO_PLACE);
  if (!textsOf(about.code_challenge_methods_supported).includes('S256')) {
    refuse('The sign-in of this service is not safe enough. The app stopped here.');
  }
  const scope = challenge.scope ?? textsOf(service?.scopes_supported).join(' ');
  const staysSignedIn = textsOf(about.scopes_supported).includes('offline_access') && !scope.split(' ').includes('offline_access');
  return {
    issuer: textOf(about.issuer),
    authorizeUrl,
    tokenUrl,
    registerUrl: registerUrl || null,
    namesItself: about.authorization_response_iss_parameter_supported === true,
    takesSecretInForm: textsOf(about.token_endpoint_auth_methods_supported).includes('client_secret_post'),
    resource: textOf(service?.resource) || withoutSlash(url.href),
    scope: [scope, staysSignedIn ? 'offline_access' : ''].filter(Boolean).join(' '),
  };
}

/** Tells the service which app this is. Each sign-in does so anew, because services forget apps. */
async function introduce(place: SignInPlace, back: string, clientId: string | undefined, home?: string): Promise<Client> {
  if (clientId) return { id: clientId };
  if (!place.registerUrl) return refuse(ONLY_KNOWN_APPS);
  const { ok, body } = await askJson(place.registerUrl, {
    home,
    json: {
      client_name: APP_NAME,
      redirect_uris: [back],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    },
  });
  const [id, secret, method] = [textOf(body.client_id), textOf(body.client_secret), textOf(body.token_endpoint_auth_method)];
  if (!ok || !id) return refuse('This service did not let the app in.');
  if (!secret || method === 'none') return { id };
  const basic = method ? method === 'client_secret_basic' : !place.takesSecretInForm;
  return { id, secret, ...(basic ? { basic } : {}) };
}

type StoredSignIn = NonNullable<ConnectionKeys['signIn']>;
type KeyPlace = { tokenUrl: string; resource: string; home?: string };

class KeyRefused extends Error {
  constructor(private readonly reason: string, private readonly status: number) {
    super('The service gave no key.');
  }

  /** True when asking again later is of no use: the service said why not, does not know the app, or is not there any more. */
  get isForGood(): boolean {
    if (this.status >= 500 || [408, 425, 429].includes(this.status)) return false;
    return this.reason ? !ONLY_NOT_NOW.has(this.reason) : [400, 401, 404, 410].includes(this.status);
  }
}

/** Fetches a key, for a sign-in that was just made or for one that goes on. */
async function fetchKey(place: KeyPlace, client: Client, form: Record<string, string>): Promise<Pick<StoredSignIn, 'accessToken' | 'refreshToken' | 'endsAt'>> {
  const body = new URLSearchParams({ ...form, resource: place.resource });
  const headers: Record<string, string> = {};
  if (client.basic && client.secret) {
    const pair = `${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
  } else {
    body.set('client_id', client.id);
    if (client.secret) body.set('client_secret', client.secret);
  }
  const answer = await askJson(place.tokenUrl, { home: place.home, form: body, headers });
  const accessToken = textOf(answer.body.access_token);
  const type = textOf(answer.body.token_type) || 'bearer';
  if (!answer.ok || !accessToken) throw new KeyRefused(textOf(answer.body.error), answer.status);
  if (type.toLowerCase() !== 'bearer') refuse('The service gave a kind of key that this app cannot use.');
  const seconds = Number(answer.body.expires_in);
  return {
    accessToken,
    ...(textOf(answer.body.refresh_token) ? { refreshToken: textOf(answer.body.refresh_token) } : {}),
    ...(seconds > 0 ? { endsAt: Date.now() + seconds * 1_000 } : {}),
  };
}

/** Signing in to services. The keys go into the files of `keysOf` and nowhere else. */
export function signInsOf(config: { dataDir: string }): SignIns {
  const keys = keysOf(config.dataDir);
  const begun = new Map<string, Begun>();

  const forgetOld = (): void => {
    for (const [state, entry] of begun) {
      if (entry.until <= Date.now() || begun.size > MAX_BEGUN) begun.delete(state);
    }
  };

  /** Only one process renews, and whoever waited for it takes what it brought. */
  const renew = (connection: ConnectionRecord, old: StoredSignIn): Promise<string> =>
    keys.alone(connection.id, async () => {
      const stored = keys.read(connection.id);
      const { signIn } = stored;
      if (signIn && signIn.accessToken !== old.accessToken) return signIn.accessToken;
      if (!signIn?.refreshToken || !signIn.tokenUrl || !signIn.resource) throw needsSignIn();
      const { home } = webAddress(connection, stored);
      const client: Client = { id: signIn.clientId, secret: signIn.clientSecret, ...(signIn.secretInHeader ? { basic: true } : {}) };
      const place = { tokenUrl: signIn.tokenUrl, resource: signIn.resource, home };
      const fresh = await fetchKey(place, client, { grant_type: 'refresh_token', refresh_token: signIn.refreshToken });
      const { endsAt: _over, ...kept } = signIn;
      // Read once more: the page on the Mac may have stored something else beside it.
      const now = keys.read(connection.id);
      if (!keys.write(connection.id, { ...now, signIn: { ...kept, ...fresh } }, signIn.refreshToken)) throw needsSignIn();
      return fresh.accessToken;
    });

  return {
    async beginSignIn(connection, back) {
      const address = webAddress(connection, keys.read(connection.id));
      const place = await findSignIn(connection, address);
      const clientId = 'clientId' in connection.target ? connection.target.clientId : undefined;
      const client = await introduce(place, back, clientId, address.home);
      const [verifier, state] = [random(), random()];
      const url = new URL(place.authorizeUrl);
      const asks = {
        response_type: 'code',
        client_id: client.id,
        redirect_uri: back,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
        resource: place.resource,
        ...(place.scope ? { scope: place.scope } : {}),
      };
      for (const [name, value] of Object.entries(asks)) url.searchParams.set(name, value);
      forgetOld();
      begun.set(state, { connection, place, client, verifier, back, until: Date.now() + SIGN_IN_MS });
      return { url: url.href, state, signInAt: url.hostname, keyGoesTo: new URL(address.url).hostname };
    },

    async finishSignIn(params, isThere) {
      const state = params.get('state') ?? '';
      const entry = begun.get(state);
      begun.delete(state);
      if (!entry || entry.until <= Date.now()) return refuse('This sign-in is over, or it was not begun here. Please begin again.');
      const { connection, place, client } = entry;
      const checkIsThere = (): void => void (isThere(connection.id) || refuse('This connection was removed.'));
      const named = params.get('iss');
      // Before anything else that came back is read, also the reason for a refusal.
      if (named === null ? place.namesItself : named !== place.issuer) refuse('The answer came from somebody else than the service. The app stopped here.');
      const error = params.get('error');
      if (error) refuse(error === 'access_denied' ? 'You did not let the app in.' : 'The service did not finish the sign-in.');
      const code = params.get('code');
      if (!code) return refuse('The service did not finish the sign-in.');
      checkIsThere();

      const stored = keys.read(connection.id);
      const { home } = webAddress(connection, stored);
      const form = { grant_type: 'authorization_code', code, redirect_uri: entry.back, code_verifier: entry.verifier };
      const key = await fetchKey({ ...place, home }, client, form).catch((failed: unknown) =>
        failed instanceof KeyRefused ? refuse('The service did not finish the sign-in.') : Promise.reject(failed as Error),
      );
      const signIn: StoredSignIn = {
        issuer: place.issuer,
        clientId: client.id,
        ...(client.secret ? { clientSecret: client.secret } : {}),
        ...(client.basic ? { secretInHeader: true } : {}),
        tokenUrl: place.tokenUrl,
        resource: place.resource,
        ...key,
      };
      // Whoever removes a connection holds the same lock, so it cannot go between this look and the writing.
      await keys.alone(connection.id, async () => {
        checkIsThere();
        keys.write(connection.id, { ...keys.read(connection.id), signIn });
      });
      return connection.id;
    },

    async currentKey(connection, refused) {
      const { signIn } = keys.read(connection.id);
      if (!signIn) return null;
      const works = (margin: number): boolean =>
        signIn.accessToken !== refused && (signIn.endsAt === undefined || signIn.endsAt - Date.now() > margin);
      const canRenew = Boolean(signIn.refreshToken && signIn.tokenUrl && signIn.resource);
      if (works(canRenew ? RENEW_BEFORE_MS : 0)) return signIn.accessToken;
      if (!canRenew) throw needsSignIn();
      try {
        return await renew(connection, signIn);
      } catch (error) {
        const isOver = error instanceof ServiceError ? error.kind === 'sign_in' : error instanceof KeyRefused && error.isForGood;
        if (isOver) throw needsSignIn();
        if (works(0)) return signIn.accessToken;
        // Whatever it was, the request that needed the key was not sent.
        throw new ServiceError('away', 'The service did not renew its key just now.');
      }
    },
  };
}

const needsSignIn = (): ServiceError => new ServiceError('sign_in', 'The service wants you to sign in again.');
