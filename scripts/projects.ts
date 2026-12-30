import path from 'node:path';
import { projectPathProblem, resolveNewProjectPath } from '../src/server/access.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { removeCopies } from '../src/server/changes/copy.js';
import { expandHomeDir, loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository, type ProjectRecord } from '../src/server/db/repo.js';
import { allowChangesCommand } from '../src/shared/access.js';
import { APPLIED_USAGE, isAppliedCommand, runAppliedCommand } from './applied-changes.js';

const USAGE = `Project folders that agents may read. They can only be added here, on this Mac.

  npm run projects                                  List the folders
  npm run projects -- add <folder> [--name <name>]  Let agents read a folder
  npm run projects -- changes <name or id> on|off   Let agents suggest changes in it, or stop that
  npm run projects -- remove <name or id>           Stop agents reading it
${APPLIED_USAGE}
Agents can use a folder only in conversations where you choose it. They never write to it: they
suggest changes in a copy, you look at every change, and nothing is applied until you say yes.
`;

function takeName(args: string[]): string | null {
  const at = args.indexOf('--name');
  if (at === -1) return null;
  const [, name] = args.splice(at, 2);
  if (!name?.trim()) throw new Error('--name needs a name.');
  return name.trim().slice(0, 80);
}

function findProject(repo: Repository, wanted: string): ProjectRecord {
  // Names on this Mac and in the Terminal may be written in different ways. Of two that differ only in
  // upper and lower case, the one that is written like this is meant.
  const plain = (name: string) => name.normalize('NFC');
  const all = repo.listProjects();
  const exact = all.filter((p) => p.id === wanted || plain(p.name) === plain(wanted));
  const matches = exact.length > 0 ? exact : all.filter((p) => plain(p.name).toLowerCase() === plain(wanted).toLowerCase());
  if (matches.length === 0) throw new Error(`No project folder is called "${wanted}".`);
  if (matches.length > 1) {
    throw new Error(
      `Several folders have that name. Use an id: ${matches.map((p) => `${p.id} (${p.path})`).join(', ')}`,
    );
  }
  return matches[0]!;
}

function allowChanges(repo: Repository, project: ProjectRecord, problem: string | null): string {
  if (problem) throw new Error(`"${project.name}" is not available: ${problem}`);
  repo.setProjectChanges(project.id, true);
  return (
    `Agents may now suggest changes in "${project.name}". They work on a copy. Nothing in the folder changes until you say yes.\n` +
    'Now switch on "Suggest file changes" for an agent in the settings of the app, and in the conversation.\n'
  );
}

function stopChanges(repo: Repository, project: ProjectRecord): string {
  repo.setProjectChanges(project.id, false);
  return (
    `Agents can no longer suggest changes in "${project.name}", also in answers they are writing now. They can still read it.\n` +
    `Changes that already wait for you stay. To apply them, allow it again: ${allowChangesCommand(project.name)}\n`
  );
}

/** Changes that wait, or that were applied and can still be undone. They belong to the path of the folder. */
function hasKeptChanges(client: DbClient, project: ProjectRecord): boolean {
  return Boolean(
    client.get(
      "SELECT 1 FROM change_sets WHERE folder_path = ? AND status <> 'undone' AND texts_removed_at IS NULL LIMIT 1",
      project.path,
    ),
  );
}

async function main(): Promise<void> {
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
        const use = problem
          ? `Not available: ${problem}`
          : `Agents can read it${p.changes ? ' and suggest changes' : ''}.`;
        process.stdout.write(`${p.name}\n  ${p.path}\n  ${use}\n`);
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

    if (command === 'changes') {
      const choice = rest.pop();
      if ((choice !== 'on' && choice !== 'off') || rest.length === 0) {
        throw new Error('Give the name of the folder, and then "on" or "off".');
      }
      const project = findProject(repo, rest.join(' ').trim());
      process.stdout.write(
        choice === 'on'
          ? allowChanges(repo, project, projectPathProblem(project.path, config))
          : stopChanges(repo, project),
      );
      return;
    }

    if (command === 'remove') {
      const project = findProject(repo, rest.join(' ').trim());
      repo.deleteProject(project.id);
      process.stdout.write(`Removed "${project.name}". Agents can no longer read it.\n`);
      if (hasKeptChanges(client, project)) {
        process.stdout.write('Changes from agents to its files are kept. To apply or undo them, add the folder again.\n');
      }
      const copies = copiesDirFor(config.sandboxDir);
      await removeCopies(copies, project.id).catch(() => {
        throw new Error(`The copies that agents worked on could not be deleted. They are in ${path.join(copies, project.id)}`);
      });
      return;
    }

    throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  } finally {
    client.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
