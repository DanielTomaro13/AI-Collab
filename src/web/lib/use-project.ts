import type { ChangeProject, ProjectChoice, ProjectHere, ProjectOffer } from '../../shared/machines.js';
import { ApiClientError } from './api.js';
import { projectApi } from './api-machines.js';
import { asWanted, isInside, withChange } from './projects.js';
import { proofProblem } from './use-connections.js';
import { whatHappened, type WorkspacesState } from './use-workspaces.js';
import { sayNotFinished, sayYes } from './yes.js';

/** For a conversation that has not begun. It goes along with its first question. */
export type NewProject = ProjectChoice & { name: string };

/** The project in the workspace of the open conversation, or of the next one, and what a tap does with it. */
export interface ProjectState {
  /** Of the conversation that it is about. Null: the next one. What was offered for one counts for no other. */
  threadId: string | null;
  /** Null: none was chosen. */
  here: ProjectHere | null;
  /** There are moments to go back to, and a copy can be in them. */
  hasMoments: boolean;
  /** This device was set up for it. */
  canSayYes: boolean;
  look: (project: string) => Promise<ProjectOffer>;
  // Each of these resolves to a sentence for the owner when it did not work.
  /** Only with the face, finger or code of the owner, and to be called in the tap itself. */
  putIn: (offer: ProjectOffer, media: boolean) => Promise<string | null>;
  change: (body: ChangeProject) => Promise<string | null>;
  takeOut: () => Promise<string | null>;
  /**
   * Looks what has changed in the workspace. Nothing is written to the folder by that. `isInUse`: somebody works in it just now, so
   * it is worth another try in a moment.
   */
  find: () => Promise<{ isNew: boolean } | { problem: string; isInUse?: true }>;
  /** The yes for the next conversation does not count any more, so nothing goes along with it. */
  onNotBegun: () => void;
}

/** What the Mac is told of it. */
export const choiceOf = ({ project, media, suggests }: NewProject): ProjectChoice => ({ project, media, suggests });

export function projectState({ threadId, workspaces, isNew, onNew, credentialId }: {
  /** Null for the next conversation. */
  threadId: string | null;
  workspaces: Pick<WorkspacesState, 'news' | 'onProject'>;
  isNew: NewProject | null;
  onNew: (project: NewProject | null) => void;
  /** Of the key with which this device says yes. */
  credentialId: string | null;
}): ProjectState {
  const { news, onProject } = workspaces;
  const here = threadId === null ? isNew && asWanted(isNew) : (news?.project ?? null);

  /** What it resolves to is shown until the Mac says it itself. */
  const does = async (what: () => Promise<void>, then: (now: ProjectHere | undefined) => ProjectHere | undefined): Promise<string | null> => {
    try {
      await what();
      if (threadId !== null) onProject(threadId, then);
      return null;
    } catch (err) {
      return whatHappened(err);
    }
  };

  return {
    threadId,
    here,
    hasMoments: threadId !== null && news?.hasMoments === true,
    canSayYes: credentialId !== null,
    look: (project) => projectApi.look(threadId, project),
    putIn: async ({ project, name, challenges }, media) => {
      if (credentialId === null || !challenges) return proofProblem('no_key');
      const choice = { project, media, suggests: false };
      try {
        const proof = await sayYes(media ? challenges.media : challenges.text, credentialId);
        if (!proof) return sayNotFinished(`“${name}” stays out`);
        const problem = proofProblem(await projectApi.choose(threadId, { ...choice, proof }));
        if (problem) return problem;
      } catch (err) {
        return whatHappened(err);
      }
      if (threadId === null) onNew({ ...choice, name });
      // The Mac may have said it already, and more of it.
      else onProject(threadId, (now) => (now?.project === project && now.state !== 'out' ? now : asWanted({ ...choice, name })));
      return null;
    },
    change: (body) => {
      if (threadId !== null) return does(() => projectApi.change(threadId, body), (now) => now && withChange(now, body));
      if (isNew) onNew({ ...isNew, suggests: body.suggests ?? isNew.suggests });
      return Promise.resolve(null);
    },
    takeOut: () => {
      if (threadId !== null) {
        // Told as long as the workspace is there in which it was, because some may not work in that.
        return does(() => projectApi.takeOut(threadId), (now) =>
          now?.state === 'out' ? now : now && isInside(now) ? { ...asWanted({ ...now, media: false }), state: 'out' } : undefined);
      }
      onNew(null);
      return Promise.resolve(null);
    },
    find: async () => {
      if (threadId === null) return { isNew: false };
      try {
        return await projectApi.find(threadId);
      } catch (err) {
        return { problem: whatHappened(err), ...(err instanceof ApiClientError && err.problem === 'machine_in_use' ? { isInUse: true } : {}) };
      }
    },
    onNotBegun: () => {
      if (threadId === null && isNew) onNew(null);
    },
  };
}
