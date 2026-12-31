import { getLoginCommand } from '../../../shared/errors.js';
import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { agentMeta, isSetUp } from '../../lib/format.js';
import { AIS_COMMAND } from '../../lib/linked.js';
import { CommandLine } from '../connections/CommandLine.js';
import { ChevronIcon } from '../Icons.js';

export function HowToAdd({ agent }: { agent: ProviderId }) {
  return (
    <span className="option-card-desc">
      To add it, install <code>{agentMeta(agent).cliName}</code> on your Mac and run <code>{getLoginCommand(agent)}</code>.
    </span>
  );
}

/** Who else could take part. It is folded at the very end, because nobody has to have more. */
export function AddAnAi({ providers, isFirst }: { providers: ProviderHealth[]; isFirst: boolean }) {
  const missing = providers.filter((health) => isBuiltIn(health.provider) && !isSetUp(health));
  return (
    <details className="fold add-an-ai" open={isFirst}>
      <summary>
        Add an AI
        <ChevronIcon className="chevron" />
      </summary>
      <div className="fold-body">
        {missing.map(({ provider }) => (
          <div key={provider} className="not-set-up-row">
            <span className="option-card-title">{agentName(provider)}</span>
            <HowToAdd agent={provider} />
          </div>
        ))}
        <div className="not-set-up-row">
          <span className="option-card-title">Another AI</span>
          <span className="option-card-desc">
            On your own computer or from a company, such as Ollama, LM Studio, DeepSeek, Qwen or Hugging Face. Link it on your
            Mac:
          </span>
          <CommandLine command={AIS_COMMAND} />
        </div>
      </div>
    </details>
  );
}
