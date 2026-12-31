import { createPublicKey, verify, createHash } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import type { AccessOverview, ProjectSummary } from '../../src/shared/access.js';
import type { AnswerResult, OwnerProof } from '../../src/shared/connections.js';
import type { ChangeProject, ChooseProject, MachineNews, ProjectHere, ProjectOffer } from '../../src/shared/machines.js';
import type { ProviderId, RunRecord } from '../../src/shared/types.js';
import { addVirtualKey, FakeConnections, type VirtualKey } from './connection-fakes.js';
import { FakeMachines } from './fakes-machines.js';
import { fakeRun, openFake, THREAD_ID, type FakeConversation } from './fakes.js';
import { allowed } from './workspaces.js';

/*
 * A project in a made-up workspace. No folder is read and nothing is copied: a test says how things stand, and `tell` brings it to
 * the page like the server does. A folder goes in only with a proof that this device has really signed for it.
 */

const MB = 1_000_000;
const LOCALHOST = `http://localhost:${process.env.AI_COLLAB_E2E_PORT ?? '18787'}`;
/** Only at this address can a page say yes. */
export const AT_LOCALHOST = { baseURL: LOCALHOST };

export const SHOP: ProjectSummary = { id: 'shop-id', name: 'shop', available: true, changes: true };

export const someOffer = (overrides: Partial<ProjectOffer> = {}): ProjectOffer => ({
  project: SHOP.id, name: SHOP.name, files: 412, bytes: 8.3 * MB, media: { files: 38, bytes: 12 * MB },
  leftOut: {
    files: [
      { path: '.env', why: 'secret_name' }, { path: 'deploy/id_rsa', why: 'secret_name' }, { path: 'src/pay.ts', why: 'secret_text' },
      { path: 'node_modules', why: 'tool_folder' }, { path: 'current', why: 'link' }, { path: 'docs/latest', why: 'link' },
    ],
    counts: { secret_name: 2, secret_text: 1, tool_folder: 1, link: 2 },
  },
  dotted: { files: 3, some: ['.github/workflows/test.yml', '.gitignore', '.vscode/settings.json'] },
  without: [], challenges: { text: 'dGV4dHMgb25seQ', media: 'd2l0aCBwaWN0dXJlcw' }, ...overrides,
});

export const projectHere = (overrides: Partial<ProjectHere> = {}): ProjectHere => ({
  project: SHOP.id, name: SHOP.name, state: 'in', suggests: true, inside: 'shop', putIn: { at: Date.now() - 20 * 60_000, files: 412 }, isUnseen: false,
  keptBytes: 9 * MB, ...overrides,
});

/** What a question was allowed that was asked with the project. */
export const withShop = (suggests = true): Partial<RunRecord> => ({
  configSnapshot: allowed({ machine: { knowsYou: false, project: { id: SHOP.id, name: SHOP.name, suggests } } }),
});

export class FakeProject extends FakeMachines {
  project: ProjectHere | null = null;
  hasMoments = false;
  folders: ProjectSummary[] = [SHOP, { id: 'blog-id', name: 'blog', available: true, changes: false }, { id: 'old-id', name: 'old site', available: false, changes: false }];
  /** Those who may not read files, and those who may not suggest changes. */
  noFiles: ProviderId[] = ['antigravity'];
  noChanges: ProviderId[] = ['antigravity'];
  offer = someOffer();
  /** Answers the next yes with this, instead of looking at it. */
  nextResult: AnswerResult | null = null;
  /** What the next look in the workspace finds. Null: nothing new. */
  finds: Partial<ProjectHere> | null = null;
  readonly connections: FakeConnections;
  /** The half of the key that the server knows. */
  private spki: string | null = null;

  constructor(conversation: FakeConversation, connections = new FakeConnections({})) {
    super(conversation);
    this.connections = connections;
    connections.agents = { claude: 'yes', codex: 'yes', grok: 'yes', antigravity: 'yes' };
  }

  override newsOf(threadId: string): MachineNews {
    const isHere = threadId === THREAD_ID;
    return { ...super.newsOf(threadId), ...(isHere && this.project ? { project: this.project } : {}), ...(isHere && this.hasMoments ? { hasMoments: true as const } : {}) };
  }

  /** How it stands with the project from now on, as the server would say it. */
  async stands(page: Page, change: Partial<ProjectHere> | null): Promise<void> {
    this.project = change && projectHere({ ...this.project, ...change });
    await this.tell(page);
  }

  get access(): AccessOverview {
    const all = { web: true, files: true, changes: true };
    return {
      agents: (['claude', 'antigravity', 'grok', 'codex'] as const).map((provider) => ({
        provider, limit: { web: true, files: !this.noFiles.includes(provider), changes: !this.noChanges.includes(provider) }, supported: all,
      })),
      projects: this.folders,
    };
  }

