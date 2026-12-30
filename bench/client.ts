import type { AccessOverview } from '../src/shared/access.js';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RunMode,
  RunRecord,
  RunRoundRecord,
  SteerTarget,
  ThreadRecord,
} from '../src/shared/types.js';
import type { WorkflowView } from '../src/shared/workflows.js';

export interface ThreadDetail {
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workflows?: WorkflowView[];
}

/** What is chosen for a conversation before its first message. */
export interface ThreadChoices {
  /** Id of a role in the library. */
  role?: string;
  /** Id of a project folder. */
  workspaceId?: string;
  webAccess?: boolean;
}

export interface StartRunBody {
  content: string;
  quality: QualityTier;
  routing: 'auto' | 'manual';
  mode?: RunMode;
  selectedAgents?: ProviderId[];
  /** Ids of skills in the library, for this message only. */
  skills?: string[];
}

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiFailure';
  }
}

/** The same HTTP calls the app makes, authenticated with the isolated server's own CLI token. */
export class BenchClient {
  constructor(
    private readonly baseUrl: string,
    private readonly cliToken: string,
  ) {}

  private async call<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: {
        'X-AI-Collab-CLI-Token': this.cliToken,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
    if (!res.ok) {
      throw new ApiFailure(res.status, json.error?.code ?? `HTTP_${res.status}`, json.error?.message ?? res.statusText);
    }
    return json;
  }

  /** `probe` starts each CLI once to see whether it responds. Without it, only pauses and limits are current. */
  async health(probe: boolean): Promise<ProviderHealth[]> {
    const route = `/api/providers/health${probe ? '?refresh=1' : ''}`;
    return (await this.call<{ providers: ProviderHealth[] }>('GET', route)).providers;
  }

  /**
   * A title is always given, so the app never spends a model call on naming the thread. Nobody is
   * there to check a team's plan during a benchmark, so its runs never wait for that.
   */
  async createThread(title: string, choices: ThreadChoices = {}): Promise<string> {
    const body = { title, planCheck: 'never', ...choices };
    return (await this.call<{ thread: ThreadRecord }>('POST', '/api/threads', body)).thread.id;
  }

  getThread(threadId: string): Promise<ThreadDetail> {
    return this.call('GET', `/api/threads/${threadId}`);
  }

  async startRun(threadId: string, body: StartRunBody): Promise<RunRecord> {
    return (await this.call<{ run: RunRecord }>('POST', `/api/threads/${threadId}/runs`, body)).run;
  }

  async stopRun(runId: string): Promise<void> {
    await this.call('POST', `/api/runs/${runId}/stop`, { reason: 'benchmark' });
  }

  /** `agents`: whoever is ready, the best first. */
  async startWorkflow(
    threadId: string,
    body: { id: string; workflowId: string; question: string; agents: ProviderId[] },
  ): Promise<void> {
    await this.call('POST', `/api/threads/${threadId}/workflows`, body);
  }

  async stopWorkflow(id: string): Promise<void> {
    await this.call('POST', `/api/workflows/${id}`, { do: 'stop' });
  }

  async access(): Promise<AccessOverview> {
    return this.call('GET', '/api/access');
  }

  async interject(runId: string, content: string): Promise<SteerTarget> {
    const body = { content, mode: 'steer' };
    return (await this.call<{ appliedTo: SteerTarget }>('POST', `/api/runs/${runId}/interject`, body)).appliedTo;
  }

  async anotherRound(runId: string, steerPrompt: string): Promise<void> {
    await this.call('POST', `/api/runs/${runId}/round`, { steerPrompt });
  }
}
