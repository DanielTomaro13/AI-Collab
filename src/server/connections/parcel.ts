import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { readFrontMatter, type FrontMatter } from '../../shared/front-matter.js';
import { KNOWN_SERVICES } from '../../shared/known-services.js';
import { LIBRARY_LIMITS, type LibraryEntry, type LibraryItem, type Wish } from '../../shared/library.js';
import { showHidden } from '../changes/lines.js';
import { LibraryFileError, readItem } from '../library/read-item.js';
import type { Library } from '../library/types.js';
import { readEntries, type Found } from './found-here.js';
import { isObject } from './json-rpc.js';
import { withFiles, type FetchOptions, type FileSource, type ParcelFile, type ParcelFiles } from './parcel-files.js';
import { oneLine, plainText } from './tools.js';
import { ServiceError, type JsonObject } from './types.js';
import { count } from './words.js';

/** A skill or a role in a parcel. */
export interface ParcelText {
  /** With a new id. A name that is taken has to be changed before it goes into the library. */
  item: LibraryItem;
  /** Where exactly it lies. The same place later holds a newer version of it. */
  link: string;
  /** What belongs to it and does not come along: "3 scripts". */
  leftOut: string[];
  /** Why it may not work here. */
  doubt?: string;
  /** There was too much in the parcel, so not all of its texts were read. Alone it can be read whole. */
  isPartial?: true;
}

/** What somebody else made for agents, taken apart: a plugin, or a folder with skills. */
export interface Parcel {
  name: string;
  about: string;
  /** `at`: when it was changed last. */
  source: { link: string; commit?: string; at?: number };
  skills: ParcelText[];
  roles: ParcelText[];
  /** Services and programs. They are connected like any other, on the page on the Mac. */
  connections: Found[];
  /** What AI-Collab never runs: "2 hooks". */
  neverRun: string[];
  /** Everything else that is not taken, by its name. */
  leftOut: { what: string; why: string }[];
}

/** Many plugins or skills in one place. The owner picks one. */
export interface ParcelList {
  name: string;
  link: string;
  entries: { name: string; about: string; source: ParcelSource | null; /** Why it cannot be read. */ why?: string }[];
}

export type ParcelSource = FileSource & { /** What a list says about this one. */ said?: JsonObject };

const LISTS = ['.claude-plugin/', '.agents/plugins/', '.cursor-plugin/', '.grok-plugin/', ''].map((folder) => `${folder}marketplace.json`);
const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json', '.grok-plugin/plugin.json', 'plugin.json', 'gemini-extension.json'];
const CONNECTION_FILES = ['.mcp.json', 'mcp.json'];

const SCRIPT = /\.(?:sh|bash|zsh|fish|py|rb|[cm]?[jt]sx?|php|pl|ps1|bat|cmd|applescript|scpt|swift|go|rs|java|lua|r|jar|wasm|exe|dylib|so)$/i;
const TEXT = /\.(?:mdx?|markdown|txt|text|rst|adoc|json|jsonl|ya?ml|toml|csv|tsv|html?|xml|xsd|css|tex|tmpl|template)$/i;
const LICENCE = /^(?:licen[cs]e|copying|notice)\b/i;
const SKILL_FILE = /^skill\.md$/i;

const MOST_ITEM_FILES = 50;
/** So many skills outside of a plugin have nothing to do with each other. */
const MOST_SKILLS = 10;
/** A skill in the middle of a whole project does not own the project. */
const MOST_BESIDE = 100;

/** Only reads. Nothing of it is run, and no instruction in it is followed. */
export function readParcel(source: ParcelSource, o: FetchOptions = {}): Promise<Parcel | ParcelList> {
  return withFiles(source, (files) => new Reader(files, source.said).read(), o);
}

const text = (value: unknown, max: number = LIBRARY_LIMITS.description): string => (typeof value === 'string' ? oneLine(value, max) : '');
const texts = (value: unknown): string[] => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((one) => typeof one === 'string') : []);
/** `./skills/x/` as `skills/x`. Nothing for what leads out of the folder. */
const inside = (place: string): string | null => {
  const clean = path.posix.normalize(place.replace(/^\/+/, '')).replace(/\/$/, '').replace(/^\.$/, '');
  return clean.startsWith('..') || place.includes('\\') ? null : clean;
};
const join = (...parts: string[]): string => parts.filter(Boolean).join('/');
const dirOf = (file: string): string => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
const baseOf = (file: string): string => file.slice(file.lastIndexOf('/') + 1);
const isBelow = (file: string, folder: string): boolean => folder === '' || file.startsWith(`${folder}/`);
const isHidden = (file: string): boolean => file.split('/').some((part) => part.startsWith('.'));
const nameOf = (said: JsonObject): string => text(said.displayName, 80) || text(isObject(said.interface) ? said.interface.displayName : '', 80) || text(said.name, 80);

