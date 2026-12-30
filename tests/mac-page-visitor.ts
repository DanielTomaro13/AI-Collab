import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error jsdom has no types here
import { JSDOM } from 'jsdom';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { openMacPage, type MacPage, type MacPageDeps } from '../src/server/connections/mac-page.js';
import { callDigest } from '../src/server/connections/digest.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord, JsonObject, NewCall } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';

/** The page on the Mac with data of its own, and somebody who reads it and presses its buttons. */

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function send(address: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(address, { method: o.method ?? 'GET', headers: o.headers, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end(o.body);
  });
}

const IN_LINES = new Set(['#text', 'STRONG', 'CODE']);

/** What one reads, with a space wherever something new begins on the screen. */
function words(element: Element | null): string {
  const textOf = (node: Node): string =>
    node.nodeValue ?? [...node.childNodes].map((child) => (IN_LINES.has(child.nodeName) ? textOf(child) : ` ${textOf(child)} `)).join('');
  return element ? textOf(element).replace(/\s+/g, ' ').trim() : '';
}
/** The colours are looked at in a real browser. */
const read = (html: string, url: string): Document => new JSDOM(html.replace(/<style>.*?<\/style>/s, ''), { url }).window.document as Document;

/** What a browser does, as far as this page needs it: links, forms, and pages that ask to be loaded again. */
export class Visitor {
  document = read('', 'http://localhost');
  at = '';
  status = 0;

  async open(address: string | URL): Promise<this> {
    return this.follow(String(address), await send(String(address)));
  }

  get text(): string {
    return words(this.document.body);
  }

  get title(): string {
    return words(this.document.querySelector('h1'));
  }

  /** What went wrong, or what was done. */
  get note(): string {
    return words(this.document.querySelector('[role="alert"], p[role="status"]'));
  }

  link(name: string): HTMLAnchorElement {
    return this.named('a', name) as HTMLAnchorElement;
  }

  /** Presses a link or a button. `typed` is put into the form of the button first. */
  async press(name: string, typed: Record<string, string | boolean> = {}): Promise<this> {
    const pressed = this.named('a, button', name);
    if (pressed.tagName === 'A') return this.open(new URL(pressed.getAttribute('href')!, this.at).href);
    const form = pressed.closest('form')!;
    for (const [field, value] of Object.entries(typed)) this.fill(form, field, value);
    const { FormData } = this.document.defaultView!;
    const data = new FormData(form, pressed as HTMLButtonElement);
    const fields = new URLSearchParams([...data.entries()].map(([field, value]) => [field, String(value)]));
    const address = new URL(form.getAttribute('action')!, this.at).href;
    if (form.getAttribute('method') === 'get') return this.open(`${address}?${fields.toString()}`);
    return this.follow(address, await send(address, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(this.at).origin },
      body: fields.toString(),
    }));
  }

  private named(selector: string, name: string): Element {
    const all = [...this.document.querySelectorAll(selector)];
    const found = all.find((element) => words(element) === name) ?? all.find((element) => words(element).startsWith(name));
    if (!found) throw new Error(`There is no “${name}” on this page:\n${this.text}`);
    return found;
  }

  private fill(form: HTMLFormElement, field: string, value: string | boolean): void {
    const inputs = [...form.querySelectorAll<HTMLInputElement>('input, textarea')].filter((input) => input.name === field);
    if (inputs.length === 0) throw new Error(`There is no field “${field}” in this form.`);
    for (const input of inputs) {
      if (input.type === 'radio') input.checked = input.value === value;
      else if (input.type === 'checkbox') input.checked = value === true;
      else input.value = String(value);
    }
  }

  private async follow(address: string, answer: Answer): Promise<this> {
    const { location } = answer.headers;
    if (location) return this.open(new URL(location, address).href);
    this.document = read(answer.body, address);
    [this.at, this.status] = [address, answer.status];
    if (!this.document.querySelector('meta[http-equiv="refresh"]') || !address.includes('/wait/')) return this;
    await new Promise((resolve) => setTimeout(resolve, 100));
    return this.open(address);
  }
}

export interface MacWorld {
  dir: string;
  config: AppConfig;
  db: DbClient;
  store: ConnectionStore;
  page: MacPage;
  /** Has the start of the page open. */
  visitor: Visitor;
  close(): Promise<void>;
}

export async function openMac(o: Partial<MacPageDeps> = {}): Promise<MacWorld> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-mac-page-')));
  const config = loadConfig(
    { AI_COLLAB_DATA_DIR: path.join(dir, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox') },
    { envFilePath: null, baseEnv: {} },
  );
  const db = new DbClient(config.paths.dbPath);
  const page = await openMacPage({ config, db, port: 0, ...o });
  const visitor = await new Visitor().open(page.url);
  return {
    dir,
    config,
    db,
    store: new ConnectionStore(db),
    page,
    visitor,
    async close() {
      await page.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let counted = 0;
/** A step of an agent in the conversation `t` that waits for a yes. */
export function askFor(mac: MacWorld, connection: ConnectionRecord, args: JsonObject = { title: 'Offsite' }, over: Partial<NewCall> = {}): NewCall {
  mac.db.run(`INSERT OR IGNORE INTO threads (id, title, created_at, updated_at, connections_json) VALUES ('t', 'Trip to Rome', 1, 1, ?)`, JSON.stringify({ [connection.id]: [] }));
  const tool = connection.tools.find(({ name }) => name === (over.tool ?? 'create-page'))!;
  const call: NewCall = {
    id: `call-${(counted += 1)}`, threadId: 't', runId: 'r', messageId: 'm', agentId: 'claude', connectionId: connection.id, connectionName: connection.name,
    tool: tool.name, title: tool.title, looks: tool.looks, argsJson: JSON.stringify(args), digest: callDigest(connection.id, tool, args), state: 'waiting',
    askedAt: Date.now() + counted, untilAt: Date.now() + 600_000, ...over,
  };
  mac.store.insertCall(call);
  return call;
}
