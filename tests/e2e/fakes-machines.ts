import type { Page, Route } from '@playwright/test';
import {
  MACHINE_LIMITS, MACHINES_COMMAND, type GivenFile, type GoBack, type LowerMachines, type MachineAnswer, type MachineCode, type MachineDetail, type MachineNews,
  type MachineSetup, type MachinesOverview, type MachineStep, type MachineView, type MachineWait, type MadeFile, type Moment, type ThreadMachine, type WallCheck,
  type WentBack,
} from '../../src/shared/machines.js';
import type { InMachine } from '../../src/server/machines/types.js';
import type { ThreadRecord } from '../../src/shared/types.js';
import { emit, fakeRun, RUN_ID, THREAD_ID, type FakeConversation } from './fakes.js';

/*
 * Workspaces for a page whose server has none. Nothing runs: a test says how things stand, and `tell` brings it to the page
 * like the server does. Taps change it the way the real one would, and are refused in the same words.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MB = 1024 ** 2;
const GB = 1024 * MB;

/** Everything was closed that has to be, the mail ports too. */
export const WALL: WallCheck = {
  at: Date.now() - 2 * DAY,
  checkedFor: 'home',
  lines: [
    { to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }, { to: 'home_network', found: 'closed' }, { to: 'tailnet', found: 'closed' },
    { to: 'own_address', found: 'closed' }, { to: 'metadata', found: 'closed' }, { to: 'ipv6', found: 'closed' }, { to: 'mail', found: 'closed' },
  ],
};
export const SETUP: MachineSetup = {
  place: 'vm', isOn: true, agents: ['claude', 'antigravity', 'grok'], size: { processors: 4, memoryMb: 4_096, diskGb: 20 }, wall: WALL, setUpAt: Date.now() - 2 * DAY,
};

export function fakeStep(overrides: Partial<MachineStep> = {}): MachineStep {
  return {
    id: 'step-1', messageId: 'draft-s1', agent: 'claude', tool: 'workspace_run', why: 'Installing what the PDF needs', command: 'apt-get install -y python3-reportlab',
    state: 'done', exitCode: 0, tail: 'Setting up python3-reportlab (4.1.0-1) ...\n', startedAt: Date.now() - 2 * MINUTE, endedAt: Date.now() - 2 * MINUTE + 6_000,
    ...overrides,
  };
}

/** Of one answer, the first first: one failed, one was stopped, and with `isRunning` the last one still goes on. */
export const someSteps = ({ isRunning = false }: { isRunning?: boolean } = {}): MachineStep[] => {
  const at = Date.now() - 9 * MINUTE;
  const steps: Partial<MachineStep>[] = [
    { why: 'Looking at what you sent', command: 'ls -la from-you', tail: 'prices.xlsx\n' },
    {},
    { tool: 'workspace_write', why: 'Writing the program', command: 'list.py', exitCode: null, tail: '' },
    { why: 'Trying it for the first time', command: 'python3 list.py', state: 'failed', exitCode: 1, tail: "KeyError: 'Price'\n" },
    { tool: 'workspace_change', why: 'Correcting the name of the column', command: 'list.py', exitCode: null, tail: '' },
    { why: '', command: 'python3 -m http.server 8000', state: 'stopped', exitCode: null, tail: '' },
    { why: 'Making the PDF', command: 'python3 list.py && ls -la results', tail: 'prices.pdf\n', ...(isRunning ? { state: 'running', exitCode: null, tail: '', endedAt: null } as const : {}) },
  ];
  return steps.map((step, i) => fakeStep({ id: `step-${i + 1}`, startedAt: at + i * MINUTE, endedAt: at + i * MINUTE + 8_000, ...step }));
};

export const fakeMade = (overrides: Partial<MadeFile> = {}): MadeFile => ({
  id: 'made-1', messageId: 'draft-s1', name: 'prices.pdf', bytes: 1.2 * MB, isHere: true, madeAt: Date.now() - MINUTE, ...overrides,
});

/** Before a question that was asked so many minutes ago. */
export const fakeMoment = (to: string, minutesAgo: number, overrides: Partial<Moment> = {}): Moment => ({
  to, title: 'Make a page for the trip', agent: 'claude', at: Date.now() - minutesAgo * MINUTE, answers: 1, steps: 7, ...overrides,
});

type Refusal = { status: number; message: string; problem?: MachineCode };
const refuse = (status: number, message: string, problem?: MachineCode): never => {
  throw { status, message, problem } satisfies Refusal;
};

