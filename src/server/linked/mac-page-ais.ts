import type { Context, Hono } from 'hono';
import fs from 'node:fs';
import net from 'node:net';
import { LEAST_CONTEXT, MAX_LINKED, type LinkedSpeed } from '../../shared/linked.js';
import { PROVIDER_IDS, type LinkedId, type QualityTier } from '../../shared/types.js';
import { resolveBinaryOnPath } from '../adapters/process-runner.js';
import type { AppConfig } from '../config.js';
import { isRunning } from '../connections/mac-page-questions.js';
import { orStopped, PageError, STOPPED, typedIn, wordsOf, type Desk } from '../connections/mac-page-desk.js';
import type { Job, Outcome } from '../connections/mac-page-jobs.js';
import { back, type Note, type Typed } from '../connections/mac-page-views.js';
import { oneLine } from '../connections/tools.js';
import { ServiceError } from '../connections/types.js';
import { Repository } from '../db/repo.js';
import { MemoryStore } from '../memory/store.js';
import { tryOut } from './adapter.js';
import { roomFor } from './fit.js';
import { ADDRESS_BUTTONS, KNOWN_AIS_AT, OTHER_ADDRESS, knownAi, type KnownAi } from './known-ais.js';
import { agrees } from './link.js';
import { factsOf, isNameOfModel, linkTo, lookOnThisMac, modelsOf, ollamaAt, suggested, type Model, type ModelList } from './lists.js';
import {
  ROOMS_AT_HOME,
  ROOMS_OF_COMPANIES,
  TOO_MANY,
  aiAddressSheet,
  aiKeySheet,
  aiSheet,
  canCost,
  aisSheet,
  changeSheet,
  chooseAiSheet,
  companySheet,
  foundSheet,
  homeAddressSheet,
  linkedSheet,
  modelSheet,
  nameSheet,
  otherAddressSheet,
  priceSheet,
  removeAiSheet,
  testSheet,
  whoAnswersSheet,
  type NameForm,
  type Room,
  type Shown,
  type Stand,
  type WhereForm,
} from './mac-page-ai-views.js';
import { nameOfModel, newLinkedId, shortFor } from './names.js';
import { holdsKey, permitsOf, readKey, type Permits } from './permit.js';
import { isSureHome, leadsHome, readAddress, samePlace } from './place.js';
import { LinkedStore } from './store.js';
import { NEW_SETTINGS, type LinkedAi, type LinkedPrice, type LinkedSettings, type OpenLink, type Permit, type Price } from './types.js';
import { viewOf } from './view.js';
import { LinkedWiden, type LinkedChange } from './widen.js';

export interface AiPageOptions {
  /** Only tests set these. */
  look?: Parameters<typeof lookOnThisMac>[1];
  isOnlyOne?: () => boolean;
  isAppRunning?: () => Promise<boolean>;
  isBuilt?: () => boolean;
  tryOut?: typeof tryOut;
}

/** Something that the owner is linking, or whose model they are changing. Kept only as long as the page is open. */
interface Draft {
  id: LinkedId;
  /** Set once it has a row. */
  ai: LinkedAi | null;
  known: KnownAi;
  /** Who has the models: "Ollama", "Mistral". */
  name: string;
  permit: Permit;
  /** A company to which a program at home passes questions on, or `null` when it answers itself. Missing: not asked yet. */
  passesTo?: string | null;
  list: ModelList | null;
  settings: Partial<LinkedSettings>;
  /** With a 0 in it that the owner has not confirmed. Until then the price is not known. */
  unsure?: LinkedPrice | null;
  /** Where one came from, and how that page is called. */
  back: { to: string; words: string };
}

const KEPT_DRAFTS = 20;
const OLD_PRICE_MS = 180 * 24 * 60 * 60_000;
/** Reading a full question may take this long before the page suggests less. */
const PATIENCE_SECONDS = 180;
const UNSAFE_KEY = 'This key would travel unprotected. Use the Tailscale address of that computer, or one that begins with https://.';
const KEY_AS_NAME = 'This looks like the key. It belongs into the field for the key, and not into a name.';
const GONE: Note = { words: 'This AI is not there any more.' };

const chars = (text: string, most: number): string => oneLine(text, most).replace(/[()]/g, '').trim();
const onlyAnAddress = (host: string): string => host.replace(/^\[|\]$/g, '');

/** None of the four has its program on this Mac or a key for its paid API. */
const nobodyElse = ({ providers }: AppConfig): boolean =>
  PROVIDER_IDS.every((id) => providers[id].transport !== 'api' && resolveBinaryOnPath(providers[id].bin) === null);

/** What `npm start` starts. It is not there before AI-Collab was set up. */
const isBuilt = (): boolean => fs.existsSync(new URL('../../../dist/src/server/index.js', import.meta.url));

/** Everything on the page on the Mac that has to do with linked AIs. */
class AiDesk {
  readonly store: LinkedStore;
  readonly widen: LinkedWiden;
  readonly permits: Permits;
  readonly repo: Repository;
  private readonly drafts = new Map<LinkedId, Draft>();
  /** The tests that run now, and what is said meanwhile. */
  private readonly tests = new Map<LinkedId, { job: Promise<Job>; live: { words: string } }>();

  constructor(
    readonly desk: Desk,
    readonly o: AiPageOptions,
  ) {
    this.store = new LinkedStore(desk.db);
    this.widen = new LinkedWiden(desk.db);
    this.permits = permitsOf(desk.config.dataDir);
    this.repo = new Repository(desk.db);
  }

  // --- What is there ---

  known(id: string): LinkedAi {
    const ai = this.store.there().find((one) => one.id === id);
    if (!ai) throw new PageError(GONE.words);
    return ai;
  }

  /** Address and key, only while the file on this Mac and the row say the same. */
  permitOf(ai: LinkedAi): Permit | null {
    const permit = this.permits.read(ai.id);
    return permit && agrees({ ai, permit }) ? permit : null;
  }

