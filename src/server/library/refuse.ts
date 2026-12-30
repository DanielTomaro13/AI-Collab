import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { sayProblem, type LibraryCode, type WordFacts } from '../../shared/library-words.js';

/** Says no in the words of the app. The code goes along as `problem`, so that a screen can act on it. */
export function refusal(code: LibraryCode, status: 404 | 409 | 422, facts?: WordFacts): AppError {
  return new AppError({
    code: status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR,
    message: sayProblem(code, facts),
    status,
    problem: code,
  });
}