export class FakeMachines {
  setup: MachineSetup | null = SETUP;
  /** It was set up on another Mac. Only without a `setup`. */
  isElsewhere = false;
  machines: MachineDetail[] = [];
  waits: MachineWait[] = [];
  /** The files that can be looked at in every workspace, by their path in the work folder. */
  files: Record<string, string> = { 'from-you/prices.xlsx': 'PK', 'results/prices.pdf': '%PDF-1.7', 'list.py': 'print("prices")\n' };
  /** What answers did, by their message. */
  answers: Record<string, MachineAnswer> = {};
  /** Of files that a test sends, by name, for a browser that does not show what is in them. */
  sizes: Record<string, number> = {};
  given: GivenFile[] = [];
  /** Going back is refused with this, as the server says it. */
  notBack: string | null = null;
  /** The question cannot be asked again after going back. */
  cannotAskAgain = false;
  /** How it was before the owner went back. */
  private beforeBack: { answers: Record<string, MachineAnswer>; moments: MachineDetail['moments'] } | null = null;
  /** A folder or a connection that this conversation has used. */
  hasUsed: string | null = null;
  /** What the page asked for, oldest first, such as `POST /api/machines/m-1/stop`. Looking is not in it. */
  readonly sent: { what: string; body: unknown }[] = [];
  /** While this is true nothing answers, as when the Mac sleeps. */
  isAway = false;

  /** From then on `openFake` sends along how it stands with the workspace, as the server does where there ever was one. */
  constructor(readonly conversation: Pick<FakeConversation, 'thread'> & Partial<Pick<FakeConversation, 'runs'>>) {
    const whereItIs = <T>(read: () => T) => ({ enumerable: true, configurable: true, get: () => (this.thread.machine ? read() : undefined) });
    Object.defineProperties(conversation, {
      machine: whereItIs(() => this.newsOf(THREAD_ID)),
      givenFiles: whereItIs(() => this.given),
    });
  }

  get thread(): ThreadRecord {
    return this.conversation.thread;
  }

  /** The workspace of the conversation is on. With `made` it is there already, asleep and with something in it. */
  switchOn(machine: Partial<ThreadMachine> = {}, made?: Partial<MachineDetail>): this {
    this.thread.machine = { isOn: true, knowsYou: false, ...machine };
    if (made) this.add(made);
    return this;
  }

  /** One of this conversation, or with another `threadId` of another one. */
  add(overrides: Partial<MachineDetail> = {}): MachineDetail {
    const machine: MachineDetail = {
      id: `m-${this.machines.length + 1}`, threadId: THREAD_ID, title: this.thread.title, state: 'asleep', bytes: 640 * MB, madeAt: Date.now() - 2 * DAY,
      usedAt: Date.now() - HOUR, offersDelete: false, size: SETUP.size, sentBytes: 3.4 * MB, lines: '', steps: [], ...overrides,
    };
    this.machines.push(machine);
    return machine;
  }

  /** Somebody has it, and this conversation waits for it. */
  wait(overrides: Partial<MachineWait> = {}): MachineWait {
    const wait: MachineWait = {
      threadId: THREAD_ID, runId: RUN_ID, messageId: 'draft-s1', agent: 'claude', since: Date.now() - 20_000,
      behind: { threadId: 'other', title: 'Price list', agent: 'claude' }, ...overrides,
    };
    this.waits.push(wait);
    return wait;
  }

  get overview(): MachinesOverview {
    const machines = this.setup ? this.machines.map(this.shown) : [];
    return {
      setup: this.setup, ...(this.isElsewhere ? { isElsewhere: true as const } : {}), machines, waits: this.waits,
      bytes: machines.reduce((sum, { bytes }) => sum + bytes, 0),
    };
  }

  newsOf(threadId: string): MachineNews {
    const machine = this.machines.find((one) => one.threadId === threadId);
    const { list = [], wentBackAt } = machine?.moments ?? {};
    return {
      machine: machine ? this.shown(machine) : null, wait: this.waits.find((one) => one.threadId === threadId) ?? null,
      ...(list.length > 0 ? { hasMoments: true as const } : {}), ...(wentBackAt === undefined ? {} : { wentBackAt }),
    };
  }

  /** What the server says after something is different with the workspace of the open conversation. */
  async tell(page: Page): Promise<void> {
    await emit(page, 'machine.updated', { ...this.newsOf(THREAD_ID) });
  }