  /** This device was set up for a yes. The page has to be open at `AT_LOCALHOST` already. */
  async letDeviceSayYes(page: Page): Promise<VirtualKey> {
    const key = await addVirtualKey(page);
    const made = await page.evaluate(async () => {
      const inWords = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      const created = (await navigator.credentials.create({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: 'Test' }, user: { id: new Uint8Array([1]), name: 'Test', displayName: 'Test' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
        },
      })) as PublicKeyCredential;
      return { credentialId: inWords(created.rawId), spki: inWords((created.response as AuthenticatorAttestationResponse).getPublicKey()!) };
    });
    this.spki = made.spki;
    this.connections.yesKey = { credentialId: made.credentialId };
    return key;
  }

  override async serve(page: Page): Promise<void> {
    await this.connections.serve(page);
    await super.serve(page);
    // The device is set up on the page itself.
    await page.route('**/api/yes-key', (route) => {
      this.spki = (route.request().postDataJSON() as { spki: string }).spki;
      return route.fallback();
    });
    await page.route('**/api/access', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: this.access }) : route.fallback()));
    await page.route(/\/api\/(new-thread|threads\/[^/]+)\/project(\/(look|find))?(\?|$)/, (route) => this.ofProject(page, route));
    await page.route(/\/api\/runs\/[^/]+\/again$/, (route) => {
      this.sent.push({ what: `POST ${new URL(route.request().url()).pathname}`, body: route.request().postDataJSON() });
      return route.fulfill({ status: 202, json: { run: fakeRun({ id: 'again', mode: 'parallel', status: 'running', ...withShop() }) } });
    });
  }

  private async ofProject(page: Page, route: Route): Promise<void> {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (request.method() === 'GET') {
      const folder = this.folders.find(({ id }) => id === searchParams.get('project'))!;
      const challenges = this.spki && !this.offer.no ? this.offer.challenges : null;
      return route.fulfill({ json: { ...this.offer, project: folder.id, name: folder.name, challenges } });
    }
    const body: unknown = request.postDataJSON();
    this.sent.push({ what: `${request.method()} ${pathname}`, body });
    if (pathname.endsWith('/find')) {
      const { finds } = this;
      this.finds = null;
      if (this.project) await this.stands(page, { isUnseen: false, look: undefined, ...finds });
      return route.fulfill({ json: { isNew: finds !== null } });
    }
    if (request.method() === 'POST') {
      const { proof, ...choice } = body as ChooseProject;
      const result = this.nextResult ?? this.prove(proof, choice.media);
      this.nextResult = null;
      if (result === 'taken' && pathname.includes(THREAD_ID)) await this.choose(page, choice);
      return route.fulfill({ status: result === 'taken' ? 200 : 403, json: { result } });
    }
    if (request.method() === 'PATCH') await this.stands(page, this.changed(body as ChangeProject));
    else await this.stands(page, this.project?.putIn ? { state: 'out', putIn: undefined, look: undefined, onMac: undefined } : null);
    return route.fulfill({ json: { ok: true } });
  }

  private choose(page: Page, { project, suggests }: Omit<ChooseProject, 'proof'>): Promise<void> {
    const { name } = this.folders.find(({ id }) => id === project)!;
    this.project = null;
    return this.stands(page, { project, name, suggests, state: 'wanted', putIn: undefined, inside: undefined });
  }

  private changed({ suggests, bring, over, putAgain }: ChangeProject): Partial<ProjectHere> {
    const wish = { bring: bring ?? this.project?.wish?.bring ?? false, over: over ?? this.project?.wish?.over ?? [] };
    return { ...(suggests === undefined ? {} : { suggests }), wish, ...(putAgain ? { state: 'wanted', look: undefined } : {}) };
  }

  /** As the server does it: signed by this very device, and exactly what was offered. */
  private prove(proof: OwnerProof | undefined, media: boolean): AnswerResult {
    if (!this.spki) return 'no_key';
    if (!proof) return 'proof_wrong';
    const [client, about, signature] = [proof.clientData, proof.authData, proof.signature].map((text) => Buffer.from(text, 'base64url')) as [Buffer, Buffer, Buffer];
    const key = createPublicKey({ key: Buffer.from(this.spki, 'base64url'), format: 'der', type: 'spki' });
    const isSigned = verify('sha256', Buffer.concat([about, createHash('sha256').update(client).digest()]), key, signature);
    const { challenge } = JSON.parse(client.toString('utf8')) as { challenge: string };
    return isSigned && challenge === this.offer.challenges![media ? 'media' : 'text'] ? 'taken' : 'proof_wrong';
  }
}

/** Opens the conversation with everything that belongs to it. */
export async function openWith(page: Page, all: FakeProject, conversation: FakeConversation): Promise<void> {
  await all.serve(page);
  await openFake(page, conversation);
}
