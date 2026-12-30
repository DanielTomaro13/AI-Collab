import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Json = Record<string, unknown>;
type Given = unknown | ((body: Json, headers: http.IncomingHttpHeaders) => Reply | unknown);
/** With a status of its own, or as a text that is no JSON. */
export class Reply {
  constructor(
    readonly status: number,
    readonly body: unknown = {},
  ) {}
}

/**
 * A server on this computer that says of its models whatever a test wants, by path. Everything else goes on to
 * `behind`, for example to a stand-in that also answers questions.
 */
export interface Lists {
  url: string;
  port: number;
  /** Every request, such as `GET /api/tags`. */
  asked: { what: string; body: Json; headers: http.IncomingHttpHeaders }[];
  answers: Record<string, Given>;
  behind: string | null;
  close(): Promise<void>;
}

export async function startLists(answers: Record<string, Given>, behind: string | null = null): Promise<Lists> {
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const [text, path] = [Buffer.concat(chunks).toString('utf8'), request.url!.split('?')[0]!];
      const body = (text ? JSON.parse(text) : {}) as Json;
      lists.asked.push({ what: `${request.method} ${request.url}`, body, headers: request.headers });
      const given = lists.answers[path];
      if (given === undefined && lists.behind) return passOn(request, response, text, lists.behind);
      const said = typeof given === 'function' ? (given as (body: Json, headers: http.IncomingHttpHeaders) => unknown)(body, request.headers) : given;
      const reply = said instanceof Reply ? said : new Reply(said === undefined ? 404 : 200, said);
      response.writeHead(reply.status, { 'Content-Type': 'application/json' });
      response.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const lists: Lists = {
    port,
    url: `http://127.0.0.1:${port}`,
    asked: [],
    answers,
    behind,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return lists;
}

function passOn(request: http.IncomingMessage, response: http.ServerResponse, text: string, to: string): void {
  const onward = http.request(to + request.url!, { method: request.method, headers: request.headers }, (answer) => {
    response.writeHead(answer.statusCode!, answer.headers);
    answer.pipe(response);
  });
  onward.on('error', () => response.destroy());
  response.on('close', () => onward.destroy());
  onward.end(text);
}

const NOT_BOTH = new Reply(400, { error: 'use either :local or :cloud, not both' });
interface OllamaModel {
  name: string;
  most?: number;
  can?: string[];
  more?: Json;
}
/** What Ollama says, since the version in which `:local` keeps a question on its computer. */
export const ollama = (models: readonly OllamaModel[] = [{ name: 'small:8b' }, { name: 'tiny:1b' }], version = '0.40.0'): Record<string, Given> => ({
  '/api/version': { version },
  '/api/tags': { models: models.map(({ name, most = 40_960, can = ['completion', 'thinking'], more = {} }) => ({ name, model: name, details: { context_length: most }, capabilities: can, ...more })) },
  '/api/show': ({ model }: Json) => {
    if (model === 'x:cloud:local') return NOT_BOTH;
    const known = models.find(({ name }) => name === model);
    if (!known) return new Reply(404, { error: `model '${String(model)}' not found` });
    return { model_info: { 'stand.context_length': known.most ?? 40_960 }, capabilities: known.can ?? ['completion', 'thinking'] };
  },
});
/** What most others say. */
export const others = (models: readonly (string | Json)[] = ['small-8b']): Record<string, Given> => ({
  '/v1/models': { object: 'list', data: models.map((one) => (typeof one === 'string' ? { id: one, object: 'model' } : one)) },
});
