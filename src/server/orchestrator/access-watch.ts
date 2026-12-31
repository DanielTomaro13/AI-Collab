import type { TurnAccess } from '../../shared/access.js';
import type { FolderState } from '../access.js';

/** How often a running turn is checked for something that was taken away. */
const CHECK_MS = 1000;
/** A disk that wakes up, or a folder that is renamed and renamed back, takes fewer checks than this. */
export const MAX_MISSES = 10;
/** A look at a disk that does not answer stays open, and all other files are read with the same few threads. */
const MAX_OPEN_LOOKS = 2;

/** Looks at project folders one at a time each, for all turns together. */
export class FolderLooks {
  private readonly open = new Map<string, Promise<FolderState>>();

  constructor(private readonly look: (folder: string) => Promise<FolderState>) {}

  /** Null while too many folders do not answer. */
  at(folder: string): Promise<FolderState> | null {
    const going = this.open.get(folder);
    if (going) return going;
    if (this.open.size >= MAX_OPEN_LOOKS) return null;
    const look = this.look(folder).finally(() => this.open.delete(folder));
    this.open.set(folder, look);
    return look;
  }
}

/** `switched_off`: by the owner, or the folder is another place now. `folder_away`: it cannot be reached. `machine_away`: the owner took the workspace. */
export type TakenAway = 'switched_off' | 'folder_away' | 'machine_away';

/**
 * Ends a turn when something that it uses is taken away, because an agent's program keeps what it
 * was started with. What the owner sets counts at once. The folder itself is looked at without
 * waiting for it, and when it is only out of reach the turn may go on for a while.
 */
export class AccessWatch {
  taken: TakenAway | null = null;
  private using: TurnAccess | undefined;
  private misses = 0;
  private isLooking = false;
  private readonly timer = setInterval(() => this.check(), CHECK_MS);

  constructor(
    private readonly deps: {
      /** What the settings allow now, and where the project folder is. Throws once the app has stopped. */
      settings: () => { access: TurnAccess | undefined; folder: string | null };
      /** A turn that waits for its place is asked again before it starts. */
      isWaiting: () => boolean;
      looks: FolderLooks;
      turn: AbortController;
    },
  ) {
    this.timer.unref();
  }

  /** From here on an agent's program uses this. `undefined` when it has ended or uses nothing. */
  use(access: TurnAccess | undefined): void {
    this.using = access;
    this.misses = 0;
  }

  /** After this nothing is ended any more, also not by a look that is still on its way. */
  stop(): void {
    clearInterval(this.timer);
    this.using = undefined;
  }

  check(): void {
    const { using, deps } = this;
    if (!using || deps.turn.signal.aborted || deps.isWaiting()) return;
    let now: ReturnType<typeof deps.settings>;
    try {
      now = deps.settings();
    } catch {
      return; // The database is closed when the app stops, and then the turn ends anyway.
    }
    const { access, folder } = now;
    if ((using.projectDir && !access?.projectDir) || (using.text && !access?.text) || (using.web && !access?.web)) {
      return this.end('switched_off');
    }
    if (using.machine && !access?.machine) return this.end('machine_away');
    if (!folder || this.isLooking || !(using.projectDir || using.text)) return;
    const look = deps.looks.at(folder);
    if (!look) return;
    this.isLooking = true;
    void look.then((state) => {
      this.isLooking = false;
      // The turn can have ended or gone on to another round meanwhile.
      if (this.using !== using || deps.turn.signal.aborted) return;
      if (state === 'closed') return this.end('switched_off');
      // With a copy, or with texts that were sent, nobody needs the folder itself just now.
      const isMissed = state === 'away' && using.projectDir === folder;
      this.misses = isMissed ? this.misses + 1 : 0;
      if (this.misses >= MAX_MISSES) this.end('folder_away');
    });
  }

  private end(why: TakenAway): void {
    this.taken = why;
    this.deps.turn.abort();
  }
}
