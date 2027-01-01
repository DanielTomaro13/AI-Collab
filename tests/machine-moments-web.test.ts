import './page-in-node.js';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteAllSheet, machineSheet } from '../src/server/machines/mac-page-workspace-views.js';
import { NOT_BACK } from '../src/server/machines/states.js';
import {
  FILES_STAY, MACHINE_LIMITS, type BackHere, type BackTo, type MachineAnswer, type MachineDetail, type MachineState, type Moment, type Moments, type ProjectHere, type WentBack,
} from '../src/shared/machines.js';
import { formatMoment } from '../src/shared/wording.js';
import { MomentList } from '../src/web/components/machines/GoBack.js';
import { StoppedBefore, WorkspaceDone, WorkspaceEnded } from '../src/web/components/machines/WorkspaceAnswer.js';
import { WorkspacePage } from '../src/web/components/machines/WorkspacePage.js';
import { MessageCard } from '../src/web/components/MessageCard.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { machinesApi } from '../src/web/lib/api-machines.js';
import {
  atMoment, describeMoments, NO_WAY_BACK, sayBefore, sayDeleteToo, sayFreshToo, sayMomentsTake, sayWent, sayWentBack, sayWhen, TAKEN_BACK, wayBack, wayToUndo, whyNotNow,
} from '../src/web/lib/moments.js';
import {
  NO_WORKSPACE_HERE, useWorkspaces, WorkspaceHere, WorkspaceOfTurns, type WorkspaceHereState, type WorkspacesState,
} from '../src/web/lib/use-workspaces.js';
import { fakeMade, FakeMachines, fakeMoment, fakeStep, SETUP, someSteps } from './e2e/fakes-machines.js';
import { fakeMessage, fakeRun, fakeThread } from './e2e/fakes.js';

/** Going back to how a workspace was before an answer, on the screen: the words, and that nothing happens without a second tap. */

const NOW = new Date(2026, 4, 20, 15, 30).getTime();
const at = (hours: number, minutes: number, day = 20): number => new Date(2026, 4, day, hours, minutes).getTime();
const time = (when: number): string => formatMoment(when, when);
const to = (more: Partial<BackTo> = {}): BackTo => ({ at: at(14, 2), answers: 3, steps: 27, ...more });
const shop = (more: Partial<ProjectHere> = {}): ProjectHere => ({
  project: 'p', name: 'shop', state: 'in', suggests: true, inside: 'shop', putIn: { at: NOW, files: 4 }, isUnseen: false, keptBytes: 9 * 1024 ** 2, ...more,
});
const kept = (more: Partial<Moments> = {}): Moments => ({ list: [], bytes: 0, ...more });
const moment = (more: Partial<Moment> = {}): Moment => ({ ...fakeMoment('m', 1), at: at(14, 2), ...more });

