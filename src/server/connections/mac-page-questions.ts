import fs from 'node:fs';
import type { Hono } from 'hono';
import { TOOL_LIMITS } from '../../shared/connections.js';
import type { AppConfig } from '../config.js';
import { Repository } from '../db/repo.js';
import { redactSecrets } from '../hooks/secret-guard.js';
import { newDeviceCode } from '../security/owner-yes.js';
import { typedIn, wordsOf, type Desk, type Giving } from './mac-page-desk.js';
import { alwaysSheet, NOT_RUNNING, phoneSheet, questionSheet, questionsSheet, type PhoneFacts, type Question } from './mac-page-question-views.js';
import type { AppNow, Note } from './mac-page-views.js';
import { oneLine } from './tools.js';
import type { CallRow } from './types.js';
import { factsOfCalls, viewCall, type CallViews } from './view.js';

/** Whether AI-Collab itself answers on this Mac. Without it nobody would carry out what the owner allows. */
export async function isRunning({ host, port }: AppConfig): Promise<boolean> {
  try {
    const response = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/api/health`, { signal: AbortSignal.timeout(1_500) });
    return response.ok && ((await response.json()) as { status?: unknown }).status === 'ok';
  } catch {
    return false;
  }
}

/** What `npm start` starts. It is not there before AI-Collab was set up. */
const isBuilt = (): boolean => fs.existsSync(new URL('../../../dist/src/server/index.js', import.meta.url));

export const appNow = async (config: AppConfig, o: { isAppRunning?: () => Promise<boolean>; isBuilt?: () => boolean } = {}): Promise<AppNow> =>
  (await (o.isAppRunning ?? (() => isRunning(config)))()) ? 'runs' : (o.isBuilt ?? isBuilt)() ? 'stands_still' : 'not_set_up';

const OVER: Note = { words: 'This question is over. Nothing was done.' };
const SAID: Record<'taken' | 'already' | 'over' | 'other', Note> = {
  taken: { words: 'Allowed. It goes on now.', kind: 'good' },
  already: { words: 'This question was answered already.' },
  over: OVER,
  other: { words: 'This is not the same question any more. Please read it again.' },
};

/** The devices with which the owner can say yes. */
export const devicesThatSayYes = (repo: Repository): PhoneFacts['devices'] =>
  repo.listSessions().flatMap(({ id, deviceLabel }) => {
    const key = repo.yesKeyOf(id);
    return key ? [{ name: deviceLabel, since: key.at }] : [];
  });

/** The questions of the agents, answered on this Mac, and the number with which a phone may answer them. */
export function questionRoutes(app: Hono, desk: Desk, giving: Giving, isAppRunning: () => Promise<boolean> = () => isRunning(desk.config)): void {
  const { base, store } = desk;
  const isOver = (call?: CallRow): boolean => !call || (['refused', 'stopped'].includes(call.state) && call.decidedBy !== 'owner');
  const repo = new Repository(desk.db);
  const about = (call: CallRow): Question => ({ call, where: repo.getThread(call.threadId)?.title ?? 'a conversation' });
  const waiting = (): Question[] =>
    store.waiting().flatMap(({ threadId }) => store.callsOf(threadId).filter(({ state }) => state === 'waiting').map(about));

  app.get('/questions', (c) =>
    desk.show(c, questionsSheet(base, waiting(), { looksAgain: c.req.query('still') === undefined, note: desk.noteOf(c) })));

  app.get('/questions/:id', async (c) => {
    const call = store.call(c.req.param('id'));
    if (call?.state !== 'waiting') return desk.go(c, '/questions', isOver(call) ? OVER : SAID.already);
    const views: CallViews = { ...factsOfCalls(call.threadId, repo, store), challengesOf: () => null };
    return desk.show(c, questionSheet(base, {
      ...about(call),
      view: viewCall(call, views),
      all: views.among.map((one) => viewCall(one, views)),
      isRunning: await isAppRunning(),
      note: desk.noteOf(c),
    }));
  });

  const refuse = (call: CallRow, why: string): boolean => {
    const words = oneLine(desk.config.secretGuardMode === 'off' ? why : redactSecrets(why).redactedText, TOOL_LIMITS.wordsChars);
    return store.move(call.id, ['waiting'], 'refused', { reason: 'said_no', words: words || null, decidedBy: 'owner', decidedOn: 'your Mac', decidedAt: Date.now() });
  };
  app.post('/questions/:id', async (c) => {
    const call = store.call(c.req.param('id'));
    const { answer, digest = '', sure, why = '' } = await typedIn(c);
    if (!call) return desk.go(c, '/questions', OVER);
    if (!(await isAppRunning())) return desk.go(c, `/questions/${call.id}`, { words: NOT_RUNNING });
    if (answer === 'no' && refuse(call, why)) return desk.go(c, '/questions', { words: 'You said no. It goes on without it.', kind: 'good' });
    if (answer === 'no') return desk.go(c, '/questions', isOver(store.call(call.id)) ? OVER : SAID.already);
    if (answer === 'always' && !sure && call.state === 'waiting') return desk.show(c, alwaysSheet(base, about(call)));
    if (answer !== 'once' && answer !== 'always') return desk.go(c, `/questions/${call.id}`);
    const said = giving.allow(call.id, digest, answer);
    return desk.go(c, said === 'other' ? `/questions/${call.id}` : '/questions', SAID[said]);
  });

  // --- The number for a phone ---

  let code: (PhoneFacts['code'] & { madeAt: number }) | null = null;
  app.get('/phone', (c) => {
    const devices = devicesThatSayYes(repo);
    const { madeAt = 0, until = 0 } = code ?? {};
    const isUsed = devices.some(({ since }) => since > madeAt);
    return desk.show(c, phoneSheet(base, { code: until > Date.now() && !isUsed ? code : null, devices, note: desk.noteOf(c) }));
  });
  app.post('/phone', (c) => {
    try {
      code = { madeAt: Date.now(), ...newDeviceCode(desk.config.dataDir) };
    } catch (error) {
      return desk.go(c, '/phone', { words: wordsOf(error) });
    }
    return desk.go(c, '/phone');
  });
}
