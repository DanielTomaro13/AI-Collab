import path from 'node:path';
import { projectPathProblem, resolveNewProjectPath } from '../src/server/access.js';
import { expandHomeDir, loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { APPLIED_USAGE, isAppliedCommand, runAppliedCommand } from './applied-changes.js';

const USAGE = `Project folders that agents may read. They can only be added here, on this Mac.

  npm run projects                                 List the folders
  npm run projects -- add <folder> [--name <name>]  Let agents read a folder
  npm run projects -- remove <name or id>           Stop agents reading it
${APPLIED_USAGE}
Agents can read a folder only in conversations where you choose it. They cannot change files.
`;

function takeName(args: string[]): string | null {
  const at = args.indexOf('--name');
  if (at === -1) return null;
  const [, name] = args.splice(at, 2);
  if (!name?.trim()) throw new Error('--name needs a name.');
  return name.trim().slice(0, 80);
}

function main(): void {
  const [command = 'list', ...rest] = process.argv.slice(2);
  if (command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  if (isAppliedCommand(command)) return void runAppliedCommand(command, rest);

  const config = loadConfig();
  const client = new DbClient(config.paths.dbPath);
  try {
    const repo = new Repository(client);
    if (command === 'list') {
      const projects = repo.listProjects();
      if (projects.length === 0) process.stdout.write(`No project folders yet.\n\n${USAGE}`);
      for (const p of projects) {
        const problem = projectPathProblem(p.path, config);
        process.stdout.write(`${p.name}\n  ${p.path}${problem ? `\n  Not available: ${problem}` : ''}\n`);
      }
      return;
    }

    if (command === 'add') {
      const name = takeName(rest);
      if (rest.length !== 1) throw new Error('Give one folder. Put quotes around it if it contains spaces.');
      const folder = resolveNewProjectPath(expandHomeDir(rest[0]!), config);
      if (repo.listProjects().some((p) => p.path === folder)) {
        throw new Error('That folder is already on the list.');
      }
      const project = repo.createProject({ name: name ?? path.basename(folder), path: folder });
      process.stdout.write(
        `Added "${project.name}" (${project.path}).\nChoose it in a conversation under Access to let agents read it.\n`,
      );
      return;
    }

    if (command === 'remove') {
      const wanted = rest.join(' ').trim();
      const matches = repo.listProjects().filter((p) => p.id === wanted || p.name === wanted);
      if (matches.length === 0) throw new Error(`No project folder is called "${wanted}".`);
      if (matches.length > 1) {
        throw new Error(
          `Several folders have that name. Use an id: ${matches.map((p) => `${p.id} (${p.path})`).join(', ')}`,
        );
      }
      repo.deleteProject(matches[0]!.id);
      process.stdout.write(`Removed "${matches[0]!.name}". Agents can no longer read it.\n`);
      return;
    }

    throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  } finally {
    client.close();
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