/** Where the texts of a parcel lie. */
interface Places {
  skills: string[];
  commands: string[];
  agents: string[];
}

class Reader {
  /** The files of this parcel, seen from its own folder. */
  private readonly files: ParcelFile[];
  private readonly at: string;
  private readonly only: string | null;
  private readonly leftOut: Parcel['leftOut'] = [];
  private readonly named = new Set<string>();

  constructor(
    private readonly all: ParcelFiles,
    private readonly said?: JsonObject,
  ) {
    const { place, files } = all;
    const isFile = files.some((file) => file.path === place);
    this.at = isFile ? dirOf(place) : place;
    this.only = isFile && !SKILL_FILE.test(baseOf(place)) ? baseOf(place) : null;
    this.files = files.filter((file) => isBelow(file.path, this.at)).map((file) => ({ ...file, path: this.at ? file.path.slice(this.at.length + 1) : file.path }));
  }

  async read(): Promise<Parcel | ParcelList> {
    if (this.files.length === 0) throw new LibraryFileError(`There is no “${showHidden(this.all.place)}” at this place.`);
    const heads = await this.readAll([...LISTS, ...MANIFESTS, ...CONNECTION_FILES]);
    // What was picked from a list can lie beside the list itself.
    const list = this.said ? undefined : LISTS.map((file) => readJson(heads.get(file))).find((one) => Array.isArray(one?.plugins));
    // A plugin often comes with a list that names only itself.
    const entries = list && !this.only ? this.entriesOf(list) : [];
    const own = entries.length === 1 && isObject(entries[0]!.source?.said) && this.isHere(entries[0]!.source) ? entries[0]!.source.said : null;
    if (list && entries.length > 0 && !own) return { name: nameOf(list) || this.lastName(), link: this.linkOf(''), entries };
    return this.takeApart(heads, own);
  }

  private async takeApart(heads: Map<string, string>, own: JsonObject | null): Promise<Parcel | ParcelList> {
    const manifests = MANIFESTS.flatMap((file) => readJson(heads.get(file)) ?? []);
    const said = own ?? this.said ?? {};
    const plugin: JsonObject = Object.assign({}, ...manifests.toReversed(), Object.keys(said).length > 0 ? said : {});
    const isPlugin = manifests.length > 0 || Object.keys(said).length > 0;
    const places = this.placesOf(plugin, isPlugin, ['skills', 'commands', 'agents'].some((name) => said[name] !== undefined));
    if (!isPlugin && places.skills.length > MOST_SKILLS) return this.listOf(places.skills);
    const skills = [...(await this.skillsAt(places.skills)), ...(await this.textsAt('skill', places.commands))];
    const roles = await this.textsAt('role', places.agents);
    const connections = await this.connectionsOf(plugin, heads);
    return {
      name: nameOf(plugin) || (skills.length === 1 && roles.length === 0 ? skills[0]!.item.title : this.lastName()),
      about: text(plugin.description),
      source: { link: this.linkOf(''), ...(this.all.commit ? { commit: this.all.commit } : {}), ...(this.all.at ? { at: this.all.at } : {}) },
      skills,
      roles,
      connections: connections.filter(({ what }) => what.kind !== 'no'),
      neverRun: this.neverRun(plugin, isPlugin),
      leftOut: [...this.leftOut, ...connections.flatMap(({ name, what }) => (what.kind === 'no' ? [{ what: name, why: what.why }] : []))],
    };
  }

  // --- Where things are ---

