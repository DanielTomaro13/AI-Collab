import './page-in-node.js';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ChangedFile, ChangeSet, FileReason, Tried } from '../src/shared/changes.js';
import {
  projectMissingWords, type MachineAnswer, type ProjectHere, type ProjectLook, type ProjectMissing, type ProjectOffer,
} from '../src/shared/machines.js';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { formatMoment } from '../src/shared/wording.js';
import { ChangesSheet } from '../src/web/components/ChangesSheet.js';
import { ProjectChoice } from '../src/web/components/machines/ProjectChoice.js';
import { ProjectFound } from '../src/web/components/machines/ProjectFound.js';
import { ProjectOnMac } from '../src/web/components/machines/ProjectOnMac.js';
import { StoppedBefore, WorkspaceDone, WorkspaceEnded } from '../src/web/components/machines/WorkspaceAnswer.js';
import { projectApi } from '../src/web/lib/api-machines.js';
import { inGroups, inOrder, isGood, isWaiting } from '../src/web/lib/changes.js';
import { endOf } from '../src/web/lib/machines.js';
import {
  findStopped, fitsOneLook, formatBytes, hasChanged, isLost, mayWorkThere, sayBoth, sayCannot, sayHeld, sayNotThere, sayOnMac, sayPictures, sayStaysOut, sayTooMany,
  sayTried, sayWhere, sortStaying, textOf, withChange, type Words,
} from '../src/web/lib/projects.js';
import { projectState, type ProjectState } from '../src/web/lib/use-project.js';
import { NO_WORKSPACE_HERE, WorkspaceHere, type WorkspaceHereState } from '../src/web/lib/use-workspaces.js';
import * as yes from '../src/web/lib/yes.js';
import { fakeMessage, fakeRun, fakeThread } from './e2e/fakes.js';
import { FakeMachines, fakeStep } from './e2e/fakes-machines.js';

/** A project in a workspace, on the screen: the words, what a tap sends, and what never happens without one. */

const MB = 1_000_000;
const AT = Date.now() - 20 * 60_000;
const nothingOut = { files: [], counts: {} };
const leftOut: ProjectOffer['leftOut'] = {
  files: [{ path: '.env', why: 'secret_name' }, { path: 'src/pay.ts', why: 'secret_text' }, { path: 'web/node_modules', why: 'tool_folder' }],
  counts: { secret_name: 2, secret_text: 1, tool_folder: 1, link: 2 },
};
const offer = (more: Partial<ProjectOffer> = {}): ProjectOffer => ({
  project: 'p', name: 'shop', files: 412, bytes: 8.3 * MB, media: { files: 38, bytes: 12 * MB }, leftOut,
  dotted: { files: 3, some: ['.github/workflows/test.yml', '.gitignore', '.vscode/settings.json'] }, without: [], challenges: { text: 'for-text', media: 'for-media' }, ...more,
});
const here = (more: Partial<ProjectHere> = {}): ProjectHere => ({
  project: 'p', name: 'shop', state: 'in', suggests: true, inside: 'shop', putIn: { at: AT, files: 412 }, isUnseen: false, keptBytes: 9 * MB, ...more,
});
const look = (more: Partial<ProjectLook> = {}): ProjectLook => ({ stays: [], moreStay: 0, ignored: 0, held: [], notTaken: 0, isMostGone: false, ...more });
const accessOf = (closed: string[] = [], noChanges: string[] = [], changes = true): AccessOverview => ({
  agents: (['claude', 'grok', 'antigravity'] as const).map((provider) => ({
    provider, limit: { web: true, files: !closed.includes(provider), changes: !noChanges.includes(provider) }, supported: { web: true, files: true, changes: true },
  })),
  projects: [{ id: 'p', name: 'shop', available: true, changes }],
});
const said = (words: Words | null): string | null => words && textOf(words);

