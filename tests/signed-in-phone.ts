import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { newDeviceCode } from '../src/server/security/owner-yes.js';
import type { AnswerResult, ConnectionsOverview, ToolCallView } from '../src/shared/connections.js';
import type { bootEngine } from './engine-harness.js';
import { newDevice, type Device } from './yes-device.js';

type Server = Pick<Awaited<ReturnType<typeof bootEngine>>, 'server'>;

/** A phone that is signed in, at the address where the app is open for it. */
export class Phone {
  readonly device: Device;
  readonly sessionId: string;
  readonly origin: string;
  private readonly token: string;

  constructor(private readonly t: Server, readonly label: string) {
    this.origin = `http://localhost:${new URL(t.server.baseUrl).port}`;
    this.device = newDevice(this.origin);
    this.token = `${label}-token`;
    this.sessionId = t.server.repo.createSession({
      tokenHash: createHash('sha256').update(this.token).digest('hex'), deviceLabel: label, expiresAt: Date.now() + 365 * 86_400_000,
    }).id;
  }

  async ask<T = { result?: AnswerResult; error?: { problem?: string; message: string } }>(route: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.origin}${route}`, {
      method,
      headers: { cookie: `ai_collab_session=${this.token}`, origin: this.origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  async setUp(): Promise<this> {
    const { credentialId, spki, alg } = this.device.key;
    const { code } = newDeviceCode(this.t.server.config.dataDir);
    expect((await this.ask('/api/yes-key', 'POST', { code, credentialId, spki, alg })).status).toBe(200);
    return this;
  }

  overview = async (thread?: string) => (await this.ask<ConnectionsOverview>(`/api/connections${thread ? `?thread=${thread}` : ''}`)).body;
  calls = async (thread: string) => (await this.ask<{ calls: ToolCallView[] }>(`/api/threads/${thread}/tool-calls`)).body.calls;

  /** As the screen does it: load, sign what stands there, send. */
  async use(thread: string | null, id: string) {
    const { challenge } = (await this.overview(thread ?? 'new')).connections.find((connection) => connection.id === id)!;
    return this.ask('/api/connections/use', 'POST', { thread, connection: id, proof: this.device.says(challenge!) });
  }

  /** Reads the question and signs. What it returns sends the answer. */
  async sign(thread: string, id: string, answer: 'once' | 'always') {
    const { digest, challenges } = (await this.calls(thread)).find((call) => call.id === id)!.question!;
    const proof = this.device.says(challenges![answer]);
    return () => this.ask(`/api/tool-calls/${id}/answer`, 'POST', { answer, digest, proof });
  }

  say = async (thread: string, id: string, answer: 'once' | 'always') => (await this.sign(thread, id, answer))();
}