  shown(ai: LinkedAi): Shown {
    const view = viewOf(ai, { state: ai.isOn ? 'ready' : 'off' }, this.store.all(), this.desk.config.contextBudgetTokens);
    return { view, stand: this.standOf(ai) };
  }

  private standOf(ai: LinkedAi): Stand {
    if (!this.permitOf(ai)) return 'not_here';
    if (ai.settings.testedAt === null) return 'not_tested';
    if (!ai.isOn) return 'off';
    const state = this.repo.getCircuitState(ai.id)?.state;
    return state === 'open_auth' ? 'key' : state === 'open_quota' ? 'no_credit' : 'on';
  }

  isFull(): boolean {
    return this.store.there().length >= MAX_LINKED;
  }

  isOnlyOne(id?: LinkedId): boolean {
    return this.store.there().every((ai) => ai.id === id) && (this.o.isOnlyOne ?? (() => nobodyElse(this.desk.config)))();
  }

  // --- Reaching a server ---

  /** What the owner typed, as a place that the app may go to. */
  async permitFor(known: KnownAi, address: string, key: string): Promise<Permit> {
    const read = readAddress(address);
    const place = read.place === 'company' && (await leadsHome(read.host)) ? 'own-network' : read.place;
    const { otherEnding } = known;
    if (known.isHome && place === 'company') {
      throw new PageError(`This address is on the internet and not at your home. Link it with “${knownAi(OTHER_ADDRESS).name}”.`);
    }
    if (!known.isHome && known.address && read.address !== known.address && !(otherEnding && read.host.endsWith(otherEnding))) {
      throw new PageError(`An address of ${known.name} ends with ${otherEnding}. Link any other one with “${knownAi(OTHER_ADDRESS).name}”.`);
    }
    const readable = readKey(key, place);
    if (place === 'company' && !readable) throw new PageError('It needs a key.');
    if (readable && place === 'own-network' && !isSureHome(read.address)) throw new PageError(UNSAFE_KEY);
    const path = known.isHome && known.speaks === 'chat' && new URL(read.address).pathname === '/' ? '/v1' : '';
    return { address: read.address + path, place, ...(readable ? { key: readable } : {}) };
  }

  /** Asks who is there and which models it has. Leads on to the next question for the owner. */
  async reach(draft: Draft, signal: AbortSignal): Promise<Outcome> {
    const { permit } = draft;
    if (permit.place !== 'company') {
      const { origin } = new URL(permit.address);
      const is = await ollamaAt(linkTo(draft.known, permit), signal);
      if (is === 'old') throw new PageError('This Ollama is too old: it cannot promise yet that your questions stay on that computer. Update Ollama first, and then come back.');
      if (is === 'yes') [draft.known, draft.name, permit.address] = [knownAi('ollama'), 'Ollama', origin];
      else if (draft.known.speaks === 'ollama') [draft.known, draft.name, permit.address] = [knownAi(OTHER_ADDRESS), '', `${origin}/v1`];
      if (draft.known.key === OTHER_ADDRESS && draft.passesTo === undefined) return { to: `/ais/d/${draft.id}/who` };
    }
    draft.name ||= permit.place === 'company' && !draft.passesTo ? onlyAnAddress(new URL(permit.address).hostname) : 'This program';
    draft.list = await modelsOf(linkTo(draft.known, permit), signal);
    if (!draft.list && draft.known.key === OTHER_ADDRESS && !/\/v\d/.test(permit.address)) {
      // Help pages often show only the first part.
      const longer = { ...permit, address: `${permit.address}/v1` };
      draft.list = await modelsOf(linkTo(draft.known, longer), signal).catch(() => null);
      if (draft.list) draft.permit = longer;
    }
    return { to: `/ais/d/${draft.id}/model` };
  }