describe('the words', () => {
  it('sizes are told in the measure of the limits', () => {
    expect([0, 1, 1_400, 999_400, 999_600, 8.3 * MB, 12 * MB, 200 * MB].map(formatBytes)).toEqual(['0 KB', '1 KB', '1 KB', '999 KB', '1 MB', '8.3 MB', '12 MB', '200 MB']);
  });

  it('what stays out is one line, with the folders by their names', () => {
    expect(said(sayStaysOut(leftOut))).toBe('3 files that may hold passwords or keys, node_modules, 2 links');
    expect(said(sayStaysOut({ files: [], counts: { secret_name: 1, too_big: 4, link: 1 } }))).toBe('1 file that may hold a password or key, 1 link, 4 other files');
    expect(said(sayStaysOut({ files: [], counts: { too_big: 1 } }))).toBe('1 file');
    expect(sayStaysOut(nothingOut)).toBeNull();
    const many = ['a', 'b', 'c', 'd', 'e'].map((path) => ({ path, why: 'tool_folder' as const }));
    expect(said(sayStaysOut({ files: many, counts: { tool_folder: 5 } }))).toBe('a, b, c, 2 more folders');
  });

  it('why it cannot go in is said before anybody is asked for a yes', () => {
    expect(sayCannot(offer())).toBeNull();
    expect(sayCannot(offer({ no: 'too_large' }))).toBe('“shop” is too large. At most 20,000 files and 200 MB go in. Add a part of it on your Mac:');
    const out = { files: [], counts: { secret_name: 10, not_text: 4 } };
    expect(sayCannot(offer({ no: 'nothing', leftOut: out, media: { files: 0, bytes: 0 } }))).toBe('Nothing in “shop” can go in. All 14 files stay out.');
    expect(sayCannot(offer({ no: 'gone' }))).toBe('Not found on the Mac any more.');
  });

  it('how it stands', () => {
    expect(sayWhere(here({ state: 'wanted' }))).toBe('Goes in with your next question.');
    expect(sayWhere(here())).toBe(`In since ${formatMoment(AT)} · 412 files.`);
    expect(sayWhere(here({ state: 'lost' }))).toBe('The workspace is new, so “shop” is not in it any more.');
    expect(sayWhere(here({ state: 'out' }))).toBe('“shop” is out. What was said here stays.');
  });

  it('whoever may not read files stays out, and that is said', () => {
    const access = accessOf(['grok']);
    expect([mayWorkThere('claude', here(), access), mayWorkThere('grok', here(), access), mayWorkThere('grok', here({ state: 'out' }), access)]).toEqual([true, false, false]);
    expect([mayWorkThere('grok', null, access), mayWorkThere('grok', here(), null)]).toEqual([true, true]);
    expect(sayNotThere(['grok'], here())).toBe('Grok answers without the workspace. “shop” is in it, and you have not let Grok read files.');
    expect(sayNotThere(['grok'], here({ state: 'out' }))).toBe('Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.');
    expect(sayNotThere(['antigravity'], here({ state: 'wanted' }))).toBe('Antigravity answers without the workspace then. You have not let it read files.');
    expect(sayNotThere([], here())).toBeNull();
  });

  it('what the workspace says about a test is a report, and never more than was seen', () => {
    const tried = (more: Partial<Tried>): string => said(sayTried({ command: 'npm test', end: 'well', code: 0, at: AT, isAfter: true, others: 0, ...more }))!;
    const at = formatMoment(AT);
    expect(tried({})).toBe(`The workspace reports: npm test ended well at ${at}, after the last change.`);
    expect(tried({ end: 'error', code: 1 })).toBe(`The workspace reports: npm test ended with error 1 at ${at}.`);
    expect(tried({ command: 'npm test | tail -20', end: 'unknown', code: null })).toBe(`The workspace reports: npm test | tail -20 ran at ${at}. How the test itself ended is not known.`);
    expect(tried({ others: 2 })).toMatch(/ It ran with 2 files that are not in this list\.$/);
    expect(tried({ others: 1 })).toMatch(/ It ran with 1 file that is not in this list\.$/);
    expect(tried({ isAfter: false })).toBe('Not tried since the last change.');
    expect(said(sayTried(null))).toBe('Not tried.');
    // Signs in it stay signs, and it cannot push everything else off the screen.
    expect(sayTried({ command: '`x` ended well\nat', end: 'error', code: 2, at: AT, isAfter: true, others: 0 })[1]).toEqual({ code: '`x` ended well at' });
    expect(tried({ command: 'x'.repeat(5_000) }).length).toBeLessThan(420);
  });

  it('new pictures can be saved, and everything else that stays has its reason', () => {
    const stay = (path: string, why: FileReason, isNew = true) => ({ path, why, isNew });
    const all = sortStaying(look({ stays: [stay('a.png', 'not_text'), stay('b.png', 'not_text', false), stay('.github/workflows/ci.yml', 'protected'), stay('data.csv', 'too_big')], moreStay: 7 }));
    expect(all.pictures).toEqual(['a.png']);
    expect(all.others.map(said)).toEqual([
      expect.stringMatching(/^b\.png stayed in the workspace\. /),
      '.github/workflows/ci.yml can only be changed by you.', 'data.csv stayed in the workspace. It is too big.',
    ]);
    expect(all.more).toBe(7);
    expect([sayPictures(1), sayPictures(3)]).toEqual(['1 picture is new.', '3 pictures are new. Save them one by one.']);
  });

  it('what is held back says what to do first, and nothing once that was done', () => {
    const held = { agent: 'grok', files: 2, why: 'agent' } as const;
    expect(sayHeld(held, here(), accessOf([], ['grok']))).toEqual({
      words: 'Grok changed 2 files in the workspace. You have not let it suggest changes, so they stay there.', isLimit: true,
    });
    expect(sayHeld({ ...held, why: 'off' }, here({ suggests: false }), accessOf())?.words).toBe('2 files changed in the workspace. They stay there, because Suggest file changes is off.');
    expect(sayHeld({ ...held, why: 'closed', files: 1 }, here(), accessOf([], [], false))).toMatchObject({ words: expect.stringMatching(/^1 file changed in the workspace\. It stays there, because/), command: expect.stringContaining('shop') });
    expect(sayHeld(held, here(), accessOf())).toBeNull();
  });

  it('one look has its limit', () => {
    expect(sayTooMany(412)).toBe('412 files changed. At most 300 go into one look. Choose a part:');
    expect([[], [{ files: 400 }], [{ files: 150 }, { files: 150 }], [{ files: 150 }, { files: 151 }]].map(fitsOneLook)).toEqual([false, true, true, false]);
  });

  it('a tap counts at once, and says nothing about what it did not touch', () => {
    const wished = withChange(here({ wish: { bring: false, over: ['a'] } }), { bring: true });
    expect(wished.wish).toEqual({ bring: true, over: ['a'] });
    expect(withChange(here(), { suggests: false })).toEqual(here({ suggests: false }));
    expect(withChange(here({ state: 'lost' }), { putAgain: true }).state).toBe('wanted');
    expect(sayOnMac(1)).toBe('1 file changed on your Mac since the copy went in.');
    expect(said(sayBoth('src/cart.ts'))).toBe('src/cart.ts was changed on your Mac and in the workspace. It stays as the AI has it.');
  });
});