  /** The usual folders, and what the plugin names. When a list says exactly what belongs to it, only that counts. */
  private placesOf(plugin: JsonObject, isPlugin: boolean, isExact: boolean): Places {
    if (this.only) {
      const isRole = baseOf(this.at || this.all.link) === 'agents';
      return { skills: [], commands: isRole ? [] : [this.only], agents: isRole ? [this.only] : [] };
    }
    const files = this.files.filter(({ kind }) => kind === 'file' || kind === 'program' || kind === 'big').map((file) => file.path);
    const below = (folders: readonly string[], fits: (file: string) => boolean): string[] => files.filter((file) => fits(file) && folders.some((folder) => file === folder || isBelow(file, folder)));
    const named = (name: string, usual: string[]): string[] => [...(isExact ? [] : usual), ...texts(plugin[name]).flatMap((place) => inside(place) ?? [])];
    const isSkill = (file: string): boolean => SKILL_FILE.test(baseOf(file));
    const isText = (file: string): boolean => /\.md$/i.test(file) && !/^(?:readme|changelog|claude|agents)\.md$/i.test(baseOf(file));
    const own = files.filter((file) => isSkill(file) && !file.includes('/'));
    if (isPlugin) {
      const skills = below(named('skills', ['skills']), isSkill);
      return {
        skills: isExact ? skills : [...new Set([...own, ...skills])],
        commands: below(named('commands', ['commands']), isText),
        agents: below(named('agents', ['agents']), isText),
      };
    }
    // Skills lie anywhere in a project, and the folders of the apps for them are hidden.
    const [open, hidden] = [files.filter((file) => !isHidden(file)), files.filter(isHidden)];
    const from = [open, hidden].find((some) => some.some(isSkill) || below(['commands', 'agents'], isText).some((file) => some.includes(file))) ?? hidden;
    const homes = from === open ? [''] : ['.claude/', '.cursor/', '.codex/', '.agents/', '.gemini/', '.grok/'];
    return {
      skills: from.filter(isSkill),
      commands: below(homes.map((home) => `${home}commands`), isText),
      agents: below(homes.map((home) => `${home}agents`), isText),
    };
  }

  // --- Skills and roles ---

  private async skillsAt(places: readonly string[]): Promise<ParcelText[]> {
    const found = await this.readAll(places);
    const skills: ParcelText[] = [];
    for (const place of places) {
      const folder = dirOf(place);
      // What lies deeper with a skill of its own belongs to that one.
      const inner = places.filter((other) => other !== place && isBelow(other, folder)).map(dirOf);
      const beside = this.files.filter((file) => file.path !== place && isBelow(file.path, folder) && !inner.some((other) => isBelow(file.path, other)));
      const own = folder === '' && beside.length > MOST_BESIDE ? beside.filter((file) => !file.path.includes('/')) : beside;
      const skill = await this.textOf('skill', place, found.get(place), own.map((file) => ({ ...file, path: folder ? file.path.slice(folder.length + 1) : file.path })), folder);
      if (skill) skills.push(skill);
    }
    return skills;
  }

  private async listOf(places: readonly string[]): Promise<ParcelList> {
    const found = await this.readAll(places);
    const entries = places.map((place) => {
      const { head } = readFrontMatter(found.get(place) ?? '', { lenient: true });
      const link = this.linkOf(dirOf(place));
      return { name: text(head.name, 80) || text(baseOf(dirOf(place)), 80), about: text(head.description, 400), source: this.all.commit ? { link } : { folder: link } };
    });
    return { name: this.lastName(), link: this.linkOf(''), entries };
  }

  private async textsAt(kind: 'skill' | 'role', places: readonly string[]): Promise<ParcelText[]> {
    const found = await this.readAll(places);
    const read = await Promise.all(places.map((place) => this.textOf(kind, place, found.get(place), [], dirOf(place))));
    return read.filter((one) => one !== null);
  }