describe('what is said before the second tap', () => {
  it('names the moment, what is taken back, and what is not', () => {
    expect(wayBack('m', to(), true, NOW)).toEqual({
      to: { to: 'm' }, question: 'Go back to before this answer?', yes: 'Go back', canTryAgain: true,
      says: [
        `The workspace will be as it was at ${time(at(14, 2))}. That takes back what 3 answers did in it since: 27 steps.`,
        'It does not take back what was sent out or done on the internet, the files under “Made for you”, and what is written in this conversation.',
        'How it is now is kept, so you can undo this.',
      ],
    });
  });

  it('counts one as one, and leaves out what there was none of', () => {
    const first = (more: Partial<BackTo>) => wayBack('m', to(more), false, NOW).says[0];
    const begin = `The workspace will be as it was at ${time(at(14, 2))}.`;
    expect(first({ answers: 1, steps: 1 })).toBe(`${begin} That takes back what 1 answer did in it since: 1 step.`);
    expect(first({ answers: 2, steps: 0 })).toBe(`${begin} That takes back what 2 answers did in it since.`);
    expect(first({ answers: 0, steps: 0 })).toBe(begin);
  });

  it('a Relay goes back to before its question', () => {
    expect(wayBack('m', to({ isRelay: true }), false, NOW).question).toBe('Go back to before this question?');
  });

  it('says what becomes of a project, and only where there is one', () => {
    const says = (more: Partial<BackTo>) => wayBack('m', to(more), false, NOW).says.slice(2, -1);
    const stays = 'What you applied to “shop” on your Mac stays applied. What waits for you on the card stays too.';
    expect(says({})).toEqual([]);
    expect(says({ project: { name: 'shop', isAnew: false } })).toEqual([stays]);
    expect(says({ project: { name: 'shop', isAnew: true } })).toEqual([`${stays} “shop” goes in anew with your next question.`]);
    expect(says({ deletes: 'shop' })).toEqual(['You took “shop” out, so its copy is deleted before the next answer.']);
  });

  it('undoing says how it was before going back, and what was done since', () => {
    const way = wayToUndo({ at: at(15, 10), answers: 2 }, NOW);
    expect(way).toMatchObject({ to: { undo: true }, question: 'Undo going back?', yes: 'Undo', canTryAgain: false });
    const begin = `The workspace will be as it was at ${time(at(15, 10))}, before you went back.`;
    expect(way.says).toEqual([`${begin} What 2 answers did in it since is taken back.`]);
    expect(wayToUndo({ at: at(15, 10), answers: 0 }, NOW).says).toEqual([begin]);
  });

  it('a moment of another day says which day', () => {
    const day = (when: number, name: Intl.DateTimeFormatOptions) => new Date(when).toLocaleDateString(undefined, name);
    expect(atMoment(at(14, 2), NOW)).toBe(`at ${time(at(14, 2))}`);
    expect(atMoment(at(14, 2, 19), NOW)).toBe(`on ${day(at(14, 2, 19), { weekday: 'long' })} at ${time(at(14, 2))}`);
    // The same weekday as today would be read as today.
    for (const old of [13, 7]) expect(atMoment(at(14, 2, old), NOW)).toBe(`on ${day(at(14, 2, old), { month: 'short', day: 'numeric' })} at ${time(at(14, 2))}`);
  });

  it('what the Mac would refuse is said in the words of the Mac', () => {
    const why = (state: MachineState, bytes = 1) => whyNotNow({ state, bytes });
    expect(whyNotNow({ state: 'working', bytes: 1, work: { agent: 'claude', since: NOW, why: '' } })).toBe(NOT_BACK.answers);
    // No AI is at work in it, so it is the app itself.
    expect([why('working'), why('off'), why('asleep'), why('awake')]).toEqual([NOT_BACK.looks, NOT_BACK.off, null, null]);
    expect([why('asleep', MACHINE_LIMITS.stateBytes), why('asleep', MACHINE_LIMITS.stateBytes + 1)]).toEqual([null, NOT_BACK.tooLarge]);
  });
});

describe('what is said after it', () => {
  const run = fakeRun();
  it('how it is now, and when the question was not asked again', () => {
    const then = `The workspace is as it was at ${time(at(14, 2))}.`;
    expect(sayWent({ to: 'm' }, { at: at(14, 2) }, NOW)).toBe(then);
    expect(sayWent({ to: 'm', again: true }, { at: at(14, 2), run }, NOW)).toBe(then);
    expect(sayWent({ to: 'm', again: true }, { at: at(14, 2), run: null }, NOW)).toBe(`${then} The question was not asked again. Send it once more.`);
    expect(sayWent({ undo: true }, { at: at(14, 2) }, NOW)).toBe(`Undone. ${then}`);
  });
});

