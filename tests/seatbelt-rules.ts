import fs from 'node:fs';
import path from 'node:path';

/**
 * Reads a profile for `sandbox-exec` and answers like macOS, so that its rules can be tested on any system. This is a
 * model written from Apple's and other projects' profiles. `connection-sandbox-macos.test.ts` asks macOS itself.
 */
export type Expr = string | { regex: string } | Expr[];
export type Params = Record<string, string>;
/** What an operation is about: a path, a name, or the other end of a connection. */
export type Subject = string | { proto: 'tcp' | 'udp'; host: string; port: number };

export function readProfile(file: string): Expr[] {
  const tokens = fs.readFileSync(file, 'utf8').match(/;[^\n]*|#"(?:[^"])*"|"[^"]*"|[()]|[^\s()";]+/g) ?? [];
  const stack: Expr[][] = [[]];
  for (const token of tokens) {
    if (token.startsWith(';')) continue;
    if (token === '(') stack.push([]);
    else if (token === ')') {
      const done = stack.pop()!;
      if (stack.length === 0) throw new Error('one bracket too many');
      stack.at(-1)!.push(done);
    } else stack.at(-1)!.push(token.startsWith('#"') ? { regex: token.slice(2, -1) } : token);
  }
  if (stack.length !== 1) throw new Error('a bracket is missing');
  return stack[0]!;
}

function text(expr: Expr | undefined, params: Params): string {
  if (typeof expr === 'string') return JSON.parse(expr) as string;
  if (Array.isArray(expr) && expr[0] === 'param') {
    const value = params[text(expr[1], params)];
    if (value !== undefined) return value;
  }
  throw new Error(`not a text: ${JSON.stringify(expr)}`);
}

const isLoopback = (host: string): boolean => /^(?:localhost|127\..*|::1|::ffff:127\..*)$/.test(host);

function matchesRemote([kind, place]: Expr[], subject: Subject, params: Params): boolean {
  if (typeof subject === 'string') return false;
  const [host, port] = text(place, params).split(':');
  return (
    (kind === 'ip' || kind === subject.proto) &&
    (host === '*' || (host === 'localhost' && isLoopback(subject.host))) &&
    (port === '*' || Number(port) === subject.port)
  );
}

function matches(filter: Expr, subject: Subject, params: Params): boolean {
  const [head, ...rest] = filter as Expr[];
  const inner = (): boolean[] => rest.map((part) => matches(part, subject, params));
  const name = typeof subject === 'string' ? subject : '';
  switch (head) {
    case 'literal':
    case 'global-name':
    case 'sysctl-name':
    case 'ipc-posix-name':
      return name === text(rest[0], params);
    case 'sysctl-name-prefix':
      return name.startsWith(text(rest[0], params));
    case 'subpath': {
      const folder = text(rest[0], params);
      return name === folder || name.startsWith(`${folder}/`);
    }
    case 'path-ancestors': {
      const way = path.posix.relative(name || '/', text(rest[0], params));
      return name.startsWith('/') && way !== '' && !way.startsWith('..');
    }
    case 'regex':
      return new RegExp((rest[0] as { regex: string }).regex).test(name);
    case 'remote':
      return matchesRemote(rest, subject, params);
    case 'target':
      return name === rest[0];
    case 'socket-domain':
    case 'socket-protocol':
      return false;
    case 'require-all':
      return inner().every(Boolean);
    case 'require-any':
      return inner().some(Boolean);
    case 'require-not':
      return !inner()[0];
    default:
      throw new Error(`unknown filter ${String(head)}`);
  }
}

/** The rules in their order, with `(if (string=? …) (begin …))` decided. */
function rulesFor(profile: Expr[], params: Params): Expr[][] {
  return profile.flatMap((expr): Expr[][] => {
    if (!Array.isArray(expr)) throw new Error('a word outside of a rule');
    if (expr[0] === 'version') return [];
    if (expr[0] === 'begin') return rulesFor(expr.slice(1), params);
    if (expr[0] === 'if') {
      const [question, left, right] = expr[1] as Expr[];
      if (question !== 'string=?') throw new Error('unknown question');
      return text(left, params) === text(right, params) ? rulesFor([expr[2]!], params) : [];
    }
    if (expr[0] !== 'allow' && expr[0] !== 'deny') throw new Error(`unknown rule ${String(expr[0])}`);
    return [expr];
  });
}

/**
 * macOS asks the rules that name the operation itself first. Only when none of them matches does it go on to those for a
 * whole group, such as `file-read*`, and then to the default. Among equals the last one counts.
 */
export function isAllowed(profile: Expr[], params: Params, operation: string, subject: Subject): boolean {
  let byName: boolean | undefined;
  let byGroup: boolean | undefined;
  for (const rule of rulesFor(profile, params)) {
    const names = rule.slice(1).filter((part): part is string => typeof part === 'string');
    const filters = rule.slice(1).filter((part) => typeof part !== 'string');
    if (filters.length > 0 && !filters.some((filter) => matches(filter, subject, params))) continue;
    if (names.includes(operation)) byName = rule[0] === 'allow';
    if (names.some((name) => name === 'default' || (name.endsWith('*') && operation.startsWith(name.slice(0, -1))))) {
      byGroup = rule[0] === 'allow';
    }
  }
  return byName ?? byGroup ?? false;
}