  private async textOf(kind: 'skill' | 'role', place: string, file: string | undefined, beside: ParcelFile[], folder: string): Promise<ParcelText | null> {
    this.named.add(place);
    for (const { path: name } of beside) this.named.add(join(folder, name));
    const refuse = (why: string): null => {
      this.leftOut.push({ what: showHidden(join(this.at, place)), why });
      return null;
    };
    if (file === undefined) return refuse('It is not a text, or there was too much to read at once.');
    const own = SKILL_FILE.test(baseOf(place)) ? baseOf(join(this.at, folder)) || this.lastName() : baseOf(place).replace(/\.md$/i, '');
    const head = readFrontMatter(file, { lenient: true });
    if (!head.body) return refuse('There is nothing in it.');
    if (kind === 'role' && !head.head.description) return refuse('It does not say what it is for, so it may not be a role.');
    if (head.body.length > LIBRARY_LIMITS.imported) return refuse(`It is too long: ${size(head.body)}, and ${size(LIBRARY_LIMITS.imported)} are possible.`);
    const read = readForeign(kind, own, file);
    if (!read) return refuse('It is written in a way that AI-Collab cannot read.');
    const { item, unknown } = read;
    const { files, leftOut, isPartial } = await this.filesOf(item.text, beside, folder);
    const doubt = doubtAbout(head, item.text, beside);
    return {
      item: { ...item, helps: wishesOf(head), ...(files.length > 0 ? { files } : {}) },
      link: this.linkOf(SKILL_FILE.test(baseOf(place)) ? folder : place),
      leftOut: [...leftOut, ...(unknown.length > 0 ? [`${unknown.length === 1 ? 'the setting' : 'the settings'} ${unknown.map(showHidden).join(', ')}`] : [])],
      ...(doubt ? { doubt } : {}),
      ...(isPartial ? { isPartial } : {}),
    };
  }

  /**
   * The texts beside a skill that it speaks of, or that one of them speaks of: they go along with every message for which
   * the skill is chosen. What does not fit is named and never cut.
   */
  private async filesOf(words: string, beside: ParcelFile[], folder: string): Promise<{ files: { path: string; text: string }[]; leftOut: string[]; isPartial: boolean }> {
    const isPart = ({ path: name, kind }: ParcelFile): boolean => kind === 'file' && TEXT.test(name) && !SCRIPT.test(name) && !LICENCE.test(baseOf(name));
    const open = new Set(beside.filter(isPart).map((file) => file.path));
    const files: { path: string; text: string }[] = [];
    const [tooLong, unread]: [string[], string[]] = [[], []];
    let room = LIBRARY_LIMITS.imported - words.length;
    for (let next = spokenOf(open, words); next.length > 0; next = spokenOf(open, files.map((file) => file.text).join('\n'))) {
      const found = await this.readAll(next.map((name) => join(folder, name)));
      for (const name of next) {
        open.delete(name);
        const content = found.get(join(folder, name));
        if (content === undefined) unread.push(name);
        else if (content.length > room || files.length >= MOST_ITEM_FILES || name.length > 200) tooLong.push(name);
        else {
          files.push({ path: name, text: content });
          room -= content.length;
        }
      }
    }
    const others = beside.filter((file) => !isPart(file));
    return { files, leftOut: [...inKinds(others), ...named(tooLong, 'too long'), ...named(unread, 'not read'), ...named([...open], 'not used by it')], isPartial: unread.length > 0 };
  }

  // --- Services and programs ---

  private async connectionsOf(plugin: JsonObject, heads: Map<string, string>): Promise<Found[]> {
    const said: unknown[] = Array.isArray(plugin.mcpServers) ? plugin.mcpServers : [plugin.mcpServers];
    const places = texts(said).flatMap((place) => inside(place) ?? []);
    const more = await this.readAll(places);
    const files = [...CONNECTION_FILES.map((file) => heads.get(file)), ...places.map((place) => more.get(place))];
    const lists = [...said.filter((one): one is JsonObject => isObject(one)), ...files.map(readJson).filter((one) => one !== null)];
    // Some files hold the list alone.
    const found = lists.flatMap((list) => readEntries(isObject(list.mcpServers) ? list.mcpServers : list));
    return found.filter((one, i) => found.findIndex(({ id, name }) => id === one.id || name === one.name) === i);
  }

  /** What lies in the folder of a skill is named there. A project that is no plugin has much that is none of our business. */
  private neverRun(plugin: JsonObject, isPlugin: boolean): string[] {
    if (!isPlugin) return [];
    const isAside = (name: string): boolean => name.split('/').some((part) => /^(?:tests?|docs?|\.github)$/.test(part));
    const scripts = this.files.filter((file) => isScript(file) && !this.named.has(file.path) && !isAside(file.path)).length;
    const hooks = this.files.filter(({ path: name }) => /(?:^|\/)hooks\/[^/]+\.json$/.test(name)).length || (plugin.hooks === undefined ? 0 : 1);
    return [...(scripts > 0 ? [count(scripts, 'script')] : []), ...(hooks > 0 ? [count(hooks, 'hook')] : [])];
  }

