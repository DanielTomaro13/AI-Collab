import type { CDPSession, Page, Route } from '@playwright/test';
import type {
  AnswerBody,
  AnswerResult,
  ConnectionsOverview,
  ConnectionView,
  LowerBody,
  OwnerProof,
  ToolCallDetail,
  ToolCallView,
  ToolView,
} from '../../src/shared/connections.js';
import type { MessageRecord } from '../../src/shared/types.js';
import { newDevice, type Device } from '../yes-device.js';
import { RUN_ID, THREAD_ID, emit, fakeMessage, fakeRun, fakeThread, type FakeConversation } from './fakes.js';

const PLAN_TEXT = `# Plan for the heating

${Array.from({ length: 24 }, (_, i) => `${i + 1}. Ask for an offer from company number ${i + 1} and compare it with the others.`).join('\n')}

Last line: everything has to be decided by the end of March.`;

export const tool = (name: string, title: string, rest: Partial<ToolView> = {}): ToolView => ({
  name,
  title,
  description: `${title} in your workspace.`,
  looks: true,
  rule: 'free',
  ...rest,
});

export function fakeConnection(overrides: Partial<ConnectionView> = {}): ConnectionView {
  return {
    id: 'c-notion',
    name: 'Notion',
    service: 'notion',
    kind: 'web',
    isOn: true,
    problem: null,
    agents: ['claude', 'codex'],
    tools: [
      tool('search', 'Search'),
      tool('read_page', 'Read page'),
      tool('create_page', 'Create page', { looks: false, rule: 'ask' }),
      tool('send_comment', 'Send comment', { looks: false, rule: 'ask' }),
      tool('delete_page', 'Delete page', { looks: false, rule: 'off' }),
      tool('move_page', 'Move page', { looks: false, rule: 'off', news: 'new' }),
    ],
    ...overrides,
  };
}

let count = 0;

/** A step that waits for the owner, unless it is said otherwise. */
export function fakeCall(overrides: Partial<ToolCallView> = {}): ToolCallView {
  count += 1;
  const args = overrides.question?.args ?? [
    ['Title', 'Plan for the heating'],
    ['Where', 'Projects 2027'],
    ['Content', PLAN_TEXT],
  ];
  const state = overrides.state ?? 'waiting';
  const id = overrides.id ?? `call-${count}`;
  return {
    id,
    runId: RUN_ID,
    messageId: 'm-claude',
    agent: 'claude',
    connection: 'Notion',
    tool: 'create_page',
    title: 'Create page',
    looks: false,
    short: 'Plan for the heating',
    state,
    askedAt: Date.now() - 20_000,
    ...(state === 'waiting'
      ? {
          because: 'rule' as const,
          untilAt: Date.now() + 9 * 60_000,
          question: {
            args: args as [string, string][],
            webInTurn: 0,
            digest: `digest-${id}`,
            challenges: { once: 'b25jZQ', always: 'YWx3YXlz' },
          },
        }
      : { decidedBy: 'owner' as const, decidedAt: Date.now() - 15_000, endedAt: Date.now() - 14_000 }),
    ...overrides,
  };
}

/** The part of the server that knows the connections. It remembers what the owner did. */
export class FakeConnections {
  connections: ConnectionView[];
  calls: ToolCallView[];
  yesKey: ConnectionsOverview['yesKey'];
  agents: ConnectionsOverview['agents'] = { claude: 'yes', codex: 'yes', grok: 'yes', antigravity: 'too_old' };
  /** On in the open conversation. */
  isOnHere: Set<string>;
  readonly answers: { id: string; body: AnswerBody }[] = [];
  readonly lowered: { id: string; body: LowerBody }[] = [];
  /** How often the page asked for each of these. */
  readonly asked = { overview: 0, calls: 0 };
  /** Answers the next yes with this. */
  nextResult: AnswerResult | null = null;
  result = 'Page created: “Plan for the heating”.';