describe('what the page of a workspace says about it', () => {
  it('one line for all moments', () => {
    const last = moment();
    expect(describeMoments(kept({ list: [last, last, last, last] }), NOW)).toBe(`4 moments, the last from ${time(last.at)}`);
    expect(describeMoments(kept({ list: [last] }), NOW)).toBe(`1 moment, from ${time(last.at)}`);
    expect(describeMoments(kept(), NOW)).toBe('Nothing yet');
    expect(describeMoments(kept({ wentBackAt: at(15, 10) }), NOW)).toBe(sayWentBack(at(15, 10), NOW));
    expect(sayWhen(last.at, NOW)).toBe(`today, ${time(last.at)}`);
    expect(sayMomentsTake(2 * 1024 ** 3)).toBe('The moments you can go back to take up to 2 GB more.');
  });

  it('a question is one short line, and nothing in it hides', () => {
    expect(sayBefore({ title: 'Look at\nmy shop' })).toBe('Before “Look at my shop”');
    expect(sayBefore({ title: 'x'.repeat(500) })).toBe(`Before “${'x'.repeat(80)}…”`);
  });

  it('what goes with it is said only where there is some', () => {
    const moments = kept({ list: [moment()] });
    const go = 'The moments you can go back to go too.';
    expect([sayFreshToo({}), sayDeleteToo({}), sayFreshToo({ moments: kept() }), sayDeleteToo({ moments: kept() })]).toEqual(['', '', '', '']);
    expect([sayFreshToo({ moments }), sayDeleteToo({ moments })]).toEqual([go, go]);
    expect(sayFreshToo({ project: shop(), moments })).toBe(
      `A new copy of “shop” goes in with your next question. Changes that are only in the workspace are gone. Those on the card stay. ${go}`,
    );
    expect(sayDeleteToo({ project: shop(), moments })).toBe(`The copy of “shop” goes too. Your folder on the Mac stays as it is. ${go}`);
    expect(sayDeleteToo({ project: shop({ state: 'wanted', putIn: undefined }) })).toBe('');
  });

  it('the page on the Mac says the same', () => {
    const facts = { id: 'x', title: 'Shop', bytes: 1, usedAt: NOW, isOn: false, offersDelete: false, isUsedThere: false };
    const one = (more: { project: string | null; hasMoments: boolean }) => String(machineSheet('/k', { ...facts, ...more }, null).body);
    expect(one({ project: 'shop', hasMoments: true })).toContain(
      'Everything in it goes. The copy of “shop” goes too. Your folder on the Mac stays as it is. The moments you can go back to go too. What was said',
    );
    expect(one({ project: null, hasMoments: true })).toContain('Everything in it goes. The moments you can go back to go too. What was said');
    expect(one({ project: null, hasMoments: false })).toContain('Everything in it goes. What was said');
    const all = (machines: { project: string | null; hasMoments: boolean }[] | null) => String(deleteAllSheet('/k', { machines, bytes: 1, isShared: false }).body);
    const plain = { project: null, hasMoments: false };
    expect(all([{ project: 'shop', hasMoments: false }, { project: 'blog', hasMoments: true }])).toContain(
      'The copies of your projects go too. Your folders on the Mac stay as they are. The moments you can go back to go too.',
    );
    for (const words of [all([plain]), all([]), all(null)]) expect(words).not.toMatch(/go back|goes too|go too\. Your/);
  });
});

let place: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  place = document.createElement('div');
  document.body.append(place);
  root = createRoot(place);
});
afterEach(() => {
  act(() => root.unmount());
  place.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const buttons = () => [...place.querySelectorAll('button')].map((one) => one.textContent!.trim());
const button = (words: string) => [...place.querySelectorAll('button')].findLast((one) => one.textContent!.trim() === words);
const tap = (words: string) => act(async () => button(words)!.click());
/** The button of a second tap is not there for the finger that is still on the first one. */
const tapAfter = async (words: string) => {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(button(words)!.disabled).toBe(false);
  }, 10_000);
  await tap(words);
};

const machine = (state: 'asleep' | 'working' | 'off' = 'asleep') =>
  ({ id: 'w', threadId: 't', title: 'Shop', state, bytes: 1, madeAt: NOW, usedAt: NOW, offersDelete: false,
    ...(state === 'working' ? { work: { agent: 'claude' as const, since: NOW, why: '' } } : {}) });
