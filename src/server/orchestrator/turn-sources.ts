import path from 'node:path';
import {
  CitationSchema,
  MAX_ACTIVITY_PER_MESSAGE,
  MAX_CITATIONS_PER_MESSAGE,
  ToolActivitySchema,
  type Citation,
  type RunAccessSnapshot,
  type ToolActivity,
} from '../../shared/access.js';
import { TURN_MARKS } from '../../shared/file-name.js';
import { valuesOf } from '../../shared/types.js';
import { namesLink } from '../adapters/tool-use.js';
import { plainName } from '../connections/results.js';
import { redactSecrets, scanForSecrets, type SecretGuardMode } from '../hooks/secret-guard.js';

const MAX_LABEL_CHARS = 300;

export const WEB_AND_FILES_NOTICE =
  'This run can use both the web and your project files. Words from the files could end up in web searches.';

export const WEB_AND_ATTACHED_NOTICE =
  'This run can use the web. Words from the files you added could end up in web searches.';

/** True when text from the project folder can reach a search query, directly or through a teammate. */
export function mixesWebAndFiles(access: RunAccessSnapshot): boolean {
  const agents = valuesOf(access.agents);
  return agents.some((a) => a.web) && agents.some((a) => a.files || a.text);
}

/** What the owner should know when words from one place can reach another, directly or through a teammate. */
export function mixNotice(access: RunAccessSnapshot): string | null {
  const agents = valuesOf(access.agents);
  const services = (access.connections ?? [])
    .filter(({ id }) => agents.some((a) => a.connections?.includes(id)))
    .map(({ name }) => plainName(name));
  if (services.length === 0) return mixesWebAndFiles(access) ? WEB_AND_FILES_NOTICE : null;
  const places = [
    ...services,
    ...(agents.some((a) => a.files || a.text) ? ['your project files'] : []),
    ...(agents.some((a) => a.web) ? ['the web'] : []),
  ];
  if (places.length === 1) return null;
  const all = `${places.slice(0, -1).join(', ')} and ${places.at(-1)}`;
  return `This run can use ${all}. Words from one could end up in ${places.length === 2 ? 'the other' : 'another'}.`;
}

/** Puts lists of links together: each address once, with or without a last slash, in the order given. */
export function uniteCitations(...lists: ReadonlyArray<readonly Citation[] | undefined>): Citation[] {
  const byUrl = new Map<string, Citation>();
  for (const citation of lists.flatMap((list) => list ?? [])) {
    const address = citation.url.replace(/\/$/, '');
    const known = byUrl.get(address);
    if (!known || (!known.title && citation.title)) byUrl.set(address, citation);
  }
  return [...byUrl.values()];
}

/**
 * The links of an answer that was written from other agents' work: the ones its text names. When
 * it names none, all of them, those its author found first, so the limit cuts off what matters least.
 */
export function citeAnswer(
  text: string,
  own: readonly Citation[],
  given: readonly Citation[],
): Citation[] {
  const all = uniteCitations(own, given);
  const named = all.filter((c) => namesLink(text, c.url));
  return (named.length > 0 ? named : all).slice(0, MAX_CITATIONS_PER_MESSAGE);
}

/**
 * A model's text without the full path of the project folder, which is only ever shown on the Mac.
 * A path inside the folder becomes relative, and the folder itself is called by its name.
 */
export function withoutFolderPath(text: string, projectDir: string | null, projectName: string | null): string {
  if (!projectDir || !text.includes(projectDir)) return text;
  const folder = projectDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = projectName || path.basename(projectDir);
  // A slash is only dropped when a file or folder name follows it.
  return text.replace(new RegExp(`${folder}(/(?=\\.?[^\\s.,;:!?)\\]}'"\`*]))?`, 'g'), (_, slash) => (slash ? '' : name));
}

/** An agent's text as another agent receives it: followed by the links its author found. */
export function withSources(text: string, citations: readonly Citation[] | undefined): string {
  if (!citations || citations.length === 0 || !text.trim()) return text;
  const lines = citations.map((c) => {
    const title = c.title?.replace(/\s+/g, ' ').trim();
    return title ? `- ${title}: ${c.url}` : `- ${c.url}`;
  });
  return `${text}\n\nSources its author found on the web:\n${lines.join('\n')}`;
}

/** Stands with an answer whose changes were refused as a whole, whatever the files were. */
export const NO_CHANGE_KEPT: ToolActivity = { kind: 'change_file', outcome: 'refused' };
const isRefusedWhole = (a: ToolActivity): boolean => a.kind === 'change_file' && a.outcome === 'refused';

/**
 * An answer, followed by the files that its changes did not fit. The text says what the changes were
 * meant to do, so another agent would take for granted that the files have them.
 */
