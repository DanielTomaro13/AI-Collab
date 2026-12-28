import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** A tool as the program under test describes it to its model. */
export interface DeclaredTool {
  name: string;
  parameters: Record<string, { type?: string; enum?: string[] }>;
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

/** What the "model" does when it sees the owner's prompt: call one tool, or just answer. */
export type Script = (tools: DeclaredTool[]) => { name: string; args: unknown } | null;

/**
 * Speaks enough of the Gemini protocol to play the model for a real `agy`, on this computer only.
 * It asks for one tool call and keeps what the program sent back.
 */
export async function startStandInGemini(marker: string) {
  let script: Script = () => null;
  let tools: DeclaredTool[] = [];
  let results: string[] = [];
  const paths = new Set<string>();

  const answer = (request: GeminiRequest): Part[] => {
    const parts = (request.contents ?? []).flatMap((content) => content.parts ?? []);
    const responses = parts.filter((part) => part.functionResponse);
    if (!parts.some((part) => part.text?.includes(marker))) return [{ text: 'ok' }];
    const declared = (request.tools ?? []).flatMap((entry) => entry.functionDeclarations ?? []);
    if (declared.length > 0) {
      tools = declared.map((tool) => {
        const schema = (tool.parameters ?? tool.parametersJsonSchema ?? {}) as { properties?: DeclaredTool['parameters'] };
        return { name: String(tool.name), parameters: schema.properties ?? {} };
      });
    }
    if (responses.length > 0) {
      results = responses.map((part) => JSON.stringify(part.functionResponse?.response ?? null));
      return [{ text: 'Finished.' }];
    }
    const call = script(tools);
    return call ? [{ functionCall: { name: call.name, args: call.args } }] : [{ text: 'Finished.' }];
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
    play(next: Script) {
      script = next;
      results = [];
    },
    get tools() {
      return tools;
    },
    /** What the program told the model about the tool call. */
    get results() {
      return results;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