const BACK: BackHere = { ...to({ at: Date.now() - 60_000 }), canTryAgain: true };
const answered = (more: Partial<MachineAnswer> = {}): MachineAnswer => ({ steps: someSteps(), made: [fakeMade()], sentBytes: null, back: BACK, ...more });
const providers = ['claude', 'grok', 'antigravity'].map((provider) => ({ provider, enabled: true, ready: true, transport: 'cli-oneshot', capabilities: { machine: 'yes' } })) as unknown as WorkspaceHereState['providers'];
const message = (more: Parameters<typeof fakeMessage>[0] = {}) => fakeMessage({ id: 'm', agentId: 'claude', status: 'completed', ...more });
const overview = { setup: SETUP, machines: [], waits: [], bytes: 0 };
const stateOf = (more: Partial<WorkspaceHereState> = {}): WorkspaceHereState => ({
  ...NO_WORKSPACE_HERE, online: true, overview, news: { machine: machine(), wait: null }, answers: { m: answered() }, tryAfter: 'm', lastAnswers: ['m'],
  switched: { isOn: true, knowsYou: false }, providers, ready: ['claude', 'grok', 'antigravity'], onGoBack: vi.fn(async () => ({ at: BACK_AT })), onToast: vi.fn(), load: vi.fn(async () => {}), ...more,
});
const BACK_AT = Date.now() - 60_000;
const show = (what: ReactElement, state: WorkspaceHereState) => act(async () => root.render(createElement(WorkspaceHere.Provider, { value: state }, what)));
const done = (more?: Parameters<typeof message>[0]) => createElement(WorkspaceDone, { message: message(more) });

describe('going back from an answer', () => {
  it('needs a second tap, and not one right after the first', async () => {
    const state = stateOf();
    await show(done(), state);
    await tap('Go back');
    const asked = place.querySelector('[role=group]')!;
    expect(asked.textContent).toContain('Go back to before this answer?');
    expect(document.activeElement).toBe(asked);
    expect(state.onGoBack).not.toHaveBeenCalled();
    // What it says can be from before a later answer.
    expect(state.load).toHaveBeenLastCalledWith('m');
    expect([button('Go back')!.disabled, button('Go back and try again')!.disabled, button('Not now')!.disabled]).toEqual([true, true, false]);
    await tap('Go back');
    expect(state.onGoBack).not.toHaveBeenCalled();
    await tapAfter('Go back');
    expect(vi.mocked(state.onGoBack).mock.calls).toEqual([['w', { to: 'm' }]]);
    expect(state.onToast).toHaveBeenLastCalledWith(sayWent({ to: 'm' }, { at: BACK_AT }));
  });

  it('“Not now” changes nothing, and the keyboard is where it was', async () => {
    const state = stateOf();
    await show(done(), state);
    await tap('Go back');
    await tap('Not now');
    await vi.waitFor(() => expect(document.activeElement).toBe(button('Go back')));
    expect(place.querySelector('[role=group]')).toBeNull();
    expect(state.onGoBack).not.toHaveBeenCalled();
  });

  it('says that it goes on, and loads the answer anew after it', async () => {
    let end!: (went: WentBack) => void;
    const onGoBack = vi.fn(() => new Promise<WentBack>((resolve) => (end = resolve)));
    const state = stateOf({ onGoBack });
    await show(done(), state);
    await tap('Go back');
    await tapAfter('Go back');
    const goes = place.querySelector('[role=status]')!;
    expect(goes.textContent).toBe('Going back…');
    expect(document.activeElement).toBe(goes);
    expect(button('Go back')).toBeUndefined();
    vi.mocked(state.load).mockClear();
    await act(async () => end({ at: BACK_AT }));
    expect(state.load).toHaveBeenCalledWith('m');
  });

  it('a refusal is said as the Mac says it, and the answer is loaded anew as well', async () => {
    const state = stateOf({ onGoBack: vi.fn(async () => NOT_BACK.gone) });
    await show(done(), state);
    await tap('Go back');
    vi.mocked(state.load).mockClear();
    await tapAfter('Go back');
    expect(state.onToast).toHaveBeenLastCalledWith(NOT_BACK.gone);
    expect(state.load).toHaveBeenCalledWith('m');
  });

  it('asks the question again only from its own button, and only where that is possible', async () => {
    const state = stateOf({ onGoBack: vi.fn(async () => ({ at: BACK_AT, run: null })) });
    await show(done(), state);
    await tap('Go back');
    await tapAfter('Go back and try again');
    expect(vi.mocked(state.onGoBack).mock.calls).toEqual([['w', { to: 'm', again: true }]]);
    expect(vi.mocked(state.onToast).mock.lastCall![0]).toContain('The question was not asked again. Send it once more.');
    await show(done(), stateOf({ answers: { m: answered({ back: { ...BACK, canTryAgain: false } as BackHere }) } }));
    await tap('Go back');
    expect(buttons()).not.toContain('Go back and try again');
  });

  it('says at once why it cannot be now, and asks nothing', async () => {
    for (const [now, words] of [['working', NOT_BACK.answers], ['off', NOT_BACK.off]] as const) {
      const state = stateOf({ news: { machine: machine(now), wait: null } });
      await show(done(), state);
      await tap('Go back');
      expect(state.onToast).toHaveBeenLastCalledWith(words);
      expect(place.querySelector('[role=group]')).toBeNull();
    }
  });

  it('is there at the newest answer that worked in the workspace, and nowhere else', async () => {
    const offers = async (more: Partial<WorkspaceHereState>) => {
      await show(done(), stateOf(more));
      return buttons().includes('Go back');
    };
    expect(await offers({})).toBe(true);
    // Another AI answered the same question after it, without a workspace.
    expect(await offers({ tryAfter: 'n', lastAnswers: ['n', 'm'], answers: { m: answered(), n: null } })).toBe(true);
    expect(await offers({ tryAfter: 'n', lastAnswers: ['n', 'm'], answers: { m: answered(), n: answered() } })).toBe(false);
    expect(await offers({ tryAfter: null, lastAnswers: [] })).toBe(false);
    expect(await offers({ answers: { m: answered({ back: undefined }) } })).toBe(false);
    expect(await offers({ news: { machine: null, wait: null } })).toBe(false);
  });

  it('without a way back the details say why', async () => {
    for (const why of ['no_room', 'too_large', 'failed', 'gone'] as const) {
      await show(done(), stateOf({ answers: { m: answered({ back: { why } }) } }));
      expect(place.querySelector('details')!.textContent).toContain(NO_WAY_BACK[why]);
      expect(buttons()).not.toContain('Go back');
    }
    await show(done(), stateOf({ answers: { m: answered({ back: { why: 'gone' }, takenBackAt: 1 }) } }));
    expect(place.textContent).not.toContain(NO_WAY_BACK.gone);
  });
});

