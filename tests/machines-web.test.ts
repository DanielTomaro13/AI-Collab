import './page-in-node.js';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_END_WORDS, MACHINES_COMMAND, macFullWords, wallMarks, wallWords, type MachineAnswer, type MachineEnd, type MachineSetup, type MachineStep, type MachineTool,
  type WallCheck, type WallLine,
} from '../src/shared/machines.js';
import type { AccessOverview } from '../src/shared/access.js';
import { PROVIDER_IDS, type ProviderHealth, type ProviderId, type RunRecord } from '../src/shared/types.js';
import { AiWorkspace } from '../src/web/components/machines/AiWorkspace.js';
import { GivenFiles } from '../src/web/components/machines/GivenFiles.js';
import { openMade } from '../src/web/lib/open-made.js';
import { WorkspaceDone, WorkspaceEnded } from '../src/web/components/machines/WorkspaceAnswer.js';
import { WorkspaceFiles } from '../src/web/components/machines/WorkspaceFiles.js';
import { WorkspaceList } from '../src/web/components/machines/WorkspaceList.js';
import { MessageCard } from '../src/web/components/MessageCard.js';
import { api } from '../src/web/lib/api.js';
import { machinesApi, typeOfFile } from '../src/web/lib/api-machines.js';
import { describeAccessLeft, describeChoices, NEW_CONVERSATION, readRunAccess } from '../src/web/lib/access.js';
import {
  describeAll, describeCheck, describeSteps, describeWait, endOf, fileNameOf, formatSize, isInWorkspace, isWorthTrying, otherUsed,
  plainLine, plainOutput, stepEnd, stepTitle, tryItText, waysToOpen, whoCouldTry, whyStaysClosed, withoutWorkspace, withStep, workspaceBlock,
} from '../src/web/lib/machines.js';
import { placeOf, useAisSheet, type AisSheetState } from '../src/web/lib/use-ais-sheet.js';
import {
  NO_WORKSPACE_HERE, useWorkspaces, WorkspaceHere, WorkspaceOfTurns, type WorkspaceHereState, type WorkspacesState,
} from '../src/web/lib/use-workspaces.js';
import { fakeMade, FakeMachines, fakeStep, SETUP, someMachines, someSteps, WALL } from './e2e/fakes-machines.js';
import { fakeMessage, fakeRun, fakeThread } from './e2e/fakes.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, run } from './machines-engine.js';

/** Workspaces, on the screen: the words, the way to the Mac, and what a page knows of them. */

const healthOf = (provider: ProviderId, machine: 'yes' | 'no' | 'too_old' = 'yes', transport = 'cli-oneshot'): ProviderHealth =>
  ({ provider, enabled: true, ready: true, transport, capabilities: { machine } }) as unknown as ProviderHealth;
const FOUR = PROVIDER_IDS.map((id) => healthOf(id));
const fakes = (): FakeMachines => new FakeMachines({ thread: fakeThread() });
const askedWith = (access: object): RunRecord => fakeRun({ configSnapshot: { access: { web: false, projectId: null, ...access } } });