  constructor({ connections = [], calls = [], yesKey = null }: Partial<Pick<FakeConnections, 'connections' | 'calls' | 'yesKey'>>) {
    this.connections = connections;
    this.isOnHere = new Set(connections.map(({ id }) => id));
    this.calls = calls;
    this.yesKey = yesKey;
  }

  change(id: string, patch: Partial<ToolCallView>): void {
    this.calls = this.calls.map((call) => {
      if (call.id !== id) return call;
      const { question, ...rest } = { ...call, ...patch };
      return rest.state === 'waiting' ? { ...rest, question } : rest;
    });
  }

  /** What the server says after each change. */
  async tell(page: Page): Promise<void> {
    await emit(page, 'tools.updated', { waiting: this.calls.filter(({ state }) => state === 'waiting').length });
  }

  async serve(page: Page): Promise<void> {
    await page.route(/\/api\/connections(\?.*)?$/, (route) => {
      this.asked.overview += 1;
      return route.fulfill({ json: this.overview(new URL(route.request().url()).searchParams.get('thread')) });
    });
    await page.route('**/api/connections/**', (route) => this.handleConnection(route));
    await page.route(`**/api/threads/${THREAD_ID}/tool-calls`, (route) => {
      this.asked.calls += 1;
      return route.fulfill({ json: { calls: this.calls } });
    });
    await page.route(`**/api/threads/${THREAD_ID}/connections/**`, (route) => {
      this.isOnHere.delete(route.request().url().split('/').at(-1)!);
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/tool-calls/**', (route) => this.handleCall(route));
    await page.route('**/api/yes-key', (route) => {
      this.yesKey = { credentialId: route.request().postDataJSON().credentialId };
      return route.fulfill({ json: { ok: true } });
    });
  }

  private overview(thread: string | null): ConnectionsOverview {
    const here = (one: ConnectionView) => ({ ...one, isOnHere: this.isOnHere.has(one.id), challenge: 'dXNl' });
    return {
      connections: thread ? this.connections.map(here) : this.connections,
      agents: this.agents,
      yesKey: this.yesKey,
      waiting: [],
    };
  }

  private async handleConnection(route: Route): Promise<void> {
    const body = route.request().postDataJSON();
    if (route.request().method() === 'POST') {
      this.isOnHere.add(body.connection);
      return route.fulfill({ json: { result: 'taken' } });
    }
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    this.lowered.push({ id, body });
    const change = body as LowerBody;
    this.connections = this.connections.map((one) =>
      one.id !== id
        ? one
        : {
            ...one,
            isOn: change.isOn ?? one.isOn,
            agents: one.agents.filter((agent) => !change.withoutAgents?.includes(agent)),
            tools: one.tools.map((t) => ({ ...t, rule: change.tools?.[t.name] ?? t.rule })),
          },
    );
    return route.fulfill({ json: { connection: this.connections.find((one) => one.id === id) } });
  }

  private async handleCall(route: Route): Promise<void> {
    const [id = '', what] = new URL(route.request().url()).pathname.split('/').slice(3);
    const call = this.calls.find((one) => one.id === id);
    if (!call) return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'It is gone.' } } });
    if (what !== 'answer') {
      const detail: ToolCallDetail = {
        ...call,
        args: [['Title', 'Plan for the heating'], ['Where', 'Projects 2027']],
        result: this.result,
        resultChars: this.result.length,
      };
      return route.fulfill({ json: { call: detail } });
    }
    const body = route.request().postDataJSON() as AnswerBody;
    this.answers.push({ id, body });
    const result = this.nextResult ?? (call.state === 'waiting' ? 'taken' : 'already');
    this.nextResult = null;
    if (result === 'taken') {
      const decided = { decidedBy: 'owner' as const, decidedOn: 'this phone', decidedAt: Date.now() };
      this.change(
        id,
        body.answer === 'no'
          ? { ...decided, state: 'refused', reason: 'said_no', words: body.why, endedAt: Date.now() }
          : { ...decided, state: 'running' },
      );
    }
    return route.fulfill({ json: { result } });
  }
}