export function withMisfits(text: string, activity: readonly ToolActivity[] = []): string {
  const named = (outcome: ToolActivity['outcome']): string[] =>
    activity.flatMap((a) => (a.kind === 'change_file' && a.outcome === outcome ? [a.detail ?? 'a file'] : []));
  if (activity.some(isRefusedWhole)) {
    const earlier = named('used');
    const still = earlier.length > 0 ? ` They still have what its earlier version changed: ${earlier.join(', ')}` : '';
    return `${text}\n\nNone of the file changes of this answer were kept, so the files do not have them.${still}`;
  }
  const files = named('failed');
  if (files.length === 0) return text;
  return `${text}\n\nThe changes of this answer to these files did not fit, so the files do not have them: ${files.join(', ')}`;
}

/**
 * What a rewritten part did, and the files that did not fit before and that it left alone. That
 * nothing was kept before no longer holds once one of its changes is. Where nothing was kept now,
 * the files that it changed before stay in the list, because those changes are still there.
 */
export function keepMisfits(before: readonly ToolActivity[] = [], after: readonly ToolActivity[] = []): ToolActivity[] {
  const again = new Set(after.flatMap((a) => (a.kind === 'change_file' ? [a.detail] : [])));
  const kept = after.some((a) => a.kind === 'change_file' && a.outcome === 'used');
  const refused = !kept && [...after, ...before].some(isRefusedWhole);
  return [
    ...after,
    ...before.filter((a) => {
      if (a.kind !== 'change_file') return false;
      return a.outcome === 'failed' ? !again.has(a.detail) : refused;
    }),
  ];
}

/** A part of a team's work as another agent receives it. */
export const withFacts = (part: {
  text: string;
  citations?: readonly Citation[];
  activity?: readonly ToolActivity[];
}): string => withSources(withMisfits(part.text, part.activity), part.citations);

/** Collects what one turn used. Everything in it comes from a model or a web page, so it is checked. */
export class TurnRecorder {
  readonly citations: Citation[] = [];
  readonly activity: ToolActivity[] = [];

  constructor(
    private readonly opts: { secretGuardMode: SecretGuardMode; projectDir: string | null },
  ) {}

  /** Returns the link to show, or null when it is invalid, already known or one too many. */
  addCitation(raw: unknown): Citation | null {
    const parsed = CitationSchema.safeParse(this.withShortLabel(raw, 'title'));
    if (!parsed.success || this.citations.length >= MAX_CITATIONS_PER_MESSAGE) return null;
    const { url, title } = parsed.data;
    if (/[\s\p{Cc}]/u.test(url) || !URL.canParse(url)) return null;
    if (this.citations.some((c) => c.url === url)) return null;
    if (this.opts.secretGuardMode !== 'off' && scanForSecrets(url).hasSecrets) return null;
    const label = title && this.guard(title).trim();
    const citation: Citation = { url, ...(label ? { title: label } : {}) };
    this.citations.push(citation);
    return citation;
  }

  /** Returns the entry to show, or null when it is invalid, already known or one too many. */
  addActivity(raw: unknown): ToolActivity | null {
    const parsed = ToolActivitySchema.safeParse(this.withShortLabel(raw, 'detail'));
    if (!parsed.success || this.activity.length >= MAX_ACTIVITY_PER_MESSAGE) return null;
    const { kind, outcome, callId } = parsed.data;
    const detail = parsed.data.detail && this.guard(this.relative(kind, parsed.data.detail)).trim();
    const entry: ToolActivity = { kind, outcome, ...(detail ? { detail } : {}), ...(callId ? { callId } : {}) };
    // Each step in a connected service has its own row, also when it is the same step once more.
    const known = this.activity.some(
      (a) => a.kind === kind && a.outcome === outcome && a.detail === entry.detail && a.callId === callId,
    );
    if (known) return null;
    this.activity.push(entry);
    return entry;
  }

  /** What became of its file changes comes first, because a message keeps only so many entries. */
  addChanges(changes: readonly ToolActivity[]): void {
    const others = this.activity.splice(0);
    for (const change of changes) this.addActivity(change);
    this.activity.push(...others.slice(0, MAX_ACTIVITY_PER_MESSAGE - this.activity.length));
  }

  private withShortLabel(raw: unknown, key: 'title' | 'detail'): unknown {
    if (typeof raw !== 'object' || raw === null) return raw;
    const label = (raw as Record<string, unknown>)[key];
    if (typeof label !== 'string') return raw;
    return { ...raw, [key]: label.replace(TURN_MARKS, '').slice(0, MAX_LABEL_CHARS) };
  }

  private guard(text: string): string {
    if (this.opts.secretGuardMode === 'off') return text;
    return redactSecrets(text).redactedText.slice(0, MAX_LABEL_CHARS);
  }

  /** Adapters report paths inside the project folder; a full path is never stored or shown. */
  private relative(kind: ToolActivity['kind'], detail: string): string {
    const { projectDir } = this.opts;
    const inside = projectDir
      ? detail.replaceAll(`${projectDir}/`, '').replaceAll(projectDir, '.')
      : detail;
    return (kind === 'read_file' || kind === 'list_files') && path.isAbsolute(inside) ? '' : inside;
  }
}
