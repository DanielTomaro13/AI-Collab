import { getLoginCommand } from '../../shared/errors.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { PROVIDER_DISPLAY_NAMES } from '../orchestrator/prompts.js';
import { probeCliBinary, type CliProbeResult } from './process-runner.js';
import { parseJsonRecord } from './tool-use.js';

type LoginStatus = 'ok' | 'expired' | 'unknown';

/** Health is asked for before every routed message, so a good answer is kept for a while. */
const KEEP_OK_MS = 10 * 60 * 1000;

/** How to ask a CLI whether somebody is signed in, without using the plan. Antigravity has no such command yet. */
const QUESTIONS: Partial<
  Record<ProviderId, { args: string[]; read: (output: string) => LoginStatus }>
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
};

/** Remembers whether one CLI is signed in. A CLI that gives no clear answer counts as `unknown`. */
export class LoginCheck {
  private okUntil = 0;

  constructor(
    private readonly provider: ProviderId,
    private readonly bin: string,
  ) {}

  async ask(extraEnv: Record<string, string>): Promise<LoginStatus> {
    if (Date.now() < this.okUntil) return 'ok';
    const question = QUESTIONS[this.provider];
    if (!question) return 'unknown';
    const probe = await probeCliBinary(this.bin, { extraEnv, args: question.args });
    const status = question.read(probe.output ?? '');
    if (status === 'ok') this.okUntil = Date.now() + KEEP_OK_MS;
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