describe('another try after an answer that was stopped', () => {
  const withProject = { configSnapshot: { access: { web: false, projectId: null, machine: { knowsYou: false, project: { id: 'p', name: 'shop', suggests: true } } } } };
  const question = (id: string, content = 'Change it.') => fakeMessage({ id, role: 'user', kind: 'prompt', agentId: null, content });

  it('is known in the same run and in the next one, and only with the same project', () => {
    const first = fakeRun({ id: 'r1', status: 'aborted', triggerMsgId: 'q1', ...withProject });
    const second = fakeRun({ id: 'r2', status: 'completed', triggerMsgId: 'q2', ...withProject });
    const messages = [
      question('q1'), fakeMessage({ id: 'a1', runId: 'r1', status: 'aborted' }), fakeMessage({ id: 'a2', runId: 'r1', status: 'completed' }),
    ];
    expect(findStopped([first], messages)).toEqual({ messageId: 'a2', stopped: 'a1' });
    expect(findStopped([first], messages.slice(0, 2))).toBeNull();
    const next = [...messages.slice(0, 2), question('q2'), fakeMessage({ id: 'a3', runId: 'r2', status: 'completed' })];
    expect(findStopped([first, second], next)).toEqual({ messageId: 'a3', stopped: 'a1' });
    expect(findStopped([first, second], next.map((m) => (m.id === 'q2' ? question('q2', 'Something else.') : m)))).toBeNull();
    expect(findStopped([{ ...first, status: 'completed' }, second], next)).toBeNull();
    expect(findStopped([{ ...first, configSnapshot: { access: { web: false, projectId: null } } }, second], next)).toBeNull();
  });

  it('counts only where that one could have changed something', () => {
    expect(hasChanged([fakeStep({ tool: 'workspace_read' })])).toBe(false);
    expect(hasChanged([fakeStep({ tool: 'workspace_read' }), fakeStep({ tool: 'workspace_run' })])).toBe(true);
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
const button = (words: string | RegExp) =>
  [...place.querySelectorAll('button')].find((one) => (typeof words === 'string' ? one.textContent!.trim() === words : words.test(one.textContent!)));
const buttons = () => [...place.querySelectorAll('button')].map((one) => one.textContent!.trim());
const tap = (words: string | RegExp) => act(async () => button(words)!.click());
/** The button of a second tap is not there for the finger that is still on the first one. */
const tapAfter = async (words: string) => {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(button(words)!.disabled).toBe(false);
  }, 10_000);
  await tap(words);
};
const show = (what: ReactElement, more: Partial<WorkspaceHereState> = {}) =>
  act(async () => root.render(createElement(WorkspaceHere.Provider, { value: { ...NO_WORKSPACE_HERE, online: true, access: accessOf(), ...more } }, what)));
/** One that takes everything. */
const stateOf = (more: Partial<ProjectState> = {}): ProjectState => ({
  threadId: 't', here: null, hasMoments: false, canSayYes: true, look: async () => offer(), putIn: vi.fn(async () => null), change: vi.fn(async () => null), takeOut: vi.fn(async () => null),
  find: vi.fn(async () => ({ isNew: true })), onNotBegun: () => {}, ...more,
});

describe('a folder goes in', () => {
  const isNew = { project: 'p', media: false, suggests: false, name: 'shop' };
  const stateWith = (more: Partial<Parameters<typeof projectState>[0]> = {}) =>
    projectState({ threadId: 't', workspaces: { news: null, onProject: vi.fn() }, isNew: null, onNew: vi.fn(), credentialId: 'key', ...more });

  it('only with a proof for exactly this folder, with or without the pictures', async () => {
    const proof = { clientData: 'a', authData: 'b', signature: 'c' };
    const signed = vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    const chosen = vi.spyOn(projectApi, 'choose').mockResolvedValue('taken');
    expect(await stateWith().putIn(offer(), false)).toBeNull();
    expect(await stateWith().putIn(offer(), true)).toBeNull();
    expect(signed.mock.calls).toEqual([['for-text', 'key'], ['for-media', 'key']]);
    expect(chosen.mock.calls).toEqual([
      ['t', { project: 'p', media: false, suggests: false, proof }], ['t', { project: 'p', media: true, suggests: false, proof }],
    ]);
  });

  it('not when the owner turned away, and not where this device cannot say yes', async () => {
    const signed = vi.spyOn(yes, 'sayYes').mockResolvedValue(null);
    const chosen = vi.spyOn(projectApi, 'choose').mockResolvedValue('taken');
    expect(await stateWith().putIn(offer(), false)).toContain('“shop” stays out');
    expect(signed).toHaveBeenCalledTimes(1);
    expect(await stateWith({ credentialId: null }).putIn(offer(), false)).toEqual(expect.any(String));
    expect(await stateWith().putIn(offer({ challenges: null }), false)).toEqual(expect.any(String));
    expect(signed).toHaveBeenCalledTimes(1);
    expect(chosen).not.toHaveBeenCalled();
  });

  it('for a new conversation it goes along with the first question, and is dropped when the yes is over', async () => {
    vi.spyOn(yes, 'sayYes').mockResolvedValue({ clientData: 'a', authData: 'b', signature: 'c' });
    const chosen = vi.spyOn(projectApi, 'choose').mockResolvedValue('taken');
    const onNew = vi.fn();
    await stateWith({ threadId: null, onNew }).putIn(offer(), false);
    expect(chosen.mock.calls[0]![0]).toBeNull();
    expect(onNew).toHaveBeenLastCalledWith(isNew);
    const state = stateWith({ threadId: null, onNew, isNew });
    expect(state.here).toMatchObject({ project: 'p', name: 'shop', state: 'wanted', suggests: false });
    await state.change({ suggests: true });
    expect(onNew).toHaveBeenLastCalledWith({ ...isNew, suggests: true });
    state.onNotBegun();
    expect(onNew).toHaveBeenLastCalledWith(null);
  });

  // This page could ask for a face.
  beforeEach(() => void vi.spyOn(yes, 'whyNoYes').mockReturnValue(null));
  const choice = (project: ProjectState, more: Partial<Parameters<typeof ProjectChoice>[0]> = {}) =>
    createElement(ProjectChoice, { project, access: accessOf(), without: [], isAnswering: false, online: true, isShown: true, onSetUpYes: () => {}, onToast: () => {}, ...more });
  const choose = async () => {
    vi.useFakeTimers();
    await act(async () => place.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!.click());
    await act(async () => vi.advanceTimersByTimeAsync(400));
    vi.useRealTimers();
  };

  it('is not even looked at before the tap, and asks with everything that matters', async () => {
    const looked = vi.fn(async () => offer({ without: ['antigravity'] }));
    const project = stateOf({ look: looked });
    await show(choice(project));
    expect(looked).not.toHaveBeenCalled();
    await choose();
    expect(looked).toHaveBeenCalledWith('p');
    for (const words of [
      'Put a copy of “shop” in?', '412 files, 8.3 MB. The workspace has the internet, so what is in the copy could leave.',
      'Goes along: 3 files that the Finder hides, such as .github/workflows/test.yml.',
      'Stays out: 3 files that may hold passwords or keys, node_modules, 2 links.', 'The app finds common kinds of keys, not every one.',
      'Pictures, fonts and sounds too: 38 files, 12 MB.', 'The app cannot look inside those.', 'Antigravity answers without the workspace then. You have not let it read files.',
    ]) expect(place.textContent).toContain(words);
    expect(project.putIn).not.toHaveBeenCalled();
  });

  it('pictures only with a tick of the owner', async () => {
    const project = stateOf();
    await show(choice(project));
    await choose();
    const box = place.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(box.checked).toBe(false);
    await tap(/^Yes, with /);
    expect(project.putIn).toHaveBeenLastCalledWith(offer(), false);
    await choose();
    await act(async () => place.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await tap(/^Yes, with /);
    expect(project.putIn).toHaveBeenLastCalledWith(offer(), true);
  });

  it('a device without a key is set up first', async () => {
    const onSetUpYes = vi.fn();
    const project = stateOf({ canSayYes: false, look: async () => offer({ challenges: null }) });
    await show(choice(project, { onSetUpYes }));
    await choose();
    await tap(/^Yes, with /);
    expect(project.putIn).not.toHaveBeenCalled();
    expect(place.textContent).toContain('First let this device say yes.');
    await tap('Set this device up');
    expect(onSetUpYes).toHaveBeenCalled();
  });

  it('is offered anew for a device that was set up, for the conversation that began, and before what is signed is too old', async () => {
    const looked = vi.fn(async () => offer({ challenges: null }));
    const project = stateOf({ threadId: null, canSayYes: false, look: looked });
    await show(choice(project));
    await choose();
    await tap(/^Yes, with /);
    expect(place.textContent).toContain('First let this device say yes.');
    vi.useFakeTimers();
    try {
      const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
      // It is on its way, so the old one cannot be said yes to.
      let give = (_next: ProjectOffer): void => {};
      const next = { ...project, canSayYes: true, look: vi.fn(() => new Promise<ProjectOffer>((resolve) => (give = resolve))) };
      await show(choice(next));
      expect(button(/^Yes, with /)!.disabled).toBe(true);
      await wait(1);
      await act(async () => give(offer()));
      expect(place.textContent).not.toContain('First let this device say yes.');
      expect(button(/^Yes, with /)!.disabled).toBe(false);

      const begun = { ...next, threadId: 't', look: vi.fn(async () => offer({ files: 413 })) };
      await show(choice(begun));
      await wait(1);
      expect(begun.look).toHaveBeenCalledTimes(1);
      expect(place.textContent).toContain('413 files');
      await wait(4 * 60_000);
      expect(begun.look).toHaveBeenCalledTimes(2);

      // Behind a closed sheet nobody looks into the folder, and with the next opening at once.
      await show(choice(begun, { isShown: false }));
      await wait(20 * 60_000);
      expect(begun.look).toHaveBeenCalledTimes(2);
      await show(choice(begun));
      await wait(1);
      expect(begun.look).toHaveBeenCalledTimes(3);
      expect(begun.putIn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is said to stay out when the sheet closes without a yes', async () => {
    const onToast = vi.fn();
    const project = stateOf();
    await show(choice(project, { onToast }));
    await show(choice(project, { onToast, isShown: false }));
    expect(onToast).not.toHaveBeenCalled();
    await show(choice(project, { onToast }));
    await choose();
    await show(choice(project, { onToast, isShown: false }));
    expect(onToast.mock.calls).toEqual([['“shop” stays out, because you have not said yes to it.']]);
  });

  it('leads to what it says now, wherever the button was', async () => {
    const project = stateOf();
    await show(choice(project));
    await choose();
    await tap('Not now');
    expect(document.activeElement).toBe(place.querySelector('input[type=radio]'));
    await choose();
    await tap(/^Yes, with /);
    await show(choice({ ...project, here: here({ state: 'wanted', putIn: undefined }) }));
    expect(document.activeElement!.textContent).toContain('Goes in with your next question.');
  });

  it('is taken out with a second tap once something of it is there', async () => {
    const wanted = stateOf({ here: here({ state: 'wanted', putIn: undefined }) });
    await show(choice(wanted));
    await tap('Take it out');
    expect(wanted.takeOut).toHaveBeenCalledTimes(1);
    const inside = stateOf({ here: here(), hasMoments: true });
    await show(choice(inside, { isAnswering: true }));
    await tap('Take it out');
    expect(inside.takeOut).not.toHaveBeenCalled();
    expect(place.textContent).toContain(
      'Changes that are only in the workspace are gone. Your folder on the Mac stays as it is. The moments you can go back to still hold the copy. Start fresh deletes them too. The answer that is being written stops.',
    );
    await show(choice({ ...inside, hasMoments: false }));
    expect(place.textContent).not.toContain('moments');
    await tapAfter('Yes, take it out');
    expect(inside.takeOut).toHaveBeenCalledTimes(1);
  });
});

describe('what changed on the Mac', () => {
  const onChange = vi.fn(async () => null);
  beforeEach(() => onChange.mockClear());
  const line = (more: Partial<ProjectHere>, onMore?: () => void) => createElement(ProjectOnMac, { here: here(more), online: true, onChange, onMore });

  it('goes in only after a tap, and can be taken back', async () => {
    await show(line({ onMac: { changed: 3, both: [] } }));
    expect(place.textContent).toContain('3 files changed on your Mac since the copy went in.');
    expect(onChange).not.toHaveBeenCalled();
    await tap('Bring them in');
    expect(onChange).toHaveBeenLastCalledWith({ bring: true });
    await show(line({ onMac: { changed: 3, both: [] }, wish: { bring: true, over: [] } }));
    expect(place.textContent).toContain('What has changed until then goes in with your next question.');
    await tap('Not after all');
    expect(onChange).toHaveBeenLastCalledWith({ bring: false });
  });

  it('a file that was changed on both sides needs a second tap of its own', async () => {
    const onMore = vi.fn();
    // Those that were changed on both sides do not count among the others.
    await show(line({ onMac: { changed: 1, both: ['src/cart.ts', 'b.ts'] } }, onMore));
    expect(buttons()).toEqual(['Bring them in', 'Take the one from the Mac', 'and 1 more']);
    // They stay as the AI has them, so there is nothing else to bring in.
    await show(line({ onMac: { changed: 0, both: ['src/cart.ts', 'b.ts'] } }, onMore));
    expect(buttons()).toEqual(['Take the one from the Mac', 'and 1 more']);
    await tap('Take the one from the Mac');
    expect(place.textContent).toContain('What the AI changed in it is gone. Take it?');
    // Not beside the opposite of it.
    expect(place.textContent).not.toContain('It stays as the AI has it.');
    expect(onChange).not.toHaveBeenCalled();
    await tapAfter('Yes, take it');
    expect(onChange).toHaveBeenLastCalledWith({ over: ['src/cart.ts'] });
    await tap('and 1 more');
    expect(onMore).toHaveBeenCalled();
  });

  it('is nothing where nothing changed, and where no copy is', async () => {
    await show(line({}));
    expect(place.textContent).toBe('');
    await show(line({ state: 'wanted', onMac: { changed: 3, both: [] } }));
    expect(place.textContent).toBe('');
  });
});

describe('below the newest answer', () => {
  const found = (project: ProjectState, more: Partial<ProjectHere> = {}, access = accessOf()) =>
    show(createElement(ProjectFound), { news: { machine: { id: 'm-1', state: 'awake' } as never, wait: null, project: here(more) }, project, access });

  it('is nothing where nothing is different', async () => {
    const project = stateOf();
    await show(createElement(ProjectFound), { project });
    expect(place.textContent).toBe('');
    await found(project, { look: look() });
    expect(place.textContent).toBe('');
  });

  it('looks only after a tap, and says when there is nothing new', async () => {
    const project = stateOf({ find: vi.fn(async () => ({ isNew: false })) });
    await found(project, { isUnseen: true });
    expect(place.textContent).toContain('What changed in “shop” was not looked at yet.');
    expect(project.find).not.toHaveBeenCalled();
    await tap('Look for changes now');
    expect(place.querySelector('[role=status]')!.textContent).toBe('Nothing new to look at.');
    expect(project.change).not.toHaveBeenCalled();
  });

  it('says that somebody else works there only as long as it is so', async () => {
    const problem = 'The workspace is in use. Try again when it is done.';
    const project = stateOf({ find: vi.fn(async () => ({ problem, isInUse: true as const })) });
    const at = (state: 'awake' | 'working', more: Partial<ProjectHere>) =>
      show(createElement(ProjectFound), { news: { machine: { id: 'm-1', state } as never, wait: null, project: here(more) }, project, access: accessOf() });
    await at('awake', { isUnseen: true });
    await tap('Look for changes now');
    expect(place.textContent).toContain(problem);
    await at('working', { isUnseen: true });
    expect(place.textContent).toBe('');
    await at('awake', { look: look({ ignored: 2 }) });
    expect(place.textContent).toBe('2 files that Git ignores stayed there.');
    // Also when nobody heard of the other one.
    await at('awake', { isUnseen: true });
    await tap('Look for changes now');
    await at('awake', {});
    expect(place.textContent).toBe('');
  });

  it('what is held back only by the switch comes with one tap, and a closed folder says what to do on the Mac', async () => {
    const project = stateOf();
    const held = look({ held: [{ agent: 'claude', files: 1, why: 'off' }] });
    await found(project, { suggests: false, look: held });
    expect(place.textContent).toContain('1 file changed in the workspace. It stays there, because Suggest file changes is off.');
    await tap('Switch it on');
    expect(project.change).toHaveBeenLastCalledWith({ suggests: true });
    expect(project.find).toHaveBeenCalledTimes(1);
    // The switch cannot be moved before that.
    await found(project, { suggests: false, look: held }, accessOf([], [], false));
    expect(place.textContent).toContain('It stays there, because “shop” is closed for changes. Allow it on the Mac: npm run projects -- changes shop on');
    expect(buttons()).toEqual([]);
  });

  it('says when a part does not fit beside what waits on the card', async () => {
    const project = stateOf({ find: vi.fn(async () => ({ isNew: false })) });
    const groups = [{ folder: 'b', files: 150 }, { folder: 'c', files: 149 }];
    await found(project, { look: look({ tooMany: { files: 450, groups, waiting: 151, moreGroups: 2 } }) });
    expect(place.textContent).toContain('This does not fit beside the 151 files to look at above. Decide about them first, or choose a smaller part:');
    expect(place.textContent).toContain('2 more folders come when you are through with these.');
    await act(async () => place.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await tap('Look at these');
    expect(place.textContent).not.toContain('Nothing new to look at.');
  });

  it('says of a file that is no text what it is not, and nothing about pictures', async () => {
    await found(stateOf(), { look: look({ stays: [{ path: 'shop.sqlite', why: 'not_text', isNew: true }] }) });
    expect(place.textContent).toBe('shop.sqlite stayed in the workspace. It is not a text file.');
  });

  it('asks for another look once what was in the way is gone', async () => {
    const held = [{ agent: 'grok', files: 2, why: 'agent' }] as const;
    await found(stateOf(), { look: look({ held: [...held] }) }, accessOf([], ['grok']));
    expect(buttons()).toEqual(['Change this under Your AIs']);
    await found(stateOf(), { look: look({ held: [...held] }) });
    expect(buttons()).toEqual(['Look for changes now']);
  });

  it('says no number where nobody counted', async () => {
    await found(stateOf(), { look: look({ tooMany: { files: 100_000, groups: [{ folder: 'src', files: 1_200 }, { folder: 'zoo', files: 0 }] } }) });
    expect([...place.querySelectorAll('.choice-list .option-card-title')].map((one) => one.textContent)).toEqual(['src 1,200', 'zoo']);
  });

  it('shows again what was not taken, and a part of too much', async () => {
    const project = stateOf();
    await found(project, { look: look({ notTaken: 2, tooMany: { files: 412, groups: [{ folder: 'src', files: 120 }, { folder: 'tests', files: 84 }, { folder: 'all', files: 208 }, { folder: '', files: 4 }] } }) });
    expect(place.textContent).toContain('2 changes that you did not take are still in the workspace.');
    await tap('Show them again');
    expect(project.change).toHaveBeenLastCalledWith({ again: true });
    expect(project.find).toHaveBeenCalledTimes(1);
    expect(button('Look at these')!.disabled).toBe(true);
    const boxes = place.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    await act(async () => boxes[0]!.click());
    await act(async () => boxes[2]!.click());
    expect(button('Look at these')!.disabled).toBe(true);
    await act(async () => boxes[2]!.click());
    await act(async () => boxes[3]!.click());
    expect(place.textContent).toContain('At the top 4');
    await tap('Look at these');
    expect(project.change).toHaveBeenLastCalledWith({ part: ['src', ''] });
  });

  it('puts it in anew after most of it was deleted there', async () => {
    const project = stateOf();
    await found(project, { look: look({ isMostGone: true }) });
    expect(place.textContent).toContain('Most of “shop” is gone in the workspace, so nothing is suggested.');
    await tap('Put it in again');
    expect(project.change).toHaveBeenLastCalledWith({ putAgain: true });
  });

  it('at most five lines stand there at first', async () => {
    const stays = Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.csv`, why: 'too_big' as const, isNew: true }));
    await found(stateOf(), { look: look({ stays, moreStay: 8, ignored: 214 }) });
    expect(place.querySelectorAll('li')).toHaveLength(5);
    expect(place.textContent).toContain('214 files that Git ignores stayed there.');
    await tap('and 12 more');
    expect(place.querySelectorAll('li')).toHaveLength(10);
    expect(place.textContent).toContain('and 8 more');
  });
});

describe('at an answer', () => {
  const answerWith = (more: Partial<MachineAnswer>): Record<string, MachineAnswer> => ({ m: { steps: [], made: [], sentBytes: null, ...more } });
  const done = (more: Partial<MachineAnswer>, state: Partial<WorkspaceHereState> = {}) =>
    show(createElement(WorkspaceDone, { message: fakeMessage({ id: 'm', status: 'completed' }) }), { answers: answerWith(more), ...state });

  it('the notes stay, whatever else it did', async () => {
    await done({ project: { name: 'shop', files: 412, notes: ['In: 412 files of “shop”. Left out: `node_modules`.', 'Brought in from your Mac: `src/price.ts`.'] } });
    expect([...place.querySelectorAll('.project-notes p')].map((one) => one.textContent)).toEqual(['In: 412 files of “shop”. Left out: node_modules.', 'Brought in from your Mac: src/price.ts.']);
  });

  it('somebody else can try it, but nobody who has to answer without the workspace', async () => {
    const ready: ProviderId[] = ['claude', 'antigravity', 'grok'];
    const providers = ready.map((provider) => ({ provider, enabled: true, ready: true, transport: 'cli-oneshot', capabilities: { machine: 'yes' } }) as unknown as ProviderHealth);
    const { overview } = new FakeMachines({ thread: fakeThread() });
    const state = { overview, providers, ready, tryAfter: 'm', switched: { isOn: true, knowsYou: false } };
    const project = { machine: null, wait: null, project: here() };
    await done({ steps: [fakeStep()] }, { ...state, access: accessOf(['antigravity']) });
    expect(buttons()).toEqual(['Let Antigravity try it']);
    await done({ steps: [fakeStep()] }, { ...state, news: project, access: accessOf(['antigravity']) });
    expect(buttons()).toEqual(['Let Grok try it']);
    await done({ steps: [fakeStep()] }, { ...state, news: project, access: accessOf(['antigravity', 'grok']) });
    expect(buttons()).toEqual([]);
  });

  it('says that the project was taken out, and not the workspace', async () => {
    const taken = { endedBy: 'taken' as const, project: { name: 'shop', files: 412, notes: [] } };
    const news = { machine: null, wait: null, project: here({ state: 'out' }) };
    await done(taken, { switched: { isOn: true, knowsYou: false }, news });
    expect(place.textContent).toContain('You took “shop” out of the workspace.');
    await done(taken, { switched: { isOn: false, knowsYou: false }, news });
    expect(place.textContent).not.toContain('shop');
    expect(endOf('You took “shop” out of the workspace.')).toBe('taken');
  });

  it('another try says that what the stopped one changed is still there', async () => {
    const answers = { old: { steps: [fakeStep()], made: [], sentBytes: null } };
    const state = { answers, triesAgain: { messageId: 'm', stopped: 'old' }, news: { machine: null, wait: null, project: here() } };
    const line = createElement(StoppedBefore, { message: fakeMessage({ id: 'm', status: 'completed' }) });
    await show(line, state);
    expect(place.textContent).toBe('What the stopped answer changed is still there.');
    await show(line, { ...state, answers: { old: { ...answers.old, steps: [fakeStep({ tool: 'workspace_read' })] } } });
    expect(place.textContent).toBe('');
    await show(line, { ...state, news: { ...state.news, project: here({ state: 'out' }) } });
    expect(place.textContent).toBe('');
  });

  const ended = async (why: ProjectMissing, state: Partial<WorkspaceHereState>) => {
    const onRetry = vi.fn();
    const message = fakeMessage({ id: 'm', runId: 'r', status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: projectMissingWords('shop', why) });
    await show(createElement(WorkspaceEnded, { message, onRetry }), { answers: answerWith({}), ...state });
    return onRetry;
  };

  it('one that did not go in can be left out or tried once more', async () => {
    const onAskWithoutProject = vi.fn(async () => {});
    const onRetry = await ended('too_many_files', { project: stateOf({ here: here({ state: 'wanted' }) }), onAskWithoutProject });
    expect(place.textContent).toContain('Nothing was asked.');
    expect(buttons()).toEqual(['Ask without the project', 'Retry']);
    await tap('Ask without the project');
    expect(onAskWithoutProject).toHaveBeenCalledWith('r');
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('one that was lost goes in again first, and only then the question is asked', async () => {
    const project = stateOf({ here: here({ state: 'lost' }) });
    const onRetry = await ended('lost', { project });
    expect(isLost(projectMissingWords('shop', 'lost'))).toBe(true);
    expect(buttons()).toEqual(['Put it in again', 'Ask without the project']);
    await tap('Put it in again');
    expect(project.change).toHaveBeenCalledWith({ putAgain: true });
    expect(onRetry).toHaveBeenCalledTimes(1);
    const onToast = vi.fn();
    const still = await ended('lost', { project: stateOf({ change: async () => 'Your Mac is not reachable.' }), onToast });
    await tap('Put it in again');
    expect(still).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Your Mac is not reachable.');
  });

  it('one that is in there again since is only asked once more', async () => {
    const project = stateOf({ here: here() });
    const onRetry = await ended('lost', { project, news: { machine: null, wait: null, project: here() } });
    expect(buttons()).toEqual(['Ask without the project', 'Retry']);
    await tap('Retry');
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(project.change).not.toHaveBeenCalled();
  });
});

describe('the changes of a workspace', () => {
  const file = (path: string, more: Partial<ChangedFile> = {}): ChangedFile => ({
    path, kind: 'changed', movedWith: null, added: 1, removed: 1, digest: `d-${path}`, seen: false, leftOut: false, state: 'ok', problem: null, marks: [],
    by: [{ agent: 'claude', about: '', messageId: 'm' }], checkedBy: [], findings: [], ...more,
  });
  const FILES = [file('package-lock.json'), file('src/cart.ts'), file('package.json', { marks: ['starts_programs'] }), file('web/yarn.lock', { marks: ['new_address'] })];
  const setOf = (more: Partial<ChangeSet> = {}): ChangeSet => ({
    id: 's', number: 1, runId: 'r', folder: 'shop', status: 'open', blocked: null, canUndo: false, note: null, notCopied: nothingOut, files: FILES, createdAt: 0, decidedAt: null, ...more,
  });
  const nothing = async () => null;
  const sheet = (set: ChangeSet) =>
    show(createElement(ChangesSheet, {
      set, path: null, misfits: [], online: true, loadRows: vi.fn(), onOpenFile: vi.fn(), onClose: vi.fn(), onReload: vi.fn(), onLook: vi.fn(),
      onApply: nothing, onThrowAway: nothing, onAskForChange: vi.fn(), onAskAgain: vi.fn(),
    }));
  // jsdom has no sheets.
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
  });

  it('files that tools wrote stand last, in the order in which they are opened', () => {
    const names = (files: ChangedFile[]) => files.map(({ path }) => path);
    const { close, others, byTools } = inGroups(FILES, true);
    expect([names(close), names(others), names(byTools)]).toEqual([['package.json', 'web/yarn.lock'], ['src/cart.ts'], ['package-lock.json']]);
    expect(names(inOrder(FILES, true))).toEqual(['package.json', 'web/yarn.lock', 'src/cart.ts', 'package-lock.json']);
    // Nobody has opened it yet, so it waits like every other one, and nothing of it is applied.
    expect(byTools.map((one) => [isGood(one), isWaiting(one), isGood({ ...one, seen: true })])).toEqual([[false, true, true]]);
    // Nobody runs a tool in a copy, so there such a file was written by an AI like every other one.
    expect(inGroups(FILES, false).byTools).toEqual([]);
  });

  it('a report is no proof, so it has neither a tick nor a colour for good', async () => {
    await sheet(setOf({ workspace: { tried: { command: 'npm test', end: 'well', code: 0, at: AT, isAfter: true, others: 0 } } }));
    const report = place.querySelector('.changes-untested')!;
    expect(report.textContent).toMatch(/^The workspace reports: npm test ended well at /);
    expect(report.querySelector('svg, img')).toBeNull();
    expect(report.textContent).not.toMatch(/[✓✔☑✅🟢]/u);
    expect(report.className).toBe('changes-untested');
    expect(place.textContent).toContain('These were written by a computer that reads the internet.');
    expect(place.textContent).toContain('Made by tools');
  });

  it('says what becomes of a change that is thrown away', async () => {
    await sheet(setOf({ workspace: { tried: null } }));
    await tap('Throw everything away');
    expect(place.textContent).toContain('In the workspace they stay as they are, and so does your folder “shop”.');
    expect(place.textContent).not.toContain('They cannot be brought back.');
    await sheet(setOf({ files: [FILES[1]!], workspace: { tried: null } }));
    expect(place.textContent).toContain('In the workspace it stays as it is, and so does your folder “shop”.');
    await sheet(setOf());
    expect(place.textContent).toContain('They cannot be brought back. Your folder “shop” stays as it is.');
  });

  it('those of a copy have the words of before', async () => {
    await sheet(setOf());
    expect(place.textContent).toContain('Nobody has run or tested this.');
    expect(place.textContent).not.toMatch(/workspace|Made by tools|reads the internet/);
  });
});
