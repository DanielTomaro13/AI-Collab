// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProfileRecord } from '../src/shared/types.js';
import { ProfileSheet } from '../src/web/components/ProfileSheet.js';

/** The sheet "About you and your projects", which "Your AIs" opens from two rows. */

const note = (kind: ProfileRecord['kind']): ProfileRecord => ({ id: kind, name: 'x', kind, contentMd: 'x', createdAt: 1, updatedAt: 1 });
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
          open: true, startWith: 'project', profiles: [], activeThreadProfileId: null, activeThreadUseUserProfile: true, hasConversation: true,
          onClose: nothing, onProfilesChanged: nothing, onUpdateThreadProfile: nothing, onToast: nothing, ...news, ...more,
        }),
      ),
    );
  await draw({});
  return { place, draw, about: () => place.querySelector('.segmented-btn[aria-pressed="true"]')!.textContent };
}

it('new notes begin with what was tapped', async () => {
  const sheet = await open({ startWith: 'user_default' });
  expect(sheet.about()).toBe('Me');
  await sheet.draw({ open: false });
  await sheet.draw({ startWith: 'project' });
  expect(sheet.about()).toBe('A project');
});

it('are about a project when the notes about the owner are there already', async () => {
  expect((await open({ startWith: 'user_default', profiles: [note('user_default')] })).about()).toBe('A project');
});

it('stay what they were when something is typed already', async () => {
  const sheet = await open({ startWith: 'user_default' });
  const field = sheet.place.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Teacher in Leeds');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sheet.draw({ open: false });
  await sheet.draw({ startWith: 'project' });
  expect(sheet.about()).toBe('Me');
});