describe('an answer that was taken back', () => {
  // Its way back is of no use any more, also if one came along.
  const taken = (more: Partial<MachineAnswer> = {}) => answered({ takenBackAt: 1, ...more });

  it('says so, and no other AI is offered to try what is not there any more', async () => {
    const film = fakeMade({ id: 'f', name: 'film.mp4', isHere: false });
    const answers = (more: Partial<MachineAnswer>) => ({ m: { ...taken({ made: [fakeMade(), film], moreMade: 3 }), ...more } });
    await show(done(), stateOf({ answers: { m: answered({ made: [fakeMade(), film], moreMade: 3 }) } }));
    expect(buttons().some((words) => /^Let .+ try it$/.test(words))).toBe(true);
    expect(place.querySelector('[aria-label="Save film.mp4"]')).not.toBeNull();
    expect(place.textContent).toContain('3 more');
    await show(done(), stateOf({ answers: answers({}) }));
    expect(buttons().filter((words) => /try it|Go back|Undo/.test(words))).toEqual([]);
    expect(place.textContent).toContain(TAKEN_BACK);
    // What came out of the workspace stays. What was only in it is gone.
    expect(place.querySelector('[aria-label="Save prices.pdf"]')).not.toBeNull();
    expect(place.querySelector('[aria-label="Save film.mp4"]')).toBeNull();
    expect(place.textContent).toContain('This file is not there any more.');
    expect(place.textContent).not.toContain('3 more');
  });

  it('can be undone only where the Mac says so, and after a second tap', async () => {
    await show(done(), stateOf({ answers: { m: taken() } }));
    expect(buttons()).not.toContain('Undo');
    const state = stateOf({ answers: { m: taken({ undo: { at: BACK_AT, answers: 2 } }) } });
    await show(done(), state);
    await tap('Undo');
    expect(place.querySelector('[role=group]')!.textContent).toContain('Undo going back?');
    await tap('Undo');
    expect(state.onGoBack).not.toHaveBeenCalled();
    await tapAfter('Undo');
    expect(vi.mocked(state.onGoBack).mock.calls).toEqual([['w', { undo: true }]]);
    expect(state.onToast).toHaveBeenLastCalledWith(sayWent({ undo: true }, { at: BACK_AT }));
  });

  it('also when it left nothing else to show', async () => {
    await show(done(), stateOf({ answers: { m: taken({ steps: [], made: [] }) } }));
    expect(place.textContent).toBe(TAKEN_BACK);
  });

  it('nothing goes on where a stopped answer was, and its files are not promised', async () => {
    const stopped = message({ status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: `You stopped the workspace. ${FILES_STAY}` });
    const box = createElement(WorkspaceEnded, { message: stopped, onRetry: () => {} });
    const with_ = (answer: MachineAnswer) => stateOf({ answers: { m: answer } });
    await show(box, with_(answered({ endedBy: 'stopped' })));
    expect(buttons()).toEqual(['Go on', 'Retry', 'Go back']);
    expect(place.textContent).toContain(FILES_STAY);
    await show(box, with_(taken({ endedBy: 'stopped' })));
    expect(buttons()).toEqual(['Retry']);
    expect(place.textContent).not.toContain(FILES_STAY);
    await show(box, with_(taken({ endedBy: 'time' })));
    expect(buttons()).toEqual(['Retry']);
    const again = createElement(StoppedBefore, { message: message({ id: 'n' }) });
    const tries = { triesAgain: { messageId: 'n', stopped: 'm' }, news: { machine: machine(), wait: null, project: shop() } };
    const steps = [fakeStep({ tool: 'workspace_run' })];
    await show(again, stateOf({ ...tries, answers: { m: answered({ steps }) } }));
    expect(place.textContent).toBe('What the stopped answer changed is still there.');
    await show(again, stateOf({ ...tries, answers: { m: taken({ steps }) } }));
    expect(place.textContent).toBe('');
  });

  it('is asked for again when somebody else went back, and after an own try', async () => {
    const load = vi.fn(async () => {});
    const at_ = (wentBackAt?: number, backs = 0) => stateOf({ load, backs, news: { machine: machine(), wait: null, ...(wentBackAt === undefined ? {} : { wentBackAt }) } });
    await show(done(), at_());
    expect(load).toHaveBeenCalledTimes(1);
    await show(done(), at_());
    expect(load).toHaveBeenCalledTimes(1);
    await show(done(), at_(5));
    expect(load).toHaveBeenCalledTimes(2);
    await show(done(), at_(5, 1));
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('an answer whose workspace is empty now', () => {
  const film = fakeMade({ id: 'f', name: 'film.mp4', isHere: false });
  const empty = { machine: { ...machine(), isEmpty: true as const }, wait: null };

  it('is asked for again, so that it offers no way back any more', async () => {
    const load = vi.fn(async () => {});
    await show(done(), stateOf({ load }));
    expect(load).toHaveBeenCalledTimes(1);
    await show(done(), stateOf({ load, news: empty }));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('offers nothing that was only in it', async () => {
    const answers = { m: answered({ made: [fakeMade(), film], moreMade: 3, back: undefined }) };
    await show(done(), stateOf({ answers }));
    expect(buttons().some((words) => /^Let .+ try it$/.test(words))).toBe(true);
    await show(done(), stateOf({ answers, news: empty }));
    expect(buttons().filter((words) => /try it/.test(words))).toEqual([]);
    expect(place.querySelector('[aria-label="Save prices.pdf"]')).not.toBeNull();
    expect(place.querySelector('[aria-label="Save film.mp4"]')).toBeNull();
    expect(place.textContent).toContain('This file is not there any more.');
    expect(place.textContent).not.toContain('3 more');
  });

  it('nor does one whose project was taken out, unless it made something else', async () => {
    const offers = async (state: ProjectHere['state'], made: MachineAnswer['made']) => {
      const answers = { m: answered({ made, project: { name: 'shop', files: 4, notes: [] } }) };
      await show(done(), stateOf({ answers, news: { machine: machine(), wait: null, project: shop({ state }) }, access: null }));
      return buttons().some((words) => /^Let .+ try it$/.test(words));
    };
    expect([await offers('in', []), await offers('out', []), await offers('out', [fakeMade()])]).toEqual([true, false, true]);
  });
});

describe('an answer that failed for another reason', () => {
  const card = (state: WorkspaceHereState, isInIt: boolean, onRetry?: () => void) => {
    const failed = message({ status: 'error', errorCode: 'PROVIDER_ERROR', errorDetail: 'It ended in the middle.' });
    const runs = { given: [], runs: new Set(isInIt ? [failed.runId!] : []), without: new Map() };
    return show(createElement(WorkspaceOfTurns.Provider, { value: runs }, createElement(MessageCard, { message: failed, onToast: () => {}, ...(onRetry ? { onRetry } : {}) })), state);
  };
  it('has the way back beside Retry, once', async () => {
    await card(stateOf(), true, () => {});
    expect(place.querySelector('.error-box-actions')!.textContent).toBe('RetryGo back');
    expect(buttons().filter((words) => words === 'Go back')).toHaveLength(1);
    await card(stateOf(), true);
    expect(place.querySelector('.error-box-actions')!.textContent).toBe('Go back');
  });
  it('is as it always was without a workspace', async () => {
    await card(stateOf(), false, () => {});
    expect(place.querySelector('.error-box-actions')!.textContent).toBe('Retry');
    await card(stateOf(), false);
    expect(place.querySelector('.error-box-actions')).toBeNull();
  });
});

describe('the moments on the page of a workspace', () => {
  const two = [moment({ to: 'b', title: 'Second', at: BACK_AT }), moment({ to: 'a', title: 'First', at: BACK_AT - 5 * 60_000 })];
  const list = (moments: Moments, after = vi.fn(async () => {}), isOff = false) => createElement(MomentList, { machine: machine(), moments, now: Date.now(), isOff, after });

  it('each has a way back of its own, which needs a second tap as well', async () => {
    const state = stateOf();
    const after = vi.fn(async () => {});
    await show(list(kept({ list: two }), after), state);
    expect([...place.querySelectorAll('button')].map((one) => one.getAttribute('aria-label'))).toEqual(['Go back: Before “Second”', 'Go back: Before “First”']);
    await tap('Go back');
    expect(place.querySelectorAll('[role=group]')).toHaveLength(1);
    expect(buttons()).not.toContain('Go back and try again');
    expect(state.onGoBack).not.toHaveBeenCalled();
    await tapAfter('Go back');
    expect(vi.mocked(state.onGoBack).mock.calls).toEqual([['w', { to: 'a' }]]);
    expect(after).toHaveBeenCalledTimes(2);
  });

  it('nothing can be tapped while something else goes on', async () => {
    await show(list(kept({ list: two, wentBackAt: 1, undo: { at: 1, answers: 0 } }), undefined, true), stateOf());
    expect([...place.querySelectorAll('button')].every((one) => one.disabled)).toBe(true);
  });

  it('says when the owner went back, and offers Undo only while there is one', async () => {
    await show(list(kept({ wentBackAt: BACK_AT })), stateOf());
    expect(place.textContent).toBe(sayWentBack(BACK_AT));
    await show(list(kept({ wentBackAt: BACK_AT, undo: { at: BACK_AT, answers: 0 } })), stateOf());
    expect(buttons()).toEqual(['Undo']);
    await show(list(kept()), stateOf());
    expect(place.textContent).toBe('');
  });

  const page = async (more: Partial<MachineDetail>) => {
    const fakes = new FakeMachines({ thread: fakeThread() }).switchOn({}, { id: 'w', ...more });
    vi.spyOn(machinesApi, 'detail').mockImplementation(async () => (fakes.answer('GET /api/machines/w') as { machine: MachineDetail }).machine);
    const nothing = () => {};
    // A new page each time, which asks the Mac anew.
    await show(createElement(WorkspacePage, {
      key: JSON.stringify(more),
      id: 'w', overview: fakes.overview, online: true, isShown: true, act: async () => null, onOpenFiles: nothing, onOpenThread: nothing, onThread: nothing, onGone: nothing, onToast: nothing,
    }), stateOf());
  };
  const unfold = () => act(async () => {
    const fold = [...place.querySelectorAll('details')].find((one) => one.textContent!.startsWith('Go back'))!;
    fold.open = true;
    fold.dispatchEvent(new Event('toggle'));
  });
  const about = ['take up to', 'to compare', 'At most 5 are kept, for at most 14 days. If room runs out, the oldest goes first.', 'do not go back. Start fresh.'];

  it('are there where the Mac can keep them, with what they take', async () => {
    await page({ moments: kept({ list: two, bytes: 2 * 1024 ** 3 }), project: shop() });
    await unfold();
    for (const words of about) expect(place.textContent).toContain(words);
    await tap('Start fresh');
    expect(place.querySelector('.second-tap')!.textContent).toContain('A new copy of “shop” goes in with your next question.');
    await tap('Not now');
    await tap('Delete');
    expect(place.querySelector('.second-tap')!.textContent).toContain('The copy of “shop” goes too.');
  });

  it('are not mentioned where the Mac keeps none', async () => {
    await page({});
    expect(place.textContent).toContain('On your Mac');
    for (const words of [...about, 'Go back']) expect(place.textContent).not.toContain(words);
    await page({ moments: kept() });
    expect([...place.querySelectorAll('summary')].map((one) => one.textContent)).toContain('Go backNothing yet');
    expect(place.textContent).not.toContain('take up to');
  });
});

describe('what the page keeps of it', () => {
  let state!: WorkspacesState;
  const Page = () => {
    state = useWorkspaces({ live: false, allowed: true, shown: false });
    return null;
  };

  it('what was asked before somebody went back does not count after it', async () => {
    await act(async () => root.render(createElement(Page)));
    const ends: ((answer: MachineAnswer) => void)[] = [];
    vi.spyOn(machinesApi, 'answer').mockImplementation(() => new Promise((resolve) => void ends.push(resolve)));
    const both = [state.load('m'), state.load('m')];
    await act(async () => {
      ends[1]!(answered({ back: undefined, takenBackAt: 7 }));
      await both[1];
      ends[0]!(answered());
      await both[0];
    });
    expect(state.answers.m).toMatchObject({ takenBackAt: 7 });
  });

  it('answers are asked for again after it worked and after it was refused', async () => {
    await act(async () => root.render(createElement(Page)));
    vi.spyOn(machinesApi, 'overview').mockResolvedValue(overview);
    const went = vi.spyOn(machinesApi, 'goBack').mockResolvedValueOnce({ at: 5 }).mockRejectedValueOnce(new Error(NOT_BACK.noRoom));
    let said: unknown;
    await act(async () => void (said = await state.goBack('w', { to: 'm' })));
    expect([said, state.backs]).toEqual([{ at: 5 }, 1]);
    await act(async () => void (said = await state.goBack('w', { undo: true })));
    expect([typeof said, state.backs]).toEqual(['string', 2]);
    expect(went.mock.calls).toEqual([['w', { to: 'm' }], ['w', { undo: true }]]);
  });

  it('when the Mac did not answer, nobody says that it did not work', async () => {
    await act(async () => root.render(createElement(Page)));
    vi.spyOn(machinesApi, 'overview').mockResolvedValue(overview);
    vi.spyOn(machinesApi, 'goBack').mockRejectedValueOnce(new ApiClientError({ code: 'NETWORK', message: 'Not reachable', retryable: true, status: 0 }));
    let said: unknown;
    await act(async () => void (said = await state.goBack('w', { to: 'm' })));
    expect([said, state.backs]).toEqual(['Your Mac did not answer, so it is not known whether this worked. It shows here once your Mac can be reached.', 1]);
  });
});