  keep(draft: Omit<Draft, 'id' | 'list' | 'settings'> & Partial<Draft>): Draft {
    const kept: Draft = { id: newLinkedId(), list: null, settings: {}, ...draft };
    this.drafts.set(kept.id, kept);
    if (this.drafts.size > KEPT_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
    return kept;
  }

  draftOf(c: Context): Draft {
    const draft = this.drafts.get(c.req.param('id') as LinkedId);
    if (!draft) throw new PageError('This page was open for too long. Please begin once more.');
    return draft;
  }

  /** To give one that is linked another model or another address. */
  draftFor(ai: LinkedAi, permit: Permit, back: Draft['back']): Draft {
    const known = knownAi(ai.choice);
    const isOther = known.key === OTHER_ADDRESS;
    const passesTo = isOther && ai.place === 'company' && readAddress(permit.address).place !== 'company' ? ai.placeName : null;
    return this.keep({ id: ai.id, ai, known, name: isOther ? ai.name : known.name, permit, passesTo, back });
  }

  // --- What was chosen ---

  /** Takes over the models, and what the server says about them. */
  async choose(draft: Draft, typed: Typed, signal: AbortSignal): Promise<void> {
    const fast = (typed.fast ?? '').trim();
    const models: Record<QualityTier, string> = { fast, deep: (typed.deep ?? '').trim() || fast };
    const { known, list, permit } = draft;
    const link = linkTo(known, permit);
    const chosen: Model[] = [];
    for (const name of new Set([models.fast, models.deep])) {
      const listed = list?.models.find((model) => model.name === name);
      if (!listed && list) throw new PageError('Choose a model.');
      if (!isNameOfModel(name, permit)) throw new PageError('This is not a name of a model. Copy it again.');
      const facts = await orStopped(factsOf(link, name, signal), signal);
      const own = { name, most: null, now: null, seesPictures: null, thinks: null, price: null, ...listed };
      chosen.push({ ...own, ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== null)) });
    }
    const context = this.roomOf(draft, chosen, Number(typed.tokens));
    if (context < LEAST_CONTEXT) {
      throw new PageError(known.isHome && known.key !== 'ollama'
        ? `${draft.name} gives this model too little room. Set its context there to at least ${LEAST_CONTEXT}, and try again.`
        : 'This model reads too little at once for this app. Choose another one.');
    }
    const picture = (name: string): boolean | undefined =>
      known.models?.deep === name ? known.seesPictures?.deep : known.models?.fast === name ? known.seesPictures?.fast : undefined;
    draft.settings = {
      models,
      context,
      seesPictures: chosen.every((model) => model.seesPictures ?? picture(model.name) ?? typed.pictures === 'yes'),
      thinks: known.speaks === 'ollama' && chosen.every((model) => model.thinks === false) ? 'no' : known.thinks,
      passesOn: known.passesOn ?? false,
      // It counts anew, and nobody measured it yet.
      countFactor: 1,
      speed: null,
    };
    this.setPrice(draft, permit.place === 'company' ? priceOf(known, models, chosen) : null);
  }

  /** With a price of 0 no limit counts anything, so nobody takes one from a service that the app does not know. */
  private setPrice(draft: Draft, price: LinkedPrice | null): void {
    draft.unsure = draft.known.key === OTHER_ADDRESS && hasZero(price) ? price : null;
    draft.settings.price = draft.unsure ? null : price;
  }

  /** Behind a new address the price can be another one. What the owner typed stays, except a 0. */
  async lookAtPrice(draft: Draft, { models, price }: LinkedSettings, signal: AbortSignal): Promise<void> {
    draft.settings = { models, price };
    if (draft.permit.place !== 'company' || draft.known.key !== OTHER_ADDRESS || (price?.from === 'owner' && !hasZero(price))) return;
    // Whoever does not answer now does not pass the test either.
    draft.list = await modelsOf(linkTo(draft.known, draft.permit), signal).catch(() => null);
    this.setPrice(draft, priceOf(draft.known, models, draft.list?.models ?? []) ?? price);
  }

  private roomOf({ known, permit }: Draft, chosen: readonly Model[], typed: number): number {
    const least = (values: (number | null)[]): number | null => (values.includes(null) ? null : Math.min(...(values as number[])));
    const most = least(chosen.map((model) => model.most)) ?? Infinity;
    const said = ([...ROOMS_AT_HOME, ...ROOMS_OF_COMPANIES] as number[]).includes(typed) ? typed : null;
    if (known.speaks === 'ollama') return Math.min(said ?? NEW_SETTINGS.context, most);
    if (permit.place === 'company') return Math.min(most, known.context ?? said ?? (most === Infinity ? 32_768 : most));
    return least(chosen.map((model) => model.now)) ?? Math.min(said ?? (known.isHome ? LEAST_CONTEXT : NEW_SETTINGS.context), most);
  }

  roomsFor({ known, permit, list }: Draft): Room[] {
    const says = (field: 'most' | 'now'): boolean => Boolean(list?.models.some((model) => model[field] !== null));
    const isCompany = permit.place === 'company';
    if (isCompany ? known.context !== undefined || says('most') : known.isHome ? known.key !== 'ollama' : says('now')) return [];
    const most = known.speaks === 'ollama' ? Math.max(LEAST_CONTEXT, ...(list?.models ?? []).map((model) => model.most ?? Infinity)) : Infinity;
    const rooms = (isCompany ? ROOMS_OF_COMPANIES : ROOMS_AT_HOME).filter((tokens) => tokens <= most).map((tokens) => this.room(tokens, permit.place));
    // The app sends only so much at once, whatever the model could take. Two that are the same there are one choice.
    return rooms.filter(({ pages }, n) => pages !== rooms[n - 1]?.pages);
  }

  /** The one of these that stands for so many tokens. */
  tokensAmong(rooms: readonly Room[], tokens: number, place: Permit['place']): number {
    const { pages } = this.room(tokens, place);
    return rooms.find((room) => room.tokens <= tokens && room.pages === pages)?.tokens ?? tokens;
  }

  /** With what is about to change. */
  canCost(ai: LinkedAi, settings: Partial<LinkedSettings>): boolean {
    return canCost(this.shown({ ...ai, settings: { ...ai.settings, ...settings } }).view);
  }

  room(tokens: number, place: Permit['place']): Room {
    const { view } = this.shown({ ...linkTo(knownAi(OTHER_ADDRESS), { address: '', place }).ai, settings: { ...NEW_SETTINGS, context: tokens } });
    return { tokens, pages: view.pages, needsMemory: place !== 'company' && tokens >= 65_536 };
  }

  nameWish(draft: Draft): string {
    const { known, settings, permit } = draft;
    const wishes = permit.place === 'company' && !draft.passesTo ? [draft.name] : [nameOfModel(settings.models?.fast ?? ''), `My ${known.name}`];
    for (const wish of [...wishes, 'My AI']) {
      for (const name of [wish, `${wish} 2`, `${wish} 3`]) if (!this.widen.nameProblem(name)) return name;
    }
    return '';
  }

  /** What is wrong with a name that the owner typed, or null. The short name is made from it. */
  nameProblem(name: string, permit: Permit | null, id?: LinkedId): string | null {
    if (permit && [name, shortFor(name, [])].some((one) => holdsKey(permit, one))) return KEY_AS_NAME;
    return this.widen.nameProblem(name, id);
  }

  placeNameOf({ known, name, permit, passesTo }: Draft): string {
    const host = onlyAnAddress(new URL(permit.address).hostname);
    if (passesTo) return `${passesTo} (through a program on ${host === '127.0.0.1' ? 'this Mac' : host})`;
    if (permit.place === 'own-network') return host;
    if (permit.place === 'this-mac') return known.key === OTHER_ADDRESS ? 'A program on this Mac' : known.name;
    return name === host ? host : `${name} (${host})`;
  }

  // --- The test ---

  /**
   * Asks one short question with what the owner chose, and keeps it only when an answer comes. Until then the AI stays
   * as it was, with its old key. `isFirst`: it is switched on afterwards, and the owner reads how to ask it.
   */
  async prove(c: Context, ai: LinkedAi, o: { permit: Permit; change?: LinkedChange; isFirst: boolean }): Promise<Response> {
    const { desk, tests } = this;
    const at = `/ais/a/${ai.id}`;
    const goTo = (job: Job): Response => desk.go(c, job.outcome && 'to' in job.outcome ? job.outcome.to : `/ais/wait/${job.id}`);
    const running = tests.get(ai.id);
    if (running) return goTo(await running.job);
    const live = { words: 'This takes a few seconds.' };
    const job = desk.jobs.start(`Asking ${ai.name}`, live.words, async (signal) => {
      try {
        await this.askOnce(ai, o, live, signal);
      } catch (error) {
        const words = signal.aborted ? STOPPED : wordsOf(error);
        return { to: desk.pathWith(at, { words: o.isFirst ? words : `${words} Nothing was changed.` }) };
      } finally {
        tests.delete(ai.id);
      }
      return { to: o.isFirst ? `${at}/linked` : desk.pathWith(at, { words: `${ai.name} answers.`, kind: 'good' }) };
    });
    tests.set(ai.id, { job, live });
    return goTo(await job);
  }

  async wordsWhile(id: string): Promise<string | undefined> {
    for (const { job, live } of this.tests.values()) if ((await job).id === id) return live.words;
    return undefined;
  }

  private async askOnce(ai: LinkedAi, { permit, change = {}, isFirst }: { permit: Permit; change?: LinkedChange; isFirst: boolean }, live: { words: string }, signal: AbortSignal): Promise<void> {
    const settings = { ...ai.settings, ...change.settings };
    const next: LinkedAi = { ...ai, ...change, address: permit.address, settings };
    if (ai.speaks === 'ollama' && (await ollamaAt({ ai: next, permit }, signal)) !== 'yes') {
      throw new PageError('Another program answers there now, or an Ollama that is too old. Update Ollama and try again.');
    }
    const speed = await this.tryIt({ ai: next, permit }, live, signal);
    // Only a model that is loaded says how much room it has at these programs.
    const { now } = ai.speaks !== 'ollama' && ai.place !== 'company' ? await factsOf({ ai: next, permit }, settings.models.fast, signal) : {};
    if (now && now < LEAST_CONTEXT) throw new PageError(`It answers, but it has too little room. Set the context of the model to at least ${LEAST_CONTEXT} there, and test it again.`);
    if (signal.aborted) throw new PageError(STOPPED);
    // Removed meanwhile, on another page. Then no key is left behind either.
    if (!this.store.there().some((one) => one.id === ai.id)) throw new PageError(GONE.words);
    this.permits.write(ai.id, permit);
    this.widen.change(ai.id, { ...change, address: permit.address, settings: { ...change.settings, ...(now ? { context: now } : {}) } });
    this.widen.passed(ai.id, speed, isFirst);
  }

  private async tryIt(link: OpenLink, live: { words: string }, signal: AbortSignal): Promise<LinkedSpeed | null> {
    const { config } = this.desk;
    if (link.ai.place === 'company' && config.maxDailyCostUsd > 0 && this.repo.getDailySpend().costUsd >= config.maxDailyCostUsd) {
      throw new PageError('Your limit for today is reached, so nothing was asked. Try again tomorrow.');
    }
    for await (const step of (this.o.tryOut ?? tryOut)(link, { contextBudgetTokens: config.contextBudgetTokens }, signal)) {
      if (step.costUsd) this.repo.addSpend(step.costUsd);
      if (step.step === 'loading') live.words = 'The model is being loaded. This can take some minutes.';
      if (step.step === 'reading') live.words = 'It reads the question. A slow computer needs some minutes for that.';
      if (step.step === 'writing') live.words = 'It answers. When it has finished, it is ready to use.';
      if (step.step === 'failed') throw new PageError(step.words ?? 'It did not answer.');
      if (step.step === 'answered') return step.speed ?? null;
    }
    throw new PageError('It did not answer.');
  }
}