  /** What it says when a step begins or ends. The page of the workspace has it from then on too. */
  async tellStep(page: Page, step: MachineStep): Promise<void> {
    const machine = this.machines.find(({ threadId }) => threadId === THREAD_ID);
    if (machine) machine.steps = [step, ...machine.steps.filter(({ id }) => id !== step.id)];
    await emit(page, 'machine_step.updated', { step });
  }

  /** Before `openFake`. */
  async serve(page: Page): Promise<void> {
    await page.route(/\/api\/(machines([/?]|$)|made\/|threads\/[^/]+\/machine([/?]|$)|runs\/[^/]+\/without-machine|messages\/[^/]+\/steps)/, (route) => this.handle(route));
  }

  private async handle(route: Route): Promise<void> {
    if (this.isAway) return route.abort('connectionrefused');
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const what = `${request.method()} ${pathname}`;
    const type = request.headers()['content-type'];
    const isFile = type === 'application/octet-stream';
    if (!isFile && type !== 'application/json' && !['GET', 'DELETE'].includes(request.method())) {
      return route.fulfill({ status: 415, json: { error: { code: 'CSRF_REJECTED', message: 'Cross-site or malformed mutating request rejected.', retryable: false } } });
    }
    const name = decodeURIComponent(request.headers()['x-file-name'] ?? '');
    // Safari's engine does not show a test what is in a file that is sent. `workspaces-whole-way.spec.ts` looks at what arrives.
    const body: unknown = isFile ? { name, bytes: request.postDataBuffer()?.length ?? this.sizes[name] } : request.postDataJSON();
    if (request.method() !== 'GET') this.sent.push({ what, body });
    try {
      const answer = this.answer(what, body, searchParams);
      if (answer instanceof Download) {
        return await route.fulfill({
          contentType: 'application/octet-stream', body: answer.text, headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(answer.name)}` },
        });
      }
      return await route.fulfill({ status: isFile ? 201 : 200, json: answer });
    } catch (error) {
      if (error instanceof Error) throw error;
      const { status, message, problem } = error as Refusal;
      return route.fulfill({ status, json: { error: { code: status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR', message, retryable: false, ...(problem ? { problem } : {}) } } });
    }
  }

  /** What the server answers. Also for tests that compare it with the real one. */
  answer(what: string, body: unknown = null, query = new URLSearchParams()): unknown {
    const [method, path] = what.split(' ') as [string, string];
    const [, kind, id = '', part = '', rest = ''] = path.slice(1).split('/') as [string, string, string?, string?, string?];
    if (kind === 'machines') return this.ofMachines(method, id, part, body, query);
    if (kind === 'made') {
      const file = Object.values(this.answers).flatMap(({ made }) => made).find((one) => one.id === id);
      return file?.isHere ? new Download(file.name, 'A made-up file') : refuse(404, 'This file is not there any more.');
    }
    if (kind === 'runs') {
      const isWaiting = this.waits.some(({ runId }) => runId === id);
      this.waits = this.waits.filter(({ runId }) => runId !== id);
      return { ok: isWaiting };
    }
    if (kind === 'messages') return this.answers[id] ?? refuse(404, 'This answer had no workspace.');
    if (part === 'machine') return this.ofThread(method, id, rest, path.split('/')[6], body);
    throw new Error(`Nothing answers ${what}.`);
  }

  private ofMachines(method: string, id: string, part: string, body: unknown, query: URLSearchParams): unknown {
    if (method === 'GET' && !id) return this.overview;
    if (method === 'PATCH') return this.lower(body as LowerMachines);
    if (id === 'check') {
      if (!this.setup) return this.needsMac();
      if (this.machines.some(({ state }) => state === 'working')) refuse(409, 'The workspace is in use. Try again when it is done.', 'machine_in_use');
      this.setup = { ...this.setup, wall: { ...WALL, at: Date.now() } };
      return this.overview;
    }
    if (id === 'stop') {
      this.machines.forEach(sleep);
      this.waits = [];
      return this.overview;
    }
    const machine = this.machines.find((one) => one.id === id) ?? refuse(404, 'This workspace is not there any more.');
    if (method === 'DELETE') {
      this.machines = this.machines.filter((one) => one !== machine);
      if (machine.threadId === this.thread.id && this.thread.machine) this.thread.machine = { ...this.thread.machine, isOn: false };
      return this.overview;
    }
    if (method === 'GET' && !part) return { machine: { ...machine, state: this.stateOf(machine) } };
    if (part === 'stop') sleep(machine);
    else if (part === 'back') return this.goBack(machine, body as GoBack);
    else if (part === 'fresh') Object.assign(sleep(machine), { bytes: 0, size: null, ...(machine.moments ? { moments: { list: [], bytes: 0 } } : {}) });
    else if (part === 'wake') {
      if (this.machines.some((one) => one !== machine && one.state === 'working')) refuse(409, 'Another workspace is in use. One is awake at a time.', 'machine_in_use');
      this.machines.filter(({ state }) => state === 'awake').forEach(sleep);
      machine.state = 'awake';
    } else {
      if (machine.state !== 'awake' && machine.state !== 'working') refuse(409, 'The workspace is asleep. Wake it to see its files.', 'machine_asleep');
      return part === 'file' ? this.download(query.get('path') ?? '') : this.look(query.get('path') ?? '');
    }
    return this.overview;
  }

  /** Everything from that answer on is taken back. Undone, it is as if nobody had gone back. */
  private goBack(machine: MachineDetail, to: GoBack): WentBack {
    const state = this.stateOf(machine);
    if (state === 'working') refuse(409, 'An answer is being written. Stop it or wait for it.', 'machine_in_use');
    if (state === 'off') refuse(409, 'Switch the workspace on first.');
    if (this.notBack) refuse(409, this.notBack);
    const { moments } = machine;
    if ('undo' in to) {
      const at = moments?.undo?.at;
      if (at === undefined || !this.beforeBack) return refuse(409, 'Going back to here is not possible any more.');
      this.answers = this.beforeBack.answers;
      machine.moments = this.beforeBack.moments;
      this.beforeBack = null;
      return { at };
    }
    const back = this.answers[to.to]?.back;
    const moment = moments?.list.find((one) => one.to === to.to);
    const at = moment?.at ?? (back && 'at' in back ? back.at : undefined);
    if (at === undefined) return refuse(409, 'Going back to here is not possible any more.');
    if (to.again && !(back && 'at' in back && back.canTryAgain)) refuse(409, 'Only the newest question can be asked again. Nothing was changed.');
    this.beforeBack = { answers: this.answers, moments };
    const now = Date.now();
    const messages = Object.keys(this.answers);
    // One of the page can be from before all that this conversation shows.
    const taken = messages.slice(Math.max(messages.indexOf(to.to), 0));
    const undo = { at: now, answers: 0 };
    this.answers = Object.fromEntries(Object.entries(this.answers).map(([id, { back: way, ...answer }]) => [
      id, taken.includes(id) ? { ...answer, takenBackAt: now, ...(id === taken.at(-1) ? { undo } : {}) } : { ...answer, ...(way ? { back: way } : {}) },
    ]));
    machine.moments = { bytes: moments?.bytes ?? 0, list: moments?.list.filter((one) => one.at < at) ?? [], wentBackAt: now, undo };
    if (!to.again) return { at };
    return { at, run: this.cannotAskAgain ? null : fakeRun({ ...this.conversation.runs?.[0], id: 'again', status: 'running', finishedAt: null, startedAt: now }) };
  }

  private look(at: string): InMachine {
    const text = this.files[at];
    if (text !== undefined) return { kind: 'text', text, lines: text.split('\n').length, next: null, isCut: false };
    const below = Object.entries(this.files).filter(([name]) => at === '' || name.startsWith(`${at}/`)).map(([name, of]) => [name.slice(at === '' ? 0 : at.length + 1), of] as const);
    if (below.length === 0) refuse(404, 'There is no such file or folder.');
    const entries = new Map(below.map(([name, of]) => {
      const [first, ...more] = name.split('/') as [string, ...string[]];
      return [first, { name: first, kind: more.length > 0 ? 'folder' as const : 'file' as const, bytes: more.length > 0 ? 0 : of.length, changedAt: Date.now() - HOUR }] as const;
    }));
    return { kind: 'folder', entries: [...entries.values()], next: null };
  }

  private download(at: string): Download {
    const text = this.files[at];
    return text === undefined ? refuse(404, 'There is no such file or folder.') : new Download(at.split('/').at(-1)!, text);
  }

  private lower(body: LowerMachines): MachinesOverview {
    const isLower = body !== null && Object.entries(body).every(([key, value]) => (key === 'isOn' ? value === false : key === 'withoutAgents'));
    if (!isLower) refuse(403, 'To allow more, use your Mac.', 'machine_needs_mac');
    const { setup } = this;
    if (!setup) return this.needsMac();
    const { isOn, withoutAgents = [] } = body;
    this.setup = { ...setup, isOn: isOn ?? setup.isOn, agents: setup.agents.filter((agent) => !withoutAgents.includes(agent)) };
    const isMeant = (agent: ThreadRecord['defaultAgents'][number]): boolean => isOn === false || withoutAgents.includes(agent);
    this.waits = this.waits.filter(({ agent }) => !isMeant(agent));
    for (const machine of this.machines) if (isOn === false || (machine.work && isMeant(machine.work.agent))) sleep(machine);
    return this.overview;
  }

  private ofThread(method: string, threadId: string, rest: string, fileId: string | undefined, body: unknown): unknown {
    if (threadId !== this.thread.id) refuse(404, 'This conversation is not there any more.');
    const { machine } = this.thread;
    if (rest === 'files') {
      if (method === 'DELETE') {
        this.given = this.given.filter(({ id, messageId }) => id !== fileId || messageId !== null);
        return { ok: true };
      }
      if (!machine?.isOn) refuse(409, 'Switch the workspace on first. Then it can take any file.');
      const { name, bytes } = body as { name: string; bytes: number };
      if (bytes > MACHINE_LIMITS.fileInBytes) refuse(413, `A file can have ${MACHINE_LIMITS.fileInBytes / MB} MB.`);
      const file: GivenFile = { id: `given-${this.given.length + 1}`, messageId: null, name, bytes };
      this.given.push(file);
      return { file };
    }
    if (method === 'DELETE') {
      if (machine) this.thread.machine = { ...machine, isOn: false };
      this.machines.filter((one) => one.threadId === threadId).forEach(sleep);
    } else {
      if (!this.setup?.isOn) return this.needsMac();
      if (this.hasUsed) refuse(409, `This conversation has used ${this.hasUsed}, and that could leave from there.`, 'machine_not_together');
      this.thread.machine = { knowsYou: machine?.knowsYou ?? false, ...(body as { knowsYou?: boolean }), isOn: true };
      // Neither a folder nor a connection is chosen there any more.
      this.thread.workspaceId = null;
      this.thread.changeFiles = false;
      delete this.thread.connections;
    }
    return { thread: this.thread };
  }

  private stateOf = ({ state, threadId }: MachineDetail): MachineDetail['state'] =>
    state === 'asleep' && (!this.setup?.isOn || (threadId === this.thread.id && !this.thread.machine?.isOn)) ? 'off' : state;

  /** A row in the list has not what only the page of a workspace shows. */
  private shown = (machine: MachineDetail): MachineView => {
    const { size: _size, sentBytes: _sent, lines: _lines, steps: _steps, moments: _moments, project: _project, ...view } = machine;
    return { ...view, state: this.stateOf(machine) };
  };

  private needsMac = (): never => refuse(409, `Set up a workspace on your Mac first: ${MACHINES_COMMAND}`, 'machine_needs_mac');
}

class Download {
  constructor(readonly name: string, readonly text: string) {}
}

function sleep(machine: MachineDetail): MachineDetail {
  machine.state = 'asleep';
  machine.lines = '';
  machine.steps = machine.steps.map((step) => (step.state === 'running' ? { ...step, state: 'stopped', endedAt: Date.now() } : step));
  delete machine.work;
  return machine;
}

/** As somebody has it who uses workspaces for some weeks: this one at work, one asleep, and an old one that is offered for deletion. */
export function someMachines(conversation: Pick<FakeConversation, 'thread'>): FakeMachines {
  const all = new FakeMachines(conversation);
  const steps = someSteps({ isRunning: true });
  all.switchOn({}, {
    state: 'working', work: { agent: 'claude', since: Date.now() - 9 * MINUTE, why: 'Making the PDF' }, bytes: 1.3 * GB, lines: 'Page 1 of 3\nPage 2 of 3\n', steps: steps.toReversed(),
  });
  all.add({ threadId: 'garden', title: 'Garden plan', usedAt: Date.now() - 3 * DAY });
  all.add({ threadId: 'old', title: 'A program that sorts the photos of the last ten years', bytes: 7.4 * GB, madeAt: Date.now() - 60 * DAY, usedAt: Date.now() - 41 * DAY, offersDelete: true });
  all.answers = { 'draft-s1': { steps, made: [fakeMade(), fakeMade({ id: 'made-2', name: 'film.mp4', bytes: 340 * MB, isHere: false })], sentBytes: 210_000 } };
  return all;
}
