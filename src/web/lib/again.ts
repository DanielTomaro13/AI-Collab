import {
  MAX_AGENTS_PER_RUN,
  type AttachmentInfo,
  type AttachmentInput,
  type CouncilConfig,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RunRecord,
} from '../../shared/types.js';
import type { AccessOverview, RunAccessSnapshot } from '../../shared/access.js';
import { coverMissingSteps, readRunTeam, type ThreadTeam } from '../../shared/saved-teams.js';
import { isTextFile } from '../../shared/text-files.js';
import { describeAccessLeft } from './access.js';
import { readRunRouteDecision, runModeToIntent, type ComposerIntent } from './format.js';
import { canAskNow } from './linked.js';
import { intentOf } from './saved-teams.js';

/** A picture or text file that waits in the message box. */
export interface BoxFile {
  attachment: AttachmentInput;
  /** Only a picture has one. */
  previewUrl?: string;
}

/** Everything that is chosen for a message besides its text and pictures. */
export interface BoxChoices {
  intent: ComposerIntent;
  agents: ProviderId[];
  quality: QualityTier;
  councilConfig?: CouncilConfig;
  relayConfig?: RelayStepConfig[];
  webAccess: boolean;
  workspaceId: string | null;
  /** The saved team it was asked with. */
  team?: ThreadTeam | null;
}

/** What was chosen for a question that was sent. */
export function choicesOfRun(run: RunRecord): BoxChoices {
  const { councilConfig, relayConfig, access } = run.configSnapshot as {
    councilConfig?: CouncilConfig;
    relayConfig?: RelayStepConfig[];
    access?: Partial<RunAccessSnapshot>;
  };
  const alone = run.mode === 'parallel' && run.selectedAgents.length === 1;
  const team = readRunTeam(run);
  return {
    intent:
      readRunRouteDecision(run)?.policy === 'auto'
        ? 'auto'
        : alone
          ? 'single'
          : runModeToIntent(run.mode),
    agents: run.selectedAgents,
    quality: run.quality,
    councilConfig,
    relayConfig: relayConfig?.length ? relayConfig : undefined,
    webAccess: Boolean(access?.web),
    workspaceId: access?.projectId ?? null,
    team,
    ...(team ? choicesOfTeam(run, team, relayConfig ?? []) : {}),
  };
}

/** A team is asked as a whole, also when somebody of it was missing and others did the work. */
function choicesOfTeam(
  run: RunRecord,
  team: ThreadTeam,
  steps: RelayStepConfig[],
): Pick<BoxChoices, 'intent' | 'agents' | 'relayConfig'> {
  const { source, leftOut = [] } = readRunRouteDecision(run) ?? {};
  const away = leftOut.map(({ agent }) => agent);
  // An agent that is named in the text answers alone. The team stays chosen for the next question.
  const agents = source === 'mention' ? team.agents : [...new Set([...run.selectedAgents, ...away])];
  const alone = run.mode === 'parallel' && run.selectedAgents.length === 1;
  const mode = alone && agents.length > 1 ? team.mode : run.mode;
  const covered = coverMissingSteps(team.steps, team.agents.filter((id) => !away.includes(id))).steps;
  return {
    intent: intentOf(mode, agents),
    agents,
    relayConfig: mode === 'relay' ? (run.mode === 'relay' && !sameSteps(steps, covered) ? steps : team.steps) : undefined,
  };
}

function sameSteps(a: readonly RelayStepConfig[], b: readonly RelayStepConfig[]): boolean {
  const words = (steps: readonly RelayStepConfig[]) => JSON.stringify(steps.map((s) => [s.agentId, s.role, s.job]));
  return words(a) === words(b);
}

export function describeTryAgain(
  run: RunRecord,
  messages: readonly MessageRecord[],
  overview: AccessOverview | null = null,
): string {
  const goesOn =
    run.mode === 'relay' && messages.some((m) => m.kind === 'relay_step' && m.status === 'completed');
  // What the conversation has switched on now is meant for the next question, not for this one.
  const used = describeAccessLeft(run, choicesOfRun(run).agents, overview);
  return goesOn
    ? `Finished steps stay. The Relay goes on after them${used ? `, with the same choices (${used})` : ''}.`
    : `Starts from the beginning, with the same question, agents and choices${used ? ` (${used})` : ''}.`;
}

export interface OtherAgents {
  agents: ProviderId[];
  /** Whether the answer comes next to the others, or alone as a new question. */
  how: 'beside' | 'alone';
}

/** Who else can be asked the question of this run. */
export function otherAgents(
  run: RunRecord,
  messages: readonly MessageRecord[],
  providers: ProviderHealth[],
): OtherAgents {
  const available = canAskNow(providers);
  if (run.mode !== 'parallel') return { agents: available, how: 'alone' };
  const asked = new Set([...run.selectedAgents, ...messages.flatMap((m) => m.agentId ?? [])]);
  if (asked.size >= MAX_AGENTS_PER_RUN) return { agents: [], how: 'beside' };
  return { agents: available.filter((id) => !asked.has(id)), how: 'beside' };
}

/** Loads the pictures and files of a message that was sent, so that they can be sent once more. */
export async function loadSentFiles(files: readonly AttachmentInfo[]): Promise<BoxFile[]> {
  return Promise.all(
    files.map(async ({ id, filename, mimeType }) => {
      const res = await fetch(`/api/attachments/${encodeURIComponent(id)}`, {
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('It is no longer there.');
      const blob = await res.blob();
      const dataBase64 = await readBase64(blob);
      return toBoxFile({
        filename,
        mimeType: mimeType as AttachmentInput['mimeType'],
        sizeBytes: blob.size,
        dataBase64,
      });
    }),
  );
}

export function toBoxFile(attachment: AttachmentInput): BoxFile {
  if (isTextFile(attachment)) return { attachment };
  return {
    attachment,
    previewUrl: `data:${attachment.mimeType};base64,${attachment.dataBase64}`,
  };
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('It could not be read.'));
    reader.readAsDataURL(blob);
  });
}