/** Only when the price of both is known. Otherwise the owner is asked. */
function priceOf(known: KnownAi, models: Record<QualityTier, string>, chosen: readonly Model[]): LinkedPrice | null {
  const listed = (name: string): Price | null => chosen.find((model) => model.name === name)?.price ?? null;
  const inTable = (name: string): Price | null =>
    known.price && known.models ? (name === known.models.fast ? known.price.fast : name === known.models.deep ? known.price.deep : null) : null;
  const priceFor = (name: string): Price | null => listed(name) ?? inTable(name);
  const [fast, deep] = [priceFor(models.fast), priceFor(models.deep)];
  if (!fast || !deep) return null;
  const isFromList = listed(models.fast) !== null;
  return { fast, deep, from: isFromList ? 'list' : 'app', at: isFromList ? Date.now() : KNOWN_AIS_AT };
}

const hasZero = (price: LinkedPrice | null): boolean =>
  price !== null && [price.fast, price.deep].some((one) => one.in === 0 || one.out === 0);

/** Undefined: something that is no price. */
function typedPrice(typed: Typed, isSame: boolean): LinkedPrice | null | undefined {
  if (typed.unknown === 'yes') return null;
  const dollars = (name: string): number => {
    const text = (typed[name] ?? '').trim().replace(',', '.').replace(/^\$\s*/, '');
    return /^\d{1,6}(?:\.\d{1,6})?$/.test(text) ? Number(text) : NaN;
  };
  const price = (quality: QualityTier): Price => ({ in: dollars(`${quality}In`), out: dollars(`${quality}Out`) });
  const fast = price('fast');
  const deep = isSame ? fast : price('deep');
  const isWhole = [fast, deep].every((one) => Number.isFinite(one.in) && Number.isFinite(one.out));
  return isWhole ? { fast, deep, from: 'owner', at: Date.now() } : undefined;
}

const inFields = (price: LinkedPrice | null | undefined): Typed =>
  price ? { fastIn: `${price.fast.in}`, fastOut: `${price.fast.out}`, deepIn: `${price.deep.in}`, deepOut: `${price.deep.out}` } : {};