describe('the words', () => {
  it('sizes stay short', () => {
    expect([0, 1, 1_024, 84_000, 1024 ** 2, 1.25 * 1024 ** 2, 14.2 * 1024 ** 2, 1023.8 * 1024 ** 2, 6.44 * 1024 ** 3, 40 * 1024 ** 3].map(formatSize)).toEqual([
      '0 KB', '1 KB', '1 KB', '82 KB', '1 MB', '1.3 MB', '14 MB', '1 GB', '6.4 GB', '40 GB',
    ]);
  });

  it('what comes out of a workspace is plain text, and nothing in it hides', () => {
    expect(plainOutput('\u001b[31mred\u001b[0m\r\nnext\r\n\n')).toBe('red\nnext');
    expect(plainOutput('price\u202e3.png')).toContain('U+202E');
    expect(plainLine('  two\n lines\t here ')).toBe('two lines here');
    expect(fileNameOf('out/price list.pdf')).toBe('price list.pdf');
    expect(fileNameOf('/')).toBe('file');
  });

  it('a step has the word of the AI, and else what it did', () => {
    expect(stepTitle(fakeStep())).toBe('Installing what the PDF needs');
    expect(stepTitle(fakeStep({ why: ' ', command: 'ls\n-la' }))).toBe('ls -la');
    const files: [MachineTool, string, string][] = [
      ['workspace_read', 'src/a.py', 'Read a.py'], ['workspace_write', 'a.py', 'Wrote a.py'], ['workspace_change', '', 'Changed a file'], ['workspace_job', 'job-1', 'Looked after a command'],
    ];
    expect(files.map(([tool, command]) => stepTitle({ tool, why: '', command }))).toEqual(files.map(([, , words]) => words));
  });

  it('how a step ended is what the workspace says, and never that it worked', () => {
    const at = (step: Partial<MachineStep>) => stepEnd({ ...fakeStep({ startedAt: 0, endedAt: 8_000 }), ...step }, 200_000);
    expect(at({})).toBe('Finished after 8 s');
    expect(at({ state: 'failed', exitCode: 2 })).toBe('Ended with error 2 after 8 s');
    expect(at({ state: 'failed', exitCode: null })).toBe('Did not work, after 8 s');
    expect(at({ state: 'stopped' })).toBe('Stopped after 8 s');
    expect(at({ state: 'running', endedAt: null })).toBe('Still running for 3 min');
    expect(at({ state: 'running', endedAt: null, startedAt: 170_000 })).toBe('Still running');
    expect(at({ state: 'unknown' })).toBe('Nobody saw how it ended');
    expect(describeSteps([])).toBe('No steps');
    expect(describeSteps(someSteps())).toBe('7 steps · 6 min');
  });

  it('every reason for the end of an answer is known by its words', () => {
    for (const [why, words] of Object.entries(MACHINE_END_WORDS) as [MachineEnd, string][]) expect([why, endOf(words)]).toEqual([why, why]);
    expect(endOf(macFullWords(3 * 1024 ** 3))).toBe('mac_full');
    expect(endOf('Your workspaces take up nearly all of the 40 GB they may. Delete one that you do not need any more.')).toBe('all_full');
    expect(endOf(`Update first on your Mac: ${MACHINES_COMMAND}`)).toBe('closed');
    expect(endOf(wallWords({ to: 'internet', found: 'closed', why: 'offline' }, 'your Mac'))).toBe('closed');
    expect([endOf(null), endOf('The model is overloaded.')]).toEqual([null, null]);
  });

  it('the wall is told line by line, and only what was tried and closed gets a tick', () => {
    expect(wallMarks(WALL).every(({ mark }) => mark === 'good')).toBe(true);
    const lines: WallLine[] = [
      { to: 'internet', found: 'not_tried' }, { to: 'this_mac', found: 'not_tried' }, { to: 'home_network', found: 'open', tried: '192.168.1.1' }, { to: 'tailnet', found: 'not_tried' },
      { to: 'vpn', found: 'open', sign: 'vpn-1' }, { to: 'own_address', found: 'open', sign: 'router' },
      // Nobody has these addresses at home, so they get no line.
      { to: 'metadata', found: 'not_tried' }, { to: 'mail', found: 'not_tried' },
      { to: 'something_new', found: 'open' } as unknown as WallLine,
    ];
    expect(wallMarks({ ...WALL, lines, yesTo: ['vpn-1'] }, 'your Mac')).toEqual([
      { mark: 'none', words: 'Not tried.' },
      { mark: 'none', words: 'Not tried: your Mac is in no network.' },
      { mark: 'bad', words: 'The workspace can reach your home network (tried 192.168.1.1), so it stays closed.' },
      { mark: 'none', words: 'Not tried: Tailscale is off.' },
      { mark: 'look', words: 'A VPN is on. The workspace would be inside that network too. You said to go on with it.' },
      { mark: 'look', words: 'Your router answers on your internet address.' },
      { mark: 'bad', words: 'The workspace can reach a place that has to stay closed, so it stays closed.' },
    ]);
  });

  it('one that stays closed says where to look, and never that it is closed off', () => {
    const open = { ...WALL, lines: WALL.lines.map((line) => (line.to === 'this_mac' ? { ...line, found: 'open' as const } : line)) };
    const why = (wall: WallCheck | null, place: MachineSetup['place'] = 'vm') => whyStaysClosed({ ...SETUP, place, wall });
    expect([whyStaysClosed(null), why(WALL)]).toEqual([null, null]);
    // A made-up one has no wall, and a real one that nobody has looked at stays closed.
    expect([why(null, 'pretend'), why(null)]).toEqual([null, expect.stringContaining('Nobody has checked yet')]);
    expect(why(open)).toBe('The workspace can reach your Mac, so it stays closed.');
    const asks = (line: WallLine) => why({ ...WALL, lines: [...WALL.lines.filter(({ to }) => to !== line.to), line] });
    expect(asks({ to: 'vpn', found: 'open', sign: 'vpn-1' })).toBe(`A VPN is on, so the workspace stays closed. Switch it off, or allow it on your Mac: \`${MACHINES_COMMAND}\``);
    expect(asks({ to: 'own_address', found: 'open', sign: 'router' })).toMatch(/^Your router answers on your internet address/);
    expect(describeCheck(open)).toBe('Stays closed');
    expect(describeCheck(null)).toBe('Not checked yet');
    expect(describeCheck({ ...WALL, at: Date.now() })).toMatch(/^Closed off · checked today /);
  });

  it('all of them in one word: what counts most', () => {
    const machines = someMachines({ thread: fakeThread() });
    expect(describeAll(machines.overview)).toBe('Claude is working');
    machines.machines[0]!.state = 'asleep';
    expect(describeAll(machines.overview)).toBe('3 workspaces');
    machines.machines[1]!.state = 'away';
    expect(describeAll(machines.overview)).toBe('Does not answer');
    machines.setup = { ...SETUP, isOn: false };
    expect(describeAll(machines.overview)).toBe('Switched off');
    expect(describeAll(fakes().overview)).toBe('None yet');
  });

  it('who has it is said to the one that waits', () => {
    const machines = fakes();
    expect(describeWait(machines.newsOf(machines.thread.id))).toBeNull();
    machines.wait({ behind: { threadId: 'x', title: 'Garden', agent: 'grok' } });
    expect(describeWait(machines.newsOf(machines.thread.id))).toBe('Waits for the workspace. Grok is still at work there.');
  });

  it('the chip and the line below a question name it, also beside the web', () => {
    expect(describeChoices(NEW_CONVERSATION, null, [], true)).toBe('Workspace');
    expect(describeChoices({ ...NEW_CONVERSATION, webAccess: true }, null, [], true)).toBe('Web + workspace');
    expect(readRunAccess(askedWith({ web: true, machine: { knowsYou: true } }))).toBe('Web + workspace');
    expect(readRunAccess(askedWith({ machine: { knowsYou: false } }))).toBe('Workspace');
    // Trying a question again says that it goes into the workspace again.
    const nobody = { agents: [], projects: [] } as unknown as AccessOverview;
    expect(describeAccessLeft(askedWith({ machine: { knowsYou: false } }), ['claude'], nobody)).toBe('Workspace');
  });
});

