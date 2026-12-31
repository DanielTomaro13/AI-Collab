// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProfileRecord } from '../src/shared/types.js';
import { ProfileSheet } from '../src/web/components/ProfileSheet.js';

/** The sheet "About you and your projects", which "Your AIs" opens from two rows. */

const note = (kind: ProfileRecord['kind'], more: Partial<ProfileRecord> = {}): ProfileRecord =>
  ({ id: kind, name: 'x', kind, contentMd: 'x', createdAt: 1, updatedAt: 1, ...more });
const nothing = async () => {};

let close = () => {};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  act(() => close());
  vi.unstubAllGlobals();
});

async function open(news: Partial<ComponentProps<typeof ProfileSheet>>) {
  const place = document.body.appendChild(document.createElement('div'));
  const root = createRoot(place);
  close = () => root.unmount();
  const draw = (more: typeof news) =>
    act(async () =>
      root.render(
        createElement(ProfileSheet, {
          open: true, online: true, startWith: 'project', profiles: [], activeThreadProfileId: null, activeThreadUseUserProfile: true, hasConversation: true,
          onClose: nothing, onProfilesChanged: nothing, onUpdateThreadProfile: nothing, onToast: nothing, ...news, ...more,
        }),
      ),
    );
  await draw({});
  const field = () => place.querySelector('textarea')!;
  return {
    place, draw, field,
    about: () => place.querySelector('.segmented-btn[aria-pressed="true"]')!.textContent,
    button: (name: string) => [...place.querySelectorAll('button')].find((one) => (one.getAttribute('aria-label') ?? one.textContent) === name),
    type: (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
        field().dispatchEvent(new Event('input', { bubbles: true }));
      }),
  };
}

it('new notes begin with what was tapped', async () => {
  const sheet = await open({ startWith: 'user_default' });
  expect(sheet.about()).toBe('Me');
  await sheet.draw({ open: false });
  await sheet.draw({ startWith: 'project' });
  expect(sheet.about()).toBe('A project');
});

it('the notes about the owner open right away when that was tapped', async () => {
  const profiles = [note('project', { name: 'Village cafe' }), note('user_default', { name: 'About me', contentMd: 'Teacher in Leeds' })];
  const sheet = await open({ startWith: 'user_default', profiles });
  expect(sheet.place.querySelector('form')!.textContent).toContain('Edit notes');
  expect(sheet.field().value).toBe('Teacher in Leeds');
  expect([...sheet.place.querySelectorAll('.option-grid .option-card-title')].map((one) => one.textContent)).toEqual(['About me', 'Village cafe']);

  // Behind "Your projects" there is one of many, so none of them opens by itself. The notes about the owner are there, so new ones are not about them.
  await sheet.draw({ open: false });
  await sheet.draw({ startWith: 'project' });
  expect(sheet.place.querySelector('form')!.textContent).toContain('New notes');
  expect(sheet.field().value).toBe('');
  expect(sheet.about()).toBe('A project');
  await act(async () => sheet.button('Edit Village cafe')!.click());
  expect(sheet.field().value).toBe('x');
  expect(document.activeElement).toBe(sheet.place.querySelector('form'));
});

it('show what another device has changed, unless something is typed here', async () => {
  const now = (contentMd: string, updatedAt: number) => ({ profiles: [note('user_default', { contentMd, updatedAt })] });
  const sheet = await open({ startWith: 'user_default', ...now('Teacher in Leeds', 1) });
  await sheet.draw(now('Baker in York', 2));
  expect(sheet.field().value).toBe('Baker in York');
  await sheet.type('Baker in York, two children');
  await sheet.draw(now('Baker in Hull', 3));
  expect(sheet.field().value).toBe('Baker in York, two children');
});

it('open also when another device has written the first ones meanwhile, unless something is typed here', async () => {
  const profiles = [note('user_default', { contentMd: 'Teacher in Leeds' })];
  const sheet = await open({ startWith: 'user_default' });
  await sheet.draw({ profiles });
  expect(sheet.field().value).toBe('Teacher in Leeds');
  // Whoever put them away wants to write something else.
  await act(async () => sheet.button('Cancel')!.click());
  await sheet.draw({ profiles: [...profiles] });
  expect(sheet.field().value).toBe('');
  act(() => close());

  const typed = await open({ startWith: 'user_default' });
  await typed.type('Baker in York');
  await typed.draw({ profiles });
  expect(typed.field().value).toBe('Baker in York');
});

it('are not called empty before the Mac has said them', async () => {
  const sheet = await open({ startWith: 'user_default', profiles: null, online: false });
  expect(sheet.place.textContent).toContain('Your Mac cannot be reached. This is shown again when it is back.');
  expect(sheet.place.querySelector('form')!.hidden).toBe(true);
  await sheet.draw({ profiles: [note('user_default', { contentMd: 'Teacher in Leeds' })] });
  expect(sheet.place.querySelector('form')!.hidden).toBe(false);
  expect(sheet.field().value).toBe('Teacher in Leeds');
});

it('stay what they were when something is typed already', async () => {
  const sheet = await open({ startWith: 'user_default' });
  await sheet.type('Teacher in Leeds');
  await sheet.draw({ open: false });
  await sheet.draw({ startWith: 'project' });
  expect(sheet.about()).toBe('Me');
});
