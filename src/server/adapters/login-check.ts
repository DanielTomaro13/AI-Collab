import { getLoginCommand } from '../../shared/errors.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { PROVIDER_DISPLAY_NAMES } from '../orchestrator/prompts.js';
import { probeCliBinary, type CliProbeResult } from './process-runner.js';
import { parseJsonRecord } from './tool-use.js';

type LoginStatus = 'ok' | 'expired' | 'unknown';

/**
 * Health is asked for before every routed message, so an answer is kept for a while. The only one
 * that is not is "signed out", because a login should count at once.
 */
const KEEP_MS = 10 * 60 * 1000;

/** How to ask a CLI whether somebody is signed in, without using the plan. */
const QUESTIONS: Partial<
  Record<ProviderId, { args: string[]; read: (output: string, exitCode: number | null) => LoginStatus }>
> = {
  claude: {
    args: ['auth', 'status', '--json'],
    read: (output) => {
      const loggedIn = parseJsonRecord(output.trim())?.loggedIn;
      return loggedIn === true ? 'ok' : loggedIn === false ? 'expired' : 'unknown';
    },
  },
  grok: {
    // Ends with code 0 in both cases, so only the first line tells.
    args: ['models'],
    read: (output) =>
      /^You are not (?:authenticated|logged in)/im.test(output)
        ? 'expired'
        : /^You are (?:logged in|authenticated|using)/im.test(output)
          ? 'ok'
          : 'unknown',
  },
  antigravity: {
    // Only since the version that agyTellsLogin names. Its changelog promises 0 when somebody is signed
    // in and 1 when not. Any other error can end with 1 as well, and then its words are about that.
    args: ['login', '--status'],
    read: (output, exitCode) => {
      if (exitCode === 0) return 'ok';
      const signedOut = output.trim() === '' || /\b(sign(ed)? in|log(ged)? in|signed out|logged out)|authenticated/i.test(output);
      return exitCode === 1 && signedOut ? 'expired' : 'unknown';
    },
  },
};

/** Remembers whether one CLI is signed in. A CLI that gives no clear answer counts as `unknown`. */
export class LoginCheck {
  private kept: { status: LoginStatus; until: number } | null = null;

  constructor(
    private readonly provider: ProviderId,
    private readonly bin: string,
  ) {}

  async ask(extraEnv: Record<string, string>): Promise<LoginStatus> {
    if (this.kept && Date.now() < this.kept.until) return this.kept.status;
    const question = QUESTIONS[this.provider];
    if (!question) return 'unknown';
    const probe = await probeCliBinary(this.bin, { extraEnv, args: question.args });
    const status = question.read(probe.output ?? '', probe.exitCode ?? null);
    this.kept = status === 'expired' ? null : { status, until: Date.now() + KEEP_MS };
    return status;
  }
}

/** The part of a provider's health that says whether its CLI can be used. */
export function cliReadiness(
  provider: ProviderId,
  probe: CliProbeResult,
  login: LoginStatus,
): Pick<ProviderHealth, 'ready' | 'authStatus' | 'detail'> {
  if (!probe.found) return { ready: false, authStatus: 'missing', detail: probe.error };
  if (probe.error) return { ready: false, authStatus: login, detail: probe.error };
  if (login === 'expired') {
    return {
      ready: false,
      authStatus: 'expired',
      detail: `${PROVIDER_DISPLAY_NAMES[provider]} is not signed in. Run \`${getLoginCommand(provider)}\` on your Mac.`,
    };
  }
  return { ready: true, authStatus: login };
}
