import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { MACHINE_END_WORDS, type MachineEnd } from '../../shared/machines.js';

/** The workspace could not start, or it ended before the answer did. The words are for the owner. */
export class MachineEnded extends AppError {
  constructor(readonly why: MachineEnd, words: string = MACHINE_END_WORDS[why]) {
    super({ code: ERROR_CODES.MACHINE_ENDED, message: words, retryable: true, status: 409 });
    this.name = 'MachineEnded';
  }
}

/** Somebody deleted it, also on the Mac, past this app. */
export const GONE_WORDS = 'This workspace is not there any more.';
export const notThere = (): MachineEnded => new MachineEnded('stopped', GONE_WORDS);

/** The owner took the project out of the workspace in which an answer worked with it. */
export const takenOut = (name: string): MachineEnded => new MachineEnded('taken', `You took “${name}” out of the workspace.`);

/** The owner chose an answer without the workspace, instead of waiting for it. */
export class WithoutMachine extends Error {
  constructor() {
    super('This answer goes on without the workspace.');
  }
}
