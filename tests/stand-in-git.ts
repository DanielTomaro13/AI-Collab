import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/** A place on this Mac from which projects can be fetched with git, such as GitHub. */
export interface StandInGit {
  url: string;
  /** Every request it got. */
  asked: string[];
  /** A new version of a project, with exactly these files. A text that begins with `-> ` is a link. */
  put(project: string, files: Record<string, string | Buffer>): string;
  /** Another branch of it with the same files. */
  branch(project: string, name: string): void;
  close(): Promise<void>;
}

const WHO = ['-c', 'user.name=Example', '-c', 'user.email=owner@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

export async function startStandInGit(answer?: (request: http.IncomingMessage, response: http.ServerResponse) => boolean): Promise<StandInGit> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-git-')));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (cwd: string, args: string[], input?: string): string => {
    const { status, stdout, stderr } = spawnSync('git', [...WHO, ...args], { cwd, env, input, encoding: 'utf8' });
    if (status !== 0) throw new Error(stderr);
    return stdout.trim();
  };
  const asked: string[] = [];

  const server = http.createServer((request, response) => {
    asked.push(request.url!);
    if (answer?.(request, response)) return;
    const { pathname } = new URL(request.url!, 'http://localhost');
    const [, project = ''] = /^\/(.+?)(?:\.git)?\/(?:info\/refs|git-upload-pack)$/.exec(pathname) ?? [];
    const dir = path.join(root, project);
    if (!project || !fs.existsSync(dir)) return void response.writeHead(404).end();
    const isFirst = pathname.endsWith('/info/refs');
    const child = spawn('git', ['upload-pack', '--stateless-rpc', ...(isFirst ? ['--advertise-refs'] : []), dir], {
      env: { ...env, GIT_PROTOCOL: String(request.headers['git-protocol'] ?? '') },
    });
    response.writeHead(200, { 'content-type': `application/x-git-upload-pack-${isFirst ? 'advertisement' : 'result'}`, 'cache-control': 'no-cache' });
    if (isFirst) response.write('001e# service=git-upload-pack\n0000');
    (request.headers['content-encoding'] === 'gzip' ? request.pipe(zlib.createGunzip()) : request).pipe(child.stdin);
    child.stdin.on('error', () => {});
    child.stdout.pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    put(project, files) {
      const dir = path.join(root, project);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        git(dir, ['init', '-q', '--bare', '--initial-branch=main', '.']);
        for (const name of ['allowFilter', 'allowAnySHA1InWant']) git(dir, ['config', `uploadpack.${name}`, 'true']);
      }
      git(dir, ['read-tree', '--empty']);
      for (const [name, content] of Object.entries(files)) {
        const isLink = typeof content === 'string' && content.startsWith('-> ');
        const from = path.join(root, 'content');
        fs.writeFileSync(from, isLink ? content.slice(3) : content);
        const id = git(dir, ['hash-object', '-w', '--no-filters', from]);
        // Straight into the list, because no folder can hold a file with such a name.
        const mode = isLink ? '120000' : /\.sh$/.test(name) ? '100755' : '100644';
        git(dir, ['update-index', '--add', '--index-info'], `${mode} ${id}\t${name}\n`);
      }
      const commit = git(dir, ['commit-tree', '-m', 'x', git(dir, ['write-tree'])]);
      git(dir, ['update-ref', 'refs/heads/main', commit]);
      return commit;
    },
    branch(project, name) {
      git(path.join(root, project), ['branch', '-f', name, 'main']);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
