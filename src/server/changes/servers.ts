/*
 * From where a lock file loads what a project needs. It is long, so nobody notices one new address in it. What counts is only
 * whether something is there that was not there before, so an address in an unusual form is simply a new one.
 */

const MOST = 400;
/** `https://name@host:80/...`. Programs also take it with other slashes, or with none. What comes after is looked at on its own. */
const ADDRESS = new RegExp(`(?:\\b[a-z][a-z\\d+.-]{0,30}://|\\b(?:https?|ftps?|wss?|git|ssh):[\\\\/]*)(?=([^\\n"/?#]{1,${MOST}}))`, 'gi');
/** `git@host:owner/name` */
const GIT = /\bgit@([^\s/\\:+"'`<>,@]{1,300})[:+/]/gi;
/** `github:owner/name` */
const SHORT = /\b(github|gitlab|bitbucket|gist):[\w.-]/gi;
const SHORT_FOR: Record<string, string> = {
  github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org', gist: 'gist.github.com',
};
/** In `go.sum` every line begins with the address of a module. */
const GO_MODULE = /^([^\s/]{1,300})(?=[/ ])/gm;
/** npm keeps these for people to read and loads nothing from there. */
const TO_READ = /"(?:url|funding|deprecated)"\s{0,9}:\s{0,9}"[^"\n]*"/g;
const OF_NPM = new Set(['package-lock.json', 'npm-shrinkwrap.json']);

/** Signs can be written as `\u002f`, `\x2f` or `\/`. One that would end an address here, but not for a program, stays unusual. */
const ESCAPED = /\\(?:u([\da-f]{4})|x([\da-f]{2})|\/)/gi;
const written = (_: string, long?: string, short?: string): string => {
  const code = long ?? short;
  if (code === undefined) return '/';
  const sign = String.fromCharCode(parseInt(code, 16));
  return sign <= ' ' || sign === '"' ? '\uFFFD' : sign;
};

/** The server out of everything between the slashes. */
function serverOf(between: string): string {
  if (between.length >= MOST) return between;
  const host = /^\S*/.exec(between.slice(between.lastIndexOf('@') + 1))![0].toLowerCase();
  let end = host.length;
  while (end > 0 && '.,;:\'`)]}>'.includes(host[end - 1]!)) end -= 1;
  return host.slice(0, end);
}

function serversIn(name: string, text: string): Set<string> {
  const plain = (OF_NPM.has(name) ? text.replace(TO_READ, '') : text).replace(ESCAPED, written);
  const servers = new Set<string>();
  for (const [, between] of plain.matchAll(ADDRESS)) servers.add(serverOf(between!));
  for (const [, host] of plain.matchAll(GIT)) servers.add(host!.toLowerCase());
  for (const [, short] of plain.matchAll(SHORT)) servers.add(SHORT_FOR[short!.toLowerCase()]!);
  if (name === 'go.sum') for (const [, host] of plain.matchAll(GO_MODULE)) servers.add(host!.toLowerCase());
  return servers;
}

/** Whether the new text of a lock file names a server that the old one does not. `name`: in small letters, without folders. */
export function hasNewServer(name: string, before: string | null, after: string): boolean {
  const old = before === null ? new Set<string>() : serversIn(name, before);
  return [...serversIn(name, after)].some((server) => !old.has(server));
}
