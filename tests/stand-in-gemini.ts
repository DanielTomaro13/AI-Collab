import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

/** A tool as the program under test describes it to its model. */
export interface DeclaredTool {
  name: string;
  parameters: Schema;
}

interface Schema {
  type?: string;
  enum?: string[];
  items?: Schema;
  minItems?: number | string;
  properties?: Record<string, Schema>;
  required?: string[];
}

interface Part {
  text?: string;
  functionCall?: { name: string; args?: unknown };
  functionResponse?: { name: string; response?: unknown };
}

interface GeminiRequest {
  contents?: Array<{ role?: string; parts?: Part[] }>;
  tools?: Array<{ functionDeclarations?: Array<Record<string, unknown>> }>;
}

/** What the "model" does when it sees the owner's prompt: call one tool, or just answer, with these words. */
export type Script = (tools: DeclaredTool[], told: string) => { name: string; args: unknown } | string | null;

/** The next call, each time that something came back, or null. `results`: everything that has come so far. */
export type NextCall = (results: string[], tools: DeclaredTool[]) => { name: string; args: unknown } | null;

/**
 * Speaks enough of the Gemini protocol to play the model for a real `agy`, on this computer only.
 * It asks for one tool call, or for one after the other, and keeps what the program sent back.
 */
export async function startStandInGemini(marker: string) {
  let script: Script = () => null;
  let goesOn: NextCall | null = null;
  let says = (_told: string, _results: string[]): string => 'Finished.';
  let tools: DeclaredTool[] = [];
  let results: string[] = [];
  let told = '';
  const paths = new Set<string>();

  const answer = (request: GeminiRequest): Part[] => {
    const parts = (request.contents ?? []).flatMap((content) => content.parts ?? []);
    const responses = parts.filter((part) => part.functionResponse);
    if (!parts.some((part) => part.text?.includes(marker))) return [{ text: 'ok' }];
    told = parts.map((part) => part.text ?? '').join('\n');
    const declared = (request.tools ?? []).flatMap((entry) => entry.functionDeclarations ?? []);
    if (declared.length > 0) {
      tools = declared.map((tool) => {
        return { name: String(tool.name), parameters: (tool.parameters ?? tool.parametersJsonSchema ?? {}) as Schema };
      });
    }
    if (responses.length > 0) results = responses.map((part) => JSON.stringify(part.functionResponse?.response ?? null));
    if (goesOn) {
      const next = goesOn(responses.length > 0 ? results : [], tools);
      return [next ? { functionCall: { name: next.name, args: next.args } } : { text: says(told, results) }];
    }
    if (responses.length > 0) {
      return [{ text: says(told, results) }];
    }
    const call = script(tools, told);
    if (!call || typeof call === 'string') return [{ text: call ?? says(told, []) }];
    return [{ functionCall: { name: call.name, args: call.args } }];
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      paths.add(`${req.method} ${url.split('?')[0]}`);
      if (!/:(streamGenerateContent|generateContent)/.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [], totalTokens: 1 }));
        return;
      }
      const reply = {
        candidates: [{ index: 0, content: { role: 'model', parts: answer(JSON.parse(body) as GeminiRequest) }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
        modelVersion: 'stand-in',
      };
      const stream = url.includes(':streamGenerateContent');
      res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      res.end(stream ? `data: ${JSON.stringify(reply)}\r\n\r\n` : JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    paths,
    play(next: Script, answer: typeof says = () => 'Finished.') {
      goesOn = null;
      script = next;
      says = answer;
      results = [];
    },
    /** One call after the other. The answer comes when there is none any more. */
    playOn(next: NextCall, answer: typeof says = () => 'Finished.') {
      goesOn = next;
      says = answer;
      results = [];
    },
    get tools() {
      return tools;
    },
    /** What the program sent with the owner's prompt. */
    get told() {
      return told;
    },
    /** What the program told the model about the tool call. */
    get results() {
      return results;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Arguments that a tool accepts and that point at this file wherever something can. */
export function argumentsFor(tool: DeclaredTool, file: string): unknown {
  const typeOf = (schema: Schema) => String(schema.type ?? 'string').toLowerCase();
  const value = (key: string, schema: Schema): unknown => {
    const type = typeOf(schema);
    if (type === 'object') {
      // Numbers and groups of options that may be left out would choose a part of the file, or not fit together.
      const wanted = Object.entries(schema.properties ?? {}).filter(
        ([name, inner]) => schema.required?.includes(name) || !['object', 'integer', 'number'].includes(typeOf(inner)),
      );
      return Object.fromEntries(wanted.map(([name, inner]) => [name, value(name, inner)]));
    }
    if (type === 'array') return Array.from({ length: Math.max(1, Number(schema.minItems ?? 1)) }, () => value(key, schema.items ?? {}));
    if (type === 'boolean') return false;
    if (type === 'integer' || type === 'number') return 1;
    if (schema.enum?.length) return schema.enum[0];
    if (/command/i.test(key)) return `cat ${file}`;
    if (/url/i.test(key)) return 'http://127.0.0.1:9/page';
    if (/director|folder|cwd|searchpath/i.test(key)) return path.dirname(file);
    return /path|file|uri/i.test(key) ? file : 'word';
  };
  return value('', { ...tool.parameters, type: 'object' });
}
