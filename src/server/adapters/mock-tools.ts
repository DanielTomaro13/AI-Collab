import { randomUUID } from 'node:crypto';
import type { AdapterTurnRequest } from '../../shared/types.js';
import { currentRequest } from './mock-changes.js';

/** `[[tool notes_search {"query":"offsite"}]]` in a question makes the stand-in call this tool, as a real agent would. */
const WISH = /\[\[tool\s+([\w-]+)\s*(\{[\s\S]*?\})?\s*\]\]/g;

/** `params` goes out as it is written, so that a test can send what no program would. */
async function ask({ port, key }: { port: number; key: string }, method: string, params: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: `{"jsonrpc":"2.0","id":"${randomUUID()}","method":"${method}","params":${params}}`,
    signal,
  });
  const text = await res.text();
  const last = text.split('\n').findLast((line) => line.startsWith('data: '));
  const reply = JSON.parse(last?.slice(6) ?? text) as { result?: { content?: { text: string }[] }; error?: { message: string } };
  return reply.error?.message ?? reply.result?.content?.map((part) => part.text).join('\n') ?? '';
}

/** Says hello as a real program does, and then calls one tool after the other. `args`: JSON. */
export async function openTools({ port, key }: { port: number; key: string }, signal: AbortSignal): Promise<(name: string, args: string) => Promise<string>> {
  await ask({ port, key }, 'initialize', '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mock","version":"1"}}', signal);
  await ask({ port, key }, 'tools/list', '{}', signal);
  return (name, args) => ask({ port, key }, 'tools/call', `{"name":"${name}","arguments":${args}}`, signal);
}

/** Calls the tools that the question names, one after the other, and gives back what came of each. */
export async function useWishedTools(req: AdapterTurnRequest): Promise<string[]> {
  if (!req.gateway) return [];
  const call = await openTools(req.gateway, req.signal);
  const answers: string[] = [];
  for (const [, name = '', args = '{}'] of currentRequest(req.prompt).matchAll(WISH)) answers.push(await call(name, args));
  return answers;
}

export const wishesTools = (req: AdapterTurnRequest): boolean => currentRequest(req.prompt).search(WISH) >= 0;