  // --- Lists of plugins ---

  private entriesOf(list: JsonObject): ParcelList['entries'] {
    const root = isObject(list.metadata) ? text(list.metadata.pluginRoot) : '';
    return (list.plugins as unknown[]).filter((one): one is JsonObject => isObject(one)).map((entry) => {
      const source = this.sourceOf(entry.source, root);
      const about = text(entry.description, 400);
      const name = nameOf(entry) || 'Without a name';
      return typeof source === 'string' ? { name, about, source: null, why: source } : { name, about, source: { ...source, said: entry } };
    });
  }

  /** Where one entry of a list lies, or why it cannot be reached. */
  private sourceOf(source: unknown, root: string): FileSource | string {
    const here = (place: string): FileSource | string => {
      const clean = inside(place);
      if (clean === null) return 'It lies outside of this place.';
      const to = join(this.at, clean);
      if (this.all.files.some((file) => file.kind === 'link' && (file.path === to || isBelow(to, file.path)))) return 'It lies outside of this place.';
      if (!this.all.commit) return { folder: to ? `${this.all.link}/${to}` : this.all.link };
      return { link: `${this.all.link}${to ? `#${to}` : ''}` };
    };
    if (typeof source === 'string') return here(root && !source.startsWith('.') ? `${root}/${source}` : source);
    if (!isObject(source)) return 'It does not say where it is.';
    const [url, place, ref, sha] = [text(source.url), text(source.path), text(source.ref), text(source.sha)];
    if (source.source === 'local' || source.type === 'local') return here(place);
    const from = source.source === 'github' ? `https://github.com/${text(source.repo)}` : url;
    if (!/^https:\/\//.test(from)) return 'It does not come from a link that begins with https://.';
    const folder = inside(place);
    if (folder === null) return 'It lies outside of this place.';
    const branch = ref && !/^[0-9a-f]{40}$/.test(ref) ? `/tree/${encodeURIComponent(ref.replace(/^refs\/(?:heads|tags)\//, ''))}` : '';
    const commit = [sha, ref].find((one) => /^[0-9a-f]{40}$/.test(one));
    return { link: `${from.replace(/\.git$|\/$/g, '')}${branch}${folder ? `#${folder}` : ''}`, ...(commit ? { commit } : {}) };
  }

  /** The entry of a list is what the list itself lies in. */
  private isHere(source: ParcelSource | null): source is ParcelSource {
    if (!source) return false;
    return 'folder' in source ? source.folder === this.linkOf('') : source.link === this.linkOf('');
  }

  // --- Small things ---

  private readAll(places: readonly string[]): Promise<Map<string, string>> {
    const there = new Set(this.files.filter(({ kind }) => kind === 'file' || kind === 'program').map((file) => file.path));
    const wanted = places.filter((place) => there.has(place));
    return this.all.read(wanted.map((place) => join(this.at, place))).then((found) => new Map(wanted.flatMap((place) => {
      const content = found.get(join(this.at, place));
      return content === undefined ? [] : [[place, content]];
    })));
  }

  private linkOf(place: string): string {
    const whole = join(this.at, place);
    if (!whole) return this.all.link;
    return this.all.commit ? `${this.all.link}#${whole}` : `${this.all.link}/${whole}`;
  }

  private lastName(): string {
    return text(baseOf(this.at) || baseOf(this.all.link.replace(/\/tree\/[^/]+$/, '')), 80) || 'Skills';
  }
}

function readJson(file: string | undefined): JsonObject | null {
  if (file === undefined) return null;
  try {
    const value: unknown = JSON.parse(file.replace(/^\uFEFF/, ''));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const isScript = ({ path: name, kind }: ParcelFile): boolean => kind !== 'link' && (SCRIPT.test(name) || (kind === 'program' && !TEXT.test(name)));

function inKinds(files: readonly ParcelFile[]): string[] {
  const scripts = files.filter(isScript).length;
  const links = files.filter(({ kind }) => kind === 'link').length;
  const others = files.filter((file) => file.kind !== 'link' && !isScript(file)).map((file) => file.path);
  return [
    ...(scripts > 0 ? [count(scripts, 'script')] : []),
    ...(links > 0 ? [`${count(links, 'link')} to somewhere else`] : []),
    ...named(others),
  ];
}

/** Named with its name, or with the folder it lies in. */
const spokenOf = (names: ReadonlySet<string>, words: string): string[] =>
  [...names].filter((name) => words.includes(baseOf(name)) || (name.includes('/') && words.includes(`${baseOf(dirOf(name))}/`)));

const MOST_NAMED = 5;
const named = (files: readonly string[], why?: string): string[] => [
  ...files.slice(0, MOST_NAMED).map((file) => (why ? `${showHidden(file)} (${why})` : showHidden(file))),
  ...(files.length > MOST_NAMED ? [`${count(files.length - MOST_NAMED, 'more file')}${why ? ` (${why})` : ''}`] : []),
];

export const size = (what: string | number): string => `${(typeof what === 'string' ? what.length : what).toLocaleString('en-US')} characters`;

// --- One text ---

/** What is shown in lists loses signs that nobody can see. The words themselves stay as they are, and the page marks them. */
function readForeign(kind: 'skill' | 'role', name: string, file: string): { item: LibraryItem; unknown: string[] } | null {
  try {
    const { item, leftOut } = readItem(kind, name, file, { lenient: true });
    const { title, card, description } = item;
    return {
      item: { ...item, id: randomUUID(), title: text(title, LIBRARY_LIMITS.title) || 'Without a name', card: text(card), description: plainText(description, LIBRARY_LIMITS.description) },
      unknown: leftOut,
    };
  } catch (error) {
    if (error instanceof LibraryFileError) return null;
    throw error;
  }
}

const toolsIn = ({ head }: FrontMatter): string => [head['allowed-tools'], head.tools].flatMap((value) => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])).join(' ');

/** What it would like to have. It is only said, and gives it nothing. */
function wishesOf(head: FrontMatter): Wish[] {
  const tools = toolsIn(head);
  const services = [...tools.matchAll(/mcp__(?:plugin_)?([a-z\d-]+)/gi)].flatMap(([, name]) => KNOWN_SERVICES.find(({ key }) => key === name!.toLowerCase())?.key ?? []);
  return [
    ...(/\bWeb(?:Fetch|Search)\b/.test(tools) ? (['web'] as const) : []),
    ...(/\b(?:Read|Edit|Write|Glob|Grep)\b/.test(tools) ? (['folder'] as const) : []),
    ...[...new Set(services)].map((key): Wish => `connection:${key}`),
  ].slice(0, 10);
}

function doubtAbout(head: FrontMatter, words: string, beside: readonly ParcelFile[]): string | null {
  // `!` in front of a command fills in what it prints.
  if (/\b(?:Bash|Shell|Terminal|execute)\b/.test(toolsIn(head)) || /(?:^|\s)!`[^`]+`/.test(words)) return 'it asks for commands';
  if (beside.some((file) => isScript(file) && (words.includes(file.path) || words.includes(baseOf(file.path))))) return 'it uses scripts, and those do not come along';
  return null;
}

// --- Into the library ---

/** What the library has from the same place. */
export const alreadyThere = (one: ParcelText, library: Library): LibraryEntry | undefined =>
  library.list().find(({ item, source }) => item.kind === one.item.kind && source?.link === one.link);

/** The words of an item as one text, for comparing. */
export const wholeText = ({ description, text: words, files = [] }: LibraryItem): string =>
  [description, words, ...files.map((file) => `# File: ${file.path}\n\n${file.text}`)].filter(Boolean).join('\n\n');

/**
 * Puts what the owner chose into the library. Ids, as they stand in the parcel. Something from the same place takes the
 * place of its older version, and nothing else is ever written over.
 */
export function takeParcel(parcel: Parcel, chosen: { skills: string[]; roles: string[] }, library: Library): void {
  const parts = [...parcel.skills.filter(({ item }) => chosen.skills.includes(item.id)), ...parcel.roles.filter(({ item }) => chosen.roles.includes(item.id))];
  const { commit } = parcel.source;
  for (const one of parts) {
    const { item, link, leftOut } = one;
    const before = alreadyThere(one, library);
    try {
      library.save(item.kind, before?.item.id ?? item.id, { item, source: { link, ...(commit ? { commit } : {}), leftOut } }, before?.updatedAt ?? undefined);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== ERROR_CODES.SECRET_DETECTED) throw error;
      throw new ServiceError('refused', `There is something in “${item.title}” that looks like a key or a password. Such a text does not go into the library.`);
    }
  }
}
