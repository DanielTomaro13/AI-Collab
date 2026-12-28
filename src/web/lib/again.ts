import type {
  AttachmentInfo,
  AttachmentInput,
  CouncilConfig,
  MessageRecord,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RelayStepConfig,
  RunRecord,
} from '../../shared/types.js';
import type { RunAccessSnapshot } from '../../shared/access.js';
import { isTextFile } from '../../shared/text-files.js';
import { listAvailableAgents, readRunRouteDecision, runModeToIntent, type ComposerIntent } from './format.js';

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
}

/** What was chosen for a question that was sent. */
export function choicesOfRun(run: RunRecord): BoxChoices {
  const { councilConfig, relayConfig, access } = run.configSnapshot as {
    councilConfig?: CouncilConfig;
    relayConfig?: RelayStepConfig[];
    access?: Partial<RunAccessSnapshot>;
  };
  const alone = run.mode === 'parallel' && run.selectedAgents.length === 1;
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
  };
}

export function describeTryAgain(run: RunRecord, messages: readonly MessageRecord[]): string {
  const goesOn =
    run.mode === 'relay' && messages.some((m) => m.kind === 'relay_step' && m.status === 'completed');
  return goesOn
    ? 'Finished steps stay. The Relay goes on after them.'
    : 'Starts from the beginning, with the same question, agents and choices.';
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
  const available = listAvailableAgents(providers);
  if (run.mode !== 'parallel') return { agents: available, how: 'alone' };
  const asked = new Set([...run.selectedAgents, ...messages.map((m) => m.agentId)]);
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