const NO_PRICE: Note = { words: 'Enter both prices as numbers, such as 0.50. If you do not know them, press “I do not know it”.' };

function limitWords({ maxRunCostUsd, maxDailyCostUsd }: AppConfig): string {
  const limits = [maxRunCostUsd > 0 ? `$${maxRunCostUsd} per question` : '', maxDailyCostUsd > 0 ? `$${maxDailyCostUsd} per day` : ''].filter(Boolean);
  return limits.length === 0 ? 'and you have set no limit' : `up to your ${limits.length === 1 ? 'limit' : 'limits'} of ${limits.join(' and ')}`;
}

/** The pages for linked AIs. Only `openMacPage` uses them: adding, changing and removing works on the Mac alone. */
export function aiRoutes(app: Hono, desk: Desk, o: AiPageOptions = {}): void {
  const ais = new AiDesk(desk, o);
  const { base, config } = desk;
  const { widen, permits } = ais;
  const backTo = (to: string, words: string) => back(base, to, words);
  const start = (c: Context, note: Note): Response => desk.go(c, '/ais', note);

  app.get('/ais', (c) => desk.show(c, aisSheet(base, ais.store.there().map((ai) => ais.shown(ai)), desk.noteOf(c))));

  app.post('/ais/look', (c) =>
    desk.work(c, 'Looking on this Mac', 'This takes a second.', async (signal) => ({ show: foundSheet(base, await lookOnThisMac(signal, o.look)) })));

  // --- Which one, address and key ---

  app.get('/ais/new', (c) => (ais.isFull() ? start(c, { words: TOO_MANY }) : desk.show(c, chooseAiSheet(base, desk.noteOf(c)))));

  /** The form for what is missing before anybody can be asked. */
  const whereSheet = (known: KnownAi, typed: Typed, o: { isAway?: boolean; wantsKey?: boolean; note?: Note | null } = {}) => {
    const form: WhereForm = {
      known, typed, name: known.key === OTHER_ADDRESS ? (typed.name ?? '') : known.name, action: `${base}/ais/new/c/${known.key}`,
      back: backTo('/ais/new', 'Which one?'), note: o.note ?? null, ...(o.isAway ? { isAway: true } : {}),
    };
    if (known.isHome && !o.wantsKey) return homeAddressSheet(form);
    return !known.isHome && known.address ? companySheet(form) : otherAddressSheet(form);
  };

  app.get('/ais/new/c/:choice', (c) => {
    const button = ADDRESS_BUTTONS.find(({ name }) => name === c.req.query('for'));
    return desk.show(c, whereSheet(knownAi(c.req.param('choice')), { ...button }, { note: desk.noteOf(c) }));
  });

  app.post('/ais/new/c/:choice', async (c) => {
    if (ais.isFull()) return start(c, { words: TOO_MANY });
    const known = knownAi(c.req.param('choice'));
    const { key = '', ...typed } = await typedIn(c);
    const address = typed.address?.trim() || known.address || '';
    const name = known.key === OTHER_ADDRESS ? chars(typed.name ?? '', 24) : known.name;
    return desk.work(c, `Asking ${name || 'that address'}`, 'This takes a few seconds.', async (signal) => {
      try {
        const permit = await ais.permitFor(known, address, key);
        const back = known.isHome && address === known.address
          ? { to: '/ais/new', words: 'Which one?' }
          : { to: `/ais/new/c/${known.key}`, words: !known.isHome && known.address ? 'Key' : 'Address' };
        return await orStopped(ais.reach(ais.keep({ ai: null, known, name, permit, back }), signal), signal);
      } catch (error) {
        const kind = error instanceof ServiceError ? error.kind : null;
        const isAway = kind === 'away' && known.isHome;
        const words = isAway && address === known.address ? null : { words: wordsOf(error) };
        return { show: whereSheet(known, { ...typed, name, address: address === known.address ? '' : address }, { isAway, wantsKey: kind === 'sign_in' && known.isHome, note: words }) };
      }
    });
  });

  // --- The steps of a draft ---

  const at = (draft: Draft, step: string): string => `/ais/d/${draft.id}/${step}`;
  /** Does something with a draft that takes a while. What goes wrong is said on the page of that step. */
  const workOn = (c: Context, draft: Draft, step: string, work: (signal: AbortSignal) => Promise<Outcome>): Promise<Response> =>
    desk.work(c, `Asking ${draft.name || 'this program'}`, 'This takes a few seconds.', async (signal) => {
      try {
        return await work(signal);
      } catch (error) {
        return { to: desk.pathWith(at(draft, step), { words: signal.aborted ? STOPPED : wordsOf(error) }) };
      }
    });

  const whoSheet = (draft: Draft, typed: Typed, note: Note | null) =>
    whoAnswersSheet(base + at(draft, 'who'), backTo(draft.back.to, draft.back.words), new URL(draft.permit.address).host, typed, note);
  app.get('/ais/d/:id/who', (c) => desk.show(c, whoSheet(ais.draftOf(c), {}, desk.noteOf(c))));
  app.post('/ais/d/:id/who', async (c) => {
    const draft = ais.draftOf(c);
    // An old page. Where a linked one answers never changes.
    if (draft.ai) return desk.go(c, `/ais/a/${draft.ai.id}`, { words: 'Who answers there cannot be changed later. To change it, remove this AI and link it again.' });
    const typed = await typedIn(c);
    if (holdsKey(draft.permit, typed.company ?? '')) return desk.show(c, whoSheet(draft, { ...typed, company: '' }, { words: KEY_AS_NAME }), 422);
    const company = chars(typed.company ?? '', 30);
    if (typed.answers === 'company' ? !company : typed.answers !== 'itself') {
      return desk.show(c, whoSheet(draft, typed, { words: typed.answers === 'company' ? 'Enter the name of the company.' : 'Choose one of the two.' }), 422);
    }
    const place = company && typed.answers === 'company' ? 'company' : readAddress(draft.permit.address).place;
    draft.passesTo = typed.answers === 'company' ? company : null;
    draft.permit = { ...draft.permit, place };
    return workOn(c, draft, 'who', (signal) => orStopped(ais.reach(draft, signal), signal));
  });

  app.get('/ais/d/:id/model', (c) => {
    const draft = ais.draftOf(c);
    const { known, name, list, permit, settings, ai } = draft;
    const before = settings.models ?? ai?.settings.models;
    const isListed = (model?: string): string | undefined => (!list || list.models.some((one) => one.name === model) ? model : undefined);
    const isCompany = permit.place === 'company';
    const only = isCompany ? undefined : list?.models[0]?.name;
    const rooms = ais.roomsFor(draft);
    const tokens = settings.context ?? ai?.settings.context ?? (isCompany ? 32_768 : Math.min(NEW_SETTINGS.context, ...rooms.map((room) => room.tokens).slice(-1)));
    return desk.show(c, modelSheet({
      known, name, isCompany, list, action: base + at(draft, 'model'), back: backTo(draft.back.to, draft.back.words), again: base + at(draft, 'again'),
      now: {
        fast: isListed(before?.fast) ?? suggested(known, list, 'fast') ?? only,
        deep: isListed(before?.deep) ?? suggested(known, list, 'deep'),
        tokens: ais.tokensAmong(rooms, tokens, permit.place),
        seesPictures: settings.seesPictures ?? ai?.settings.seesPictures ?? false,
      },
      rooms,
      asksForPictures: known.speaks !== 'ollama' && !known.seesPictures && !list?.models.some((model) => model.seesPictures !== null),
      ...(!ai && permit.place === 'this-mac' && known.isHome ? { elsewhere: `${base}/ais/new/c/${known.key}` } : {}),
      isWithoutProtection: permit.place === 'own-network' && !isSureHome(permit.address),
      note: desk.noteOf(c),
    }));
  });
  app.post('/ais/d/:id/again', (c) => {
    const draft = ais.draftOf(c);
    return workOn(c, draft, 'model', (signal) => orStopped(ais.reach(draft, signal), signal));
  });
  app.post('/ais/d/:id/model', async (c) => {
    const draft = ais.draftOf(c);
    const typed = await typedIn(c);
    return workOn(c, draft, 'model', async (signal) => {
      await ais.choose(draft, typed, signal);
      const asksForPrice = draft.permit.place === 'company' && !draft.settings.price;
      return { to: at(draft, asksForPrice ? 'price' : draft.ai ? 'change' : 'name') };
    });
  });

  app.get('/ais/d/:id/price', (c) => {
    const draft = ais.draftOf(c);
    const { name, settings, unsure } = draft;
    if (!settings.models) return desk.go(c, at(draft, 'model'));
    const price = settings.price ?? unsure;
    return desk.show(c, priceSheet({
      name, models: settings.models, action: base + at(draft, 'price'), back: backTo(at(draft, 'model'), 'Model'), typed: inFields(price), note: desk.noteOf(c),
      ...(unsure && price === unsure ? { zeroFrom: unsure.from } : {}),
    }));
  });
  app.post('/ais/d/:id/price', async (c) => {
    const draft = ais.draftOf(c);
    const { models } = draft.settings;
    const price = typedPrice(await typedIn(c), models?.fast === models?.deep);
    if (price === undefined) return desk.go(c, at(draft, 'price'), NO_PRICE);
    draft.settings.price = price;
    return desk.go(c, at(draft, draft.ai ? 'change' : 'name'));
  });

  /** The last step for one that is linked already. */
  app.get('/ais/d/:id/change', (c) => {
    const draft = ais.draftOf(c);
    if (!draft.ai || !draft.settings.models) return desk.go(c, at(draft, 'model'));
    const { ai, permit, settings } = draft;
    return desk.show(c, changeSheet({
      name: ai.name, models: draft.settings.models, action: base + at(draft, 'change'), back: backTo(at(draft, 'model'), 'Model'), canCost: ais.canCost(ai, settings),
      address: permit.address === ai.address ? null : permit.address,
    }));
  });
  app.post('/ais/d/:id/change', (c) => {
    const draft = ais.draftOf(c);
    if (!draft.ai || !draft.settings.models) return desk.go(c, at(draft, 'model'));
    const ai = ais.known(draft.ai.id);
    return ais.prove(c, ai, { permit: draft.permit, change: { settings: draft.settings }, isFirst: ai.settings.testedAt === null });
  });

  const nameForm = (draft: Draft, now: NameForm['now'], note: Note | null): NameForm => {
    const view = { place: draft.permit.place, placeName: ais.placeNameOf(draft) };
    return {
      view, now, note, action: base + at(draft, 'name'), back: backTo(at(draft, 'model'), 'Model'), isNew: true, limits: limitWords(config), isUnlimited: config.maxDailyCostUsd === 0,
      isUnsure: view.place === 'own-network' && !isSureHome(draft.permit.address), tokens: draft.settings.context ?? 0,
      price: ais.shown({ ...linkTo(draft.known, draft.permit).ai, settings: { ...NEW_SETTINGS, ...draft.settings } }).view.price,
      isOnlyOne: view.place === 'company' && ais.isOnlyOne(),
    };
  };
  const chosenIn = (typed: Typed): NameForm['now'] => ({
    name: typed.name ?? '', staysHome: typed.staysHome === 'yes', mayLead: typed.mayLead === 'yes', ...(typed.choice ? { byItself: typed.choice === 'app' } : {}),
  });

  app.get('/ais/d/:id/name', (c) => {
    const draft = ais.draftOf(c);
    if (!draft.settings.models) return desk.go(c, at(draft, 'model'));
    const now = { name: ais.nameWish(draft), staysHome: false, mayLead: draft.permit.place === 'company' };
    return desk.show(c, nameSheet(nameForm(draft, now, desk.noteOf(c))));
  });
  app.post('/ais/d/:id/name', async (c) => {
    const draft = ais.draftOf(c);
    // Pressed twice.
    if (draft.ai) return desk.go(c, `/ais/a/${draft.ai.id}`);
    const now = chosenIn(await typedIn(c));
    const problem = ais.nameProblem(now.name, draft.permit) ?? (now.byItself === undefined ? 'Choose what the app may do when you leave the choice to it.' : null);
    if (problem === KEY_AS_NAME) now.name = ais.nameWish(draft);
    if (problem) return desk.show(c, nameSheet(nameForm(draft, now, { words: problem })), 422);
    const { id, known, permit, settings } = draft;
    const ai = widen.add({
      id, name: now.name, choice: known.key, speaks: known.speaks, place: permit.place, placeName: ais.placeNameOf(draft), address: permit.address,
      byItself: now.byItself!, settings: { ...settings, staysHome: now.staysHome, mayLead: now.mayLead },
    });
    draft.ai = ai;
    permits.write(id, permit);
    return ais.prove(c, ai, { permit, isFirst: true });
  });

  // --- Waiting for the test ---

  app.get('/ais/wait/:job', async (c) => {
    const job = desk.jobs.get(c.req.param('job'));
    if (!job) return desk.go(c, '/ais');
    const words = await ais.wordsWhile(job.id);
    if (!job.outcome) return desk.show(c, testSheet(base, job, words ?? job.hint));
    return 'to' in job.outcome ? desk.go(c, job.outcome.to) : desk.show(c, job.outcome.show);
  });
  app.post('/ais/wait/:job/stop', (c) => {
    desk.jobs.get(c.req.param('job'))?.stop();
    return desk.go(c, `/ais/wait/${c.req.param('job')}`);
  });

  // --- One of them ---

  const aiOf = (c: Context): LinkedAi => ais.known(c.req.param('id') ?? '');
  /** With address and key, for everything that asks it. */
  const linkOf = (c: Context): OpenLink => {
    const ai = aiOf(c);
    const permit = ais.permitOf(ai);
    if (!permit) throw new PageError(`${ai.name} is not linked on this Mac.`);
    return { ai, permit };
  };

  app.get('/ais/a/:id', (c) => {
    const ai = aiOf(c);
    const { price } = ai.settings;
    return desk.show(c, aiSheet(base, {
      ...ais.shown(ai), address: ai.address ?? '', hasKey: ais.permitOf(ai)?.key !== undefined, note: desk.noteOf(c),
      isPriceOld: ai.place === 'company' && price !== null && Date.now() - price.at > OLD_PRICE_MS,
    }));
  });

  app.get('/ais/a/:id/linked', async (c) => {
    const { ai, permit } = linkOf(c);
    const known = knownAi(ai.choice);
    const { speed, context } = ai.settings;
    const secondsFor = (tokens: number): number =>
      speed && ai.place !== 'company' ? roomFor({ place: ai.place, settings: { ...ai.settings, context: tokens } }, 'fast', config.contextBudgetTokens) / speed.reads : 0;
    const smaller = ROOMS_AT_HOME.filter((tokens) => tokens < context).reverse();
    const less = secondsFor(context) > PATIENCE_SECONDS ? (smaller.find((tokens) => secondsFor(tokens) <= PATIENCE_SECONDS) ?? smaller.at(-1)) : undefined;
    return desk.show(c, linkedSheet(base, {
      ...ais.shown(ai), appAt: config.publicUrl ?? `http://127.0.0.1:${config.port}`,
      app: (await (o.isAppRunning ?? (() => isRunning(config)))()) ? 'runs' : (o.isBuilt ?? isBuilt)() ? 'stands_still' : 'not_set_up',
      minutes: Math.round(secondsFor(context) / 60) || null, less: less ? ais.room(less, ai.place) : null,
      another: known.isHome && !ais.isFull() && !permit.key ? { choice: known.key, name: known.name, address: permit.address } : null,
      isOnlyLinked: ais.isOnlyOne(ai.id),
    }));
  });
  app.post('/ais/a/:id/less', async (c) => {
    const ai = aiOf(c);
    const tokens = Number((await typedIn(c)).tokens);
    if (ROOMS_AT_HOME.some((one) => one === tokens) && tokens < ai.settings.context) widen.change(ai.id, { settings: { context: tokens } });
    return desk.go(c, `/ais/a/${ai.id}/linked`);
  });

  app.post('/ais/a/:id/test', (c) => {
    const { ai, permit } = linkOf(c);
    return ais.prove(c, ai, { permit, isFirst: ai.settings.testedAt === null });
  });
  for (const isOn of [true, false]) {
    app.post(`/ais/a/:id/${isOn ? 'on' : 'off'}`, (c) => {
      const ai = isOn ? linkOf(c).ai : aiOf(c);
      ais.store.setOn(ai.id, isOn);
      return desk.go(c, `/ais/a/${ai.id}`, { words: isOn ? 'Switched on.' : 'Switched off. Nobody can ask it.', kind: 'good' });
    });
  }

  app.get('/ais/a/:id/model', (c) => {
    const { ai, permit } = linkOf(c);
    const draft = ais.draftFor(ai, permit, { to: `/ais/a/${ai.id}`, words: ai.name });
    return desk.work(c, `Asking ${draft.name}`, 'This takes a few seconds.', async (signal) => {
      try {
        return await orStopped(ais.reach(draft, signal), signal);
      } catch (error) {
        return { to: desk.pathWith(draft.back.to, { words: signal.aborted ? STOPPED : wordsOf(error) }) };
      }
    });
  });

  const savedNameForm = (ai: LinkedAi, now: NameForm['now'], note: Note | null): NameForm => {
    const { view } = ais.shown(ai);
    return {
      view, now, note, action: `${base}/ais/a/${ai.id}/name`, back: backTo(`/ais/a/${ai.id}`, ai.name), isNew: false, limits: limitWords(config), isUnlimited: config.maxDailyCostUsd === 0,
      isUnsure: ai.place === 'own-network' && !isSureHome(ai.address ?? ''), tokens: ai.settings.context, price: view.price,
      isOnlyOne: ai.place === 'company' && ais.isOnlyOne(ai.id),
    };
  };
  app.get('/ais/a/:id/name', (c) => {
    const ai = aiOf(c);
    const { staysHome, mayLead } = ai.settings;
    return desk.show(c, nameSheet(savedNameForm(ai, { name: ai.name, byItself: ai.byItself, staysHome, mayLead }, desk.noteOf(c))));
  });
  app.post('/ais/a/:id/name', async (c) => {
    const ai = aiOf(c);
    const now = chosenIn(await typedIn(c));
    const problem = ais.nameProblem(now.name, ais.permitOf(ai), ai.id);
    if (problem === KEY_AS_NAME) now.name = ai.name;
    if (problem) return desk.show(c, nameSheet(savedNameForm(ai, now, { words: problem })), 422);
    const { name, staysHome, mayLead, byItself = false } = now;
    widen.change(ai.id, { name, byItself, settings: { staysHome, mayLead } });
    return desk.go(c, `/ais/a/${ai.id}`, { words: 'Saved.', kind: 'good' });
  });

  app.get('/ais/a/:id/price', (c) => {
    const { id, name, settings } = aiOf(c);
    return desk.show(c, priceSheet({ name, models: settings.models, action: `${base}/ais/a/${id}/price`, back: backTo(`/ais/a/${id}`, name), typed: inFields(settings.price), note: desk.noteOf(c) }));
  });
  app.post('/ais/a/:id/price', async (c) => {
    const { id, settings } = aiOf(c);
    const price = typedPrice(await typedIn(c), settings.models.fast === settings.models.deep);
    if (price === undefined) return desk.go(c, `/ais/a/${id}/price`, NO_PRICE);
    widen.change(id, { settings: { price } });
    return desk.go(c, `/ais/a/${id}`, { words: 'Saved.', kind: 'good' });
  });

  app.get('/ais/a/:id/key', (c) => {
    const ai = aiOf(c);
    const { view } = ais.shown(ai);
    return desk.show(c, aiKeySheet(base, { view, address: ai.address ?? '', isHere: ais.permitOf(ai) !== null, wantsKey: ai.place === 'company', note: desk.noteOf(c) }));
  });
  app.post('/ais/a/:id/key', async (c) => {
    const ai = aiOf(c);
    const isHere = ais.permitOf(ai) !== null;
    const again = (words: string): Response => desk.go(c, `/ais/a/${ai.id}/key`, { words });
    try {
      const key = readKey((await typedIn(c)).key ?? '', ai.place);
      if (!key && ai.place === 'company') return again('Enter the key.');
      if (key && ai.place === 'own-network' && !isSureHome(ai.address ?? '')) return again(UNSAFE_KEY);
      const permit: Permit = { address: ai.address ?? '', place: ai.place, ...(key ? { key } : {}) };
      return await ais.prove(c, ai, { permit, isFirst: !isHere || ai.settings.testedAt === null });
    } catch (error) {
      return again(wordsOf(error));
    }
  });

  app.get('/ais/a/:id/address', (c) => {
    const { ai, permit } = linkOf(c);
    return desk.show(c, aiAddressSheet(base, { view: ais.shown(ai).view, address: permit.address, hasKey: permit.key !== undefined, note: desk.noteOf(c) }));
  });
  app.post('/ais/a/:id/address', async (c) => {
    const { ai, permit } = linkOf(c);
    const typed = await typedIn(c);
    const again = (words: string) =>
      desk.show(c, aiAddressSheet(base, { view: ais.shown(ai).view, address: permit.address, hasKey: permit.key !== undefined, typed: typed.address ?? '', note: { words } }), 422);
    let next: Permit;
    let host: string;
    try {
      const [before, now] = [readAddress(permit.address), readAddress(typed.address ?? '')];
      const isSame = samePlace(before, now);
      const isAtHome = ai.place === 'own-network' && (now.place === 'own-network' || (now.place === 'company' && !net.isIP(onlyAnAddress(now.host)) && (await leadsHome(now.host))));
      if (!isSame && !isAtHome) return again('This is another place. To use it, link it as a new AI.');
      // What was a key for one computer is none for the other.
      const key = isSame ? permit.key : readKey(typed.key ?? '', ai.place);
      if (key && ai.place === 'own-network' && !isSureHome(now.address)) return again(UNSAFE_KEY);
      next = { address: ai.speaks === 'ollama' ? new URL(now.address).origin : now.address, place: ai.place, ...(key ? { key } : {}) };
      host = onlyAnAddress(now.host);
    } catch (error) {
      return again(wordsOf(error));
    }
    const change: LinkedChange = ai.place === 'own-network' ? { placeName: host } : {};
    if (next.address !== permit.address) {
      const draft = ais.draftFor(ai, next, { to: `/ais/a/${ai.id}/address`, words: 'Address' });
      await ais.lookAtPrice(draft, ai.settings, c.req.raw.signal);
      if (draft.unsure) return desk.go(c, at(draft, 'price'));
      change.settings = draft.settings;
    }
    return ais.prove(c, ai, { permit: next, change, isFirst: ai.settings.testedAt === null });
  });

  app.get('/ais/a/:id/remove', (c) => {
    const ai = aiOf(c);
    const onlyForIt = new MemoryStore(desk.db).countOnlyFor(ai.id);
    return desk.show(c, removeAiSheet(base, ai, { hasKey: permits.read(ai.id)?.key !== undefined, onlyForIt }));
  });
  app.post('/ais/a/:id/remove', (c) => {
    const { id, name } = aiOf(c);
    // First what leads there. After that nothing can be sent any more, whatever happens in between.
    permits.remove(id);
    widen.remove(id);
    return desk.go(c, '/ais', { words: `${name} is removed.`, kind: 'good' });
  });
}