describe('who and what', () => {
  it('an AI may use it when the Mac allows it and its program can', () => {
    const { overview } = fakes();
    expect(PROVIDER_IDS.map((id) => workspaceBlock(id, overview, FOUR))).toEqual([null, null, null, 'mac']);
    expect(workspaceBlock('claude', overview, [healthOf('claude', 'too_old')])).toBe('too_old');
    expect(workspaceBlock('claude', overview, [healthOf('claude', 'no')])).toBe('connection');
    expect(workspaceBlock('claude', overview, [healthOf('claude', 'no', 'api')])).toBe('paid');
    expect(workspaceBlock('own:study00001', overview, FOUR)).toBe('linked');
  });

  it('a question knows whether it had the workspace, and forgets it when it went on without', () => {
    const run = askedWith({ web: true, machine: { knowsYou: false } });
    expect(isInWorkspace(run)).toBe(true);
    expect(isInWorkspace(withoutWorkspace(run))).toBe(false);
    expect(readRunAccess(withoutWorkspace(run))).toBe('Web');
    expect([isInWorkspace(null), isInWorkspace(fakeRun())]).toEqual([false, false]);
  });

  it('names what was used here and never goes together with it', () => {
    expect(otherUsed([askedWith({}), askedWith({ machine: { knowsYou: false } })])).toBeNull();
    expect(otherUsed([askedWith({ connections: [{ id: 'c', name: 'Letters' }] })])).toBe('Letters');
    expect(otherUsed([askedWith({ projectId: 'p', projectName: 'shop' })])).toBe('shop');
    expect(otherUsed([askedWith({ projectId: 'p' })])).toBe('a folder of yours');
  });

  it('another one can try it: one that may, that is ready, and not the one that made it', () => {
    const { overview } = fakes();
    const who = (agentId: ProviderId, ready: readonly ProviderId[]) => whoCouldTry({ agentId, overview, providers: FOUR, ready });
    expect(who('claude', PROVIDER_IDS)).toBe('antigravity');
    expect(who('claude', ['claude', 'codex', 'grok'])).toBe('grok');
    expect(who('claude', ['claude', 'codex'])).toBeNull();
    expect(whoCouldTry({ agentId: 'claude', overview: { ...overview, setup: { ...SETUP, isOn: false } }, providers: FOUR, ready: PROVIDER_IDS })).toBeNull();
    expect(tryItText('grok', 'claude')).toBe('@grok Try out what Claude made in the workspace. Run it, look for mistakes, say what you found.');
    const done = fakeMessage({ status: 'completed' });
    expect(isWorthTrying(done, [fakeStep({ tool: 'workspace_read' })], [])).toBe(false);
    expect(isWorthTrying(done, [fakeStep({ tool: 'workspace_write' })], [])).toBe(true);
    expect(isWorthTrying(fakeMessage({ status: 'error' }), someSteps(), [fakeMade()])).toBe(false);
  });

  it('only what the app draws itself can be opened, and a page of the web is a text', () => {
    const way = (name: string, more = {}) => waysToOpen({ name, bytes: 1_000, isHere: true, ...more });
    expect(['a.png', 'a.PDF', 'a.html', 'a.svg', 'a.csv', 'Makefile'].map((name) => way(name))).toEqual(['picture', 'pdf', 'text', 'text', 'text', 'text']);
    expect(['a.zip', 'a.mp4', 'a.exe', 'a'].map((name) => way(name))).toEqual([null, null, null, null]);
    expect(way('a.txt', { bytes: 2 * 1024 ** 2 })).toBeNull();
    expect(way('a.png', { isHere: false })).toBeNull();
    // Never a type that a browser would run.
    expect(typeOfFile('a.html')).not.toMatch(/html/);
    expect(typeOfFile('a.svg')).not.toMatch(/svg/);
  });

  it('the new state of a step takes the place of the old one', () => {
    const [first, second] = someSteps();
    expect(withStep([first!, second!], { ...first!, state: 'stopped' }).map(({ state }) => state)).toEqual(['stopped', 'done']);
    expect(withStep([first!], second!)).toEqual([first, second]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

let root: Root;
let place: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  place = document.createElement('div');
  document.body.append(place);
  root = createRoot(place);
});
afterEach(async () => {
  act(() => root.unmount());
  place.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await closeAll();
});

const button = (words: string | RegExp): HTMLButtonElement | undefined =>
  [...place.querySelectorAll('button')].find((one) => (typeof words === 'string' ? one.textContent!.trim() === words : words.test(one.textContent!)));
const show = (what: ReactElement, here: Partial<WorkspaceHereState>) =>
  act(async () => root.render(createElement(WorkspaceHere.Provider, { value: { ...NO_WORKSPACE_HERE, online: true, ...here } }, what)));
const tap = (words: string | RegExp) => act(async () => button(words)!.click());

describe('below an answer', () => {
  const message = fakeMessage({ id: 'm', status: 'completed' });
  const answered = (more: object = {}): Record<string, MachineAnswer> => ({ m: { steps: someSteps(), made: [], sentBytes: null, ...more } });

  it('is nothing where the answer did nothing in it', async () => {
    await show(createElement(WorkspaceDone, { message }), { answers: { m: null } });
    expect(place.textContent).toBe('');
    await show(createElement(WorkspaceDone, { message }), { answers: answered({ steps: [] }) });
    expect(place.textContent).toBe('');
  });

  it('offers another one only for the newest answer, while the workspace is on', async () => {
    const here = { overview: fakes().overview, providers: FOUR, ready: PROVIDER_IDS, answers: answered(), tryAfter: 'm', switched: { isOn: true, knowsYou: false } };
    await show(createElement(WorkspaceDone, { message }), here);
    expect(button(/^Let .* try it$/)).toBeDefined();
    await show(createElement(WorkspaceDone, { message }), { ...here, tryAfter: null });
    expect(button(/^Let .* try it$/)).toBeUndefined();
    await show(createElement(WorkspaceDone, { message }), { ...here, switched: { isOn: false, knowsYou: false } });
    expect(button(/^Let .* try it$/)).toBeUndefined();
  });

  it('says that the time was up when the answer itself is there, and goes on with one tap', async () => {
    const onSay = vi.fn();
    await show(createElement(WorkspaceDone, { message }), { answers: answered({ endedBy: 'time' }), tryAfter: 'm', onSay });
    expect(place.textContent).toContain(MACHINE_END_WORDS.time);
    await tap('Go on');
    // Auto would choose anew, and another AI would get what this one has begun.
    expect(onSay).toHaveBeenCalledWith('@claude Go on');
    await show(createElement(WorkspaceDone, { message }), { answers: answered({ endedBy: 'time' }), tryAfter: 'another', onSay });
    expect(button('Go on')).toBeUndefined();
  });

  it('draws no answer again while the owner types, where nothing changed in the workspace', async () => {
    let drawn = 0;
    const seen = { ...message, get status() { return (drawn += 1), message.status; } };
    const turns = { runs: new Set<string>(), without: new Map(), given: [] };
    const card = createElement('div', null, createElement(MessageCard, { message: seen, onToast: () => {} }), createElement(GivenFiles, { messageId: 'm' }));
    // What is around it is new each time, as in the app.
    const draw = (runs = turns) =>
      act(async () => root.render(createElement(WorkspaceHere.Provider, { value: { ...NO_WORKSPACE_HERE } }, createElement(WorkspaceOfTurns.Provider, { value: runs }, card))));
    await draw();
    const first = drawn;
    await draw();
    expect([first > 0, drawn]).toEqual([true, first]);
    await draw({ ...turns, runs: new Set([message.runId!]) });
    expect(drawn).toBeGreaterThan(first);
  });

  it('gives the way out that fits why it ended', async () => {
    const buttonsFor = async (why: MachineEnd, words = MACHINE_END_WORDS[why], more: Partial<MachineAnswer> = {}): Promise<string[]> => {
      await show(createElement(WorkspaceEnded, { message: fakeMessage({ id: 'm', status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: words }), onRetry: () => {} }), {
        answers: answered(more), news: { machine: { id: 'm-1' } as never, wait: null },
      });
      return [...place.querySelectorAll('button')].map((one) => one.textContent!.trim());
    };
    expect(await buttonsFor('stopped')).toEqual(['Go on', 'Retry']);
    expect(await buttonsFor('taken')).toEqual(['Try again without it']);
    expect(place.textContent).toContain('Claude stopped at step 7.');
    expect(await buttonsFor('time')).toEqual(['Go on']);
    expect(await buttonsFor('mac_full')).toEqual(['Retry']);
    expect(await buttonsFor('all_full')).toEqual(['Open the workspaces', 'Retry']);
    expect(await buttonsFor('away')).toEqual(['Restart it']);
    expect(await buttonsFor('closed')).toEqual(['Check again']);
    expect(place.querySelector('code')).toBeNull();
    expect(await buttonsFor('app')).toEqual(['Go on']);
    const onSay = vi.fn();
    const ended = fakeMessage({ id: 'm', agentId: 'grok', status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: MACHINE_END_WORDS.time });
    await show(createElement(WorkspaceEnded, { message: ended }), { answers: answered(), onSay });
    await tap('Go on');
    expect(onSay).toHaveBeenCalledWith('@grok Go on');
    // The Mac says why, whatever the words are.
    expect(await buttonsFor('closed', 'Something that nobody has heard before.', { endedBy: 'closed' })).toEqual(['Check again']);
    // After an update of the app only "Start fresh" helps, and that is on the page of the workspace.
    expect(await buttonsFor('closed', 'This workspace was made with older rules, so it stays closed. Start fresh, and it gets the new ones.')).toEqual(['Open the workspace', 'Retry']);
  });

  it('has a row on the page of an AI that says how it stands', async () => {
    const machines = fakes();
    const rowFor = async (agent: ProviderId, health = healthOf(agent)) => {
      await show(createElement(AiWorkspace, { agent, health, onToast: () => {} }), { overview: machines.overview });
      return place.textContent;
    };
    expect(await rowFor('claude')).toBe('WorkspaceMay use it, where you switch it on.Take away');
    expect(await rowFor('claude', healthOf('claude', 'too_old'))).toContain('May use it. But Claude has to be updated first.');
    expect(await rowFor('codex')).toBe(`WorkspaceAllow it on your Mac: ${MACHINES_COMMAND}`);
    machines.setup = { ...SETUP, isOn: false };
    expect(await rowFor('claude')).toContain('workspaces are switched off');
    machines.setup = null;
    expect(await rowFor('claude')).toBe('');
  });
});

describe('a finished file', () => {
  it('that is a web page is shown as text, and says how to see the page', async () => {
    vi.spyOn(machinesApi, 'made').mockImplementation(async (_id, name) => new File(['<h1>Prices</h1>'], name));
    expect(await openMade(fakeMade({ name: 'site/index.html' }), 'text')).toEqual({
      kind: 'file', title: 'index.html', codeText: '<h1>Prices</h1>', note: 'This is a web page, shown as text. Save the file to see it as a page.',
    });
    expect(await openMade(fakeMade({ name: 'prices.csv' }), 'text')).not.toHaveProperty('note');
  });
});

describe('the list of workspaces', () => {
  it('says why they stay closed, and tries it again with one tap, also before there is a workspace', async () => {
    const check = vi.spyOn(machinesApi, 'check').mockResolvedValue(fakes().overview);
    const machines = fakes();
    const list = (over: object = {}) =>
      show(createElement(WorkspaceList, {
        overview: { ...machines.overview, ...over }, providers: FOUR, online: true, act: async (what) => (await what(), null), onOpen: () => {}, onToast: () => {},
      }), {});
    await list();
    expect(button('Check again')).toBeUndefined();
    const wall: WallCheck = { ...WALL, lines: [...WALL.lines, { to: 'vpn', found: 'open', sign: 'work' }] };
    machines.setup = { ...SETUP, wall };
    await list();
    expect(place.textContent).toContain('A VPN is on, so the workspace stays closed. Switch it off, or allow it on your Mac:');
    await tap('Check again');
    expect(check).toHaveBeenCalledOnce();
    // Whoever is at work in one would be in the way.
    await list({ machines: someMachines({ thread: fakeThread() }).overview.machines });
    expect(button('Check again')!.disabled).toBe(true);
    machines.setup = { ...SETUP, wall, isOn: false };
    await list();
    expect(button('Check again')).toBeUndefined();
  });
});

describe('the files of a workspace', () => {
  const files = async (names: string[], state: 'awake' | 'waking' | 'asleep', online = true) => {
    const look = vi.spyOn(machinesApi, 'look').mockResolvedValue({
      kind: 'folder', entries: names.map((name) => ({ name, kind: 'file' as const, bytes: 1, changedAt: 1 })), next: null,
    } as never);
    await show(createElement(WorkspaceFiles, {
      id: 'm', path: '', overview: { machines: [{ id: 'm', state }] } as never, online, act: (async () => true) as never, onOpenFiles: () => {}, onToast: () => {},
    }), {});
    return look;
  };

  it('stay on screen while a question gets it ready, and are read again after sleep and when the phone is back', async () => {
    await files(['one.txt'], 'awake');
    expect(place.textContent).toContain('one.txt');
    for (const state of ['waking', 'awake'] as const) await files(['two.txt'], state);
    expect(place.textContent).not.toContain('two.txt');
    await files(['two.txt'], 'asleep');
    expect(place.textContent).toContain('two.txt');
    await files(['three.txt'], 'asleep', false);
    await files(['three.txt'], 'awake', false);
    expect(place.textContent).not.toContain('three.txt');
    await files(['three.txt'], 'awake');
    expect(place.textContent).toContain('three.txt');
  });
});

describe('the pages about workspaces in "Your AIs"', () => {
  let sheet!: AisSheetState;
  const Sheet = () => {
    sheet = useAisSheet();
    return null;
  };

  it('lead from the list to one and into its folders, and back the same way', () => {
    act(() => root.render(createElement(Sheet)));
    const at = () => sheet.pages.map(placeOf);
    act(() => sheet.showMachine('m-1'));
    expect(at()).toEqual(['machines', 'machine m-1']);
    act(() => sheet.showFiles('m-1', ''));
    act(() => sheet.showFiles('m-1', 'results'));
    expect(at()).toEqual(['machines', 'machine m-1', 'files m-1 ', 'files m-1 results']);
    act(() => sheet.back());
    act(() => sheet.showMachines());
    expect(at()).toEqual(['machines']);
    // Another one is another page, and coming from an AI its page lies behind.
    act(() => sheet.showAi('claude'));
    act(() => sheet.showMachine('m-2'));
    expect(at()).toEqual(['machines', 'claude', 'machine m-2']);
    act(() => sheet.panels.ais!.close());
    expect(sheet.open).toBe(false);
  });
});

describe('what a page knows', () => {
  let state!: WorkspacesState;
  const Page = ({ live = true, allowed = true }: { live?: boolean; allowed?: boolean }) => {
    state = useWorkspaces({ live, allowed, shown: false });
    return null;
  };

  it('comes from the real server, and every tap gets through to it', async () => {
    const t = await bootMachines();
    const { baseUrl } = t.server;
    const send = fetch;
    // As a browser sends it: with the origin of the page, and no more than what the page says itself.
    vi.stubGlobal('fetch', async (at: string, all: RequestInit = {}) => {
      // The stand-in for the AI runs in the same process.
      if (!at.startsWith?.('/')) return send(at, all);
      const { signal: _signal, ...init } = all;
      const headers = new Headers(init.headers);
      headers.set('Origin', baseUrl);
      const body = init.body instanceof File ? new Uint8Array(await init.body.arrayBuffer()) : init.body;
      return send(new URL(at, baseUrl), { ...init, headers, ...(body ? { body } : {}) });
    });
    await act(async () => {
      root.render(createElement(Page));
    });
    await act(() => state.refresh());
    const { id: threadId } = t.thread({ title: 'Price list' });
    expect((await machinesApi.switchOn(threadId)).machine).toEqual({ isOn: true, knowsYou: false });
    expect((await machinesApi.switchOn(threadId, true)).machine).toEqual({ isOn: true, knowsYou: true });
    const { file } = await machinesApi.give(threadId, new File(['PK'], 'Preise für März.xlsx'));
    expect(file).toMatchObject({ name: 'Preise für März.xlsx', bytes: 2, messageId: null });
    await machinesApi.takeBack(threadId, file.id);

    const asked = await t.start(threadId, 'parallel', { selectedAgents: ['claude'], content: run('echo one > a.txt') });
    await t.finish(asked.id);
    // One file waits together with its message, until the answer before it is done.
    const { file: { id: later } } = await machinesApi.give(threadId, new File(['PK'], 'plan.docx'));
    await api.leaveForLater(threadId, {
      content: 'What is this?', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], quality: 'fast', givenFiles: [later], waitsFor: 'answer', agents: [], id: 'later-1',
    });
    const sent = await t.waitFor(() => t.server.repo.getRunByIdempotencyKey(threadId, 'later-1'), 'the message that waited');
    await t.finish(sent.id);
    expect((await api.getThread(threadId)).givenFiles).toEqual([{ id: later, messageId: sent.triggerMsgId, name: 'plan.docx', bytes: 2 }]);
    await act(() => state.refresh());
    const { id } = state.overview!.machines[0]!;
    expect((await machinesApi.look(id, '')).kind).toBe('folder');
    expect(await machinesApi.look(id, 'a.txt')).toMatchObject({ kind: 'text', text: 'one\n' });

    const did = (what: () => Promise<unknown>) => act(async () => expect(await state.act(what)).toBeNull());
    await did(() => machinesApi.stop(id));
    expect(state.overview!.machines[0]!.state).toBe('asleep');
    await expect(machinesApi.look(id, '')).rejects.toMatchObject({ problem: 'machine_asleep' });
    await did(() => machinesApi.wake(id));
    expect(state.overview!.machines[0]!.state).toBe('awake');
    await did(machinesApi.stopAll);
    await did(machinesApi.check);
    await did(() => machinesApi.fresh(id));
    await did(() => machinesApi.lower({ withoutAgents: ['grok'] }));
    expect(state.overview!.setup!.agents).not.toContain('grok');
    expect((await machinesApi.switchOff(threadId)).machine!.isOn).toBe(false);
    await did(() => machinesApi.remove(id));
    expect(state.overview!.machines).toEqual([]);
    expect(await machinesApi.goOnWithout(asked.id)).toEqual({ ok: false });
    const message = t.messages(asked.id).find(({ agentId }) => agentId === 'claude')!;
    expect((await machinesApi.answer(message.id))!.steps).toHaveLength(1);
    expect(await machinesApi.answer('none')).toBeNull();
    // What the server refuses comes back as a sentence.
    await act(async () => expect(await state.act(() => machinesApi.stop('none'))).toBe('This workspace is not there any more.'));
    // It looks again after that, and nobody should wait for it in vain.
    await act(() => state.refresh());
  });

  it('an answer that comes late does not undo what a tap changed', async () => {
    const machines = fakes().switchOn({}, { state: 'awake' });
    const old = machines.overview;
    let late!: (value: typeof old) => void;
    vi.spyOn(machinesApi, 'overview').mockResolvedValueOnce(old).mockImplementationOnce(() => new Promise((done) => (late = done)));
    await act(async () => root.render(createElement(Page)));
    let asking!: Promise<void>;
    act(() => void (asking = state.refresh()));
    machines.answer('POST /api/machines/m-1/stop');
    await act(async () => void (await state.act(async () => machines.overview)));
    await act(async () => {
      late(old);
      await asking;
    });
    expect(state.overview!.machines[0]!.state).toBe('asleep');
  });

  it('is of the open conversation, and nothing of it is left after signing out', async () => {
    vi.spyOn(machinesApi, 'overview').mockResolvedValue(fakes().overview);
    vi.spyOn(machinesApi, 'answer').mockResolvedValue({ steps: [fakeStep({ messageId: 'a', state: 'running', endedAt: null })], made: [], sentBytes: null });
    await act(async () => root.render(createElement(Page)));
    const news = { machine: null, wait: { threadId: 'one' } as never };
    act(() => {
      state.setHere('one', { machine: news, givenFiles: [{ id: 'g', messageId: null, name: 'a.zip', bytes: 1 }] });
      state.onGiven('one', [{ id: 'g', messageId: 'p', name: 'a.zip', bytes: 1 }]);
      // This device hears later that it had brought it.
      state.onGiven('one', [{ id: 'g', messageId: null, name: 'a.zip', bytes: 1 }]);
      state.onStep(fakeStep({ id: 'step-1', messageId: 'a', state: 'done' }));
    });
    expect([state.news, state.given.map(({ messageId }) => messageId)]).toEqual([news, ['p']]);
    // What was seen to end does not begin again, only because an older answer comes later.
    await act(() => state.load('a'));
    expect(state.answers.a!.steps.map(({ state: how }) => how)).toEqual(['done']);
    act(() => state.setHere('two'));
    expect([state.news, state.given]).toEqual([null, []]);
    await act(async () => root.render(createElement(Page, { live: false, allowed: false })));
    expect([state.overview, state.answers]).toEqual([null, {}]);
  });
});