/** One agent is at it, and may use Notion. */
export function connectedConversation(message: Partial<MessageRecord> = {}): FakeConversation {
  return {
    thread: fakeThread({ title: 'The heating', defaultMode: 'parallel', connections: ['c-notion'] }),
    runs: [
      fakeRun({
        mode: 'parallel',
        selectedAgents: ['claude'],
        moderatorAgent: null,
        configSnapshot: {
          access: { web: false, projectId: null, agents: {}, connections: [{ id: 'c-notion', name: 'Notion' }] },
        },
      }),
    ],
    rounds: [],
    messages: [
      fakeMessage({
        id: 'prompt',
        role: 'user',
        kind: 'prompt',
        agentId: null,
        content: 'Put the plan for the heating into Notion, below Projects 2027.',
        createdAt: Date.now() - 45_000,
      }),
      fakeMessage({
        id: 'm-claude',
        status: 'streaming',
        content: 'I have put the offers together and now create the page.',
        ...message,
      }),
    ],
    workItems: [],
  };
}

export interface VirtualKey {
  /** False: the owner turns away from the phone, so nothing is confirmed. */
  confirm: (yes: boolean) => Promise<void>;
  /** The keys that this device holds. */
  ids: () => Promise<string[]>;
}

/** The part of a phone that asks for a face. The app has to be open at `localhost`. */
export function addVirtualKey(page: Page): Promise<VirtualKey> {
  return page.context().browser()?.browserType().name() === 'chromium' ? addToChromium(page) : addToPage(page);
}

async function addToChromium(page: Page): Promise<VirtualKey> {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return {
    confirm: async (isUserVerified) => {
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified });
    },
    ids: async () => {
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
      return credentials.map(({ credentialId }) => credentialId);
    },
  };
}

/** The other engines have no such part for tests, so the page gets one that signs with a key of this test. */
async function addToPage(page: Page): Promise<VirtualKey> {
  let isOwner = true;
  let device: Device | null = null;
  await page.exposeFunction('makeTestKey', () => {
    if (isOwner) device = newDevice(new URL(page.url()).origin);
    return isOwner ? device!.key : null;
  });
  await page.exposeFunction('signForTest', (challenge: string) => (isOwner && device ? device.says(challenge) : null));
  const giveCredentials = () => {
    const { makeTestKey, signForTest } = window as unknown as {
      makeTestKey: () => Promise<Device['key'] | null>;
      signForTest: (challenge: string) => Promise<OwnerProof | null>;
    };
    const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (letter) => letter.charCodeAt(0)).buffer;
    const inWords = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const orRefuse = <T,>(value: T | null): T => {
      if (value === null) throw new DOMException('The owner turned away.', 'NotAllowedError');
      return value;
    };
    const credentials = {
      create: async () => {
        const { credentialId, spki, alg } = orRefuse(await makeTestKey());
        return { rawId: bytes(credentialId), response: { getPublicKey: () => bytes(spki), getPublicKeyAlgorithm: () => alg } };
      },
      get: async ({ publicKey }: { publicKey: { challenge: Uint8Array } }) => {
        const { clientData, authData, signature } = orRefuse(await signForTest(inWords(publicKey.challenge)));
        return { response: { clientDataJSON: bytes(clientData), authenticatorData: bytes(authData), signature: bytes(signature) } };
      },
    };
    Object.defineProperty(navigator, 'credentials', { get: () => credentials, configurable: true });
    if (!('PublicKeyCredential' in window)) Object.assign(window, { PublicKeyCredential: class {} });
  };
  await page.addInitScript(giveCredentials);
  // Also into the page that is open already.
  await page.evaluate(giveCredentials);
  return {
    confirm: async (yes) => void (isOwner = yes),
    ids: async () => (device ? [device.key.credentialId] : []),
  };
}
